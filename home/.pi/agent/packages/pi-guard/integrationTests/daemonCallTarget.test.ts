import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog, type AuditLog } from "../daemon/auditLog";
import { handleCallRequest } from "../daemon/calls";
import { type HandlerConnection } from "../daemon/handler";
import { maxAuditStringLength, redactedMarker } from "../daemon/redact";
import { registerSession } from "../daemon/registerSession";
import { operationKinds, type Operation } from "../modules/core.lib";
import { piToolOperation } from "../modules/piToolOperations";
import { eventually } from "./support/eventually";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { requestMessage } from "./support/protocolSamples";

// The `call.decided` record names what a non-shell call acted on (its path
// or URL), redacted and bounded, and never what it carried. Through the real
// call.request handler, session engine, ASK broker and audit log in this
// process; only the socket is not the daemon's (see inProcessConnection).

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const asIs = (connection: HandlerConnection) => connection;

/** A session registered on the real services; `adjust` may substitute one. */
async function sessionConnection({
  adjust,
}: {
  readonly adjust: (connection: HandlerConnection) => HandlerConnection;
}) {
  const real = await inProcessAdapterConnection({ directories });
  audits.push(real.audit);
  const connection = adjust(real.connection);
  // A project of its own: the state root holds the daemon's protected state.
  const project = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  directories.push(project);
  const sample = requestMessage({ method: "session.register", requestId: 0 });
  const registered = registerSession({
    request: {
      ...sample,
      params: { ...sample.params, startupCwd: project },
    },
    connection,
  });
  if (!registered.ok) throw new Error(JSON.stringify(registered));
  return { connection, auditDirectory: real.layout.auditDirectory };
}

function requestCall({
  connection,
  operation,
}: {
  readonly connection: HandlerConnection;
  readonly operation: Operation;
}) {
  const call = requestMessage({ method: "call.request", requestId: 1 });
  return handleCallRequest({
    request: { ...call, params: { callId: "c1", operation, owner: "guard" } },
    connection,
  });
}

/** The `call.decided` records so far, from a log read without problems. */
function decidedRecords({
  auditDirectory,
}: {
  readonly auditDirectory: string;
}) {
  const { records, problems } = readAuditLog({ directory: auditDirectory });
  expect(problems).toEqual([]);
  return records.filter((record) => record.kind === "call.decided");
}

/** Every byte the audit log holds, as text. */
function auditText({ auditDirectory }: { readonly auditDirectory: string }) {
  return fs
    .readdirSync(auditDirectory)
    .map((name) => fs.readFileSync(path.join(auditDirectory, name), "utf8"))
    .join("");
}

const { attestation } = requestMessage({
  method: "ask.decide",
  requestId: 0,
}).params;

/**
 * Decide `operation` in a new session; a call that ASKs is allowed once by
 * an approver. Returns how it was first answered and the audit afterwards.
 */
async function decide({ operation }: { readonly operation: Operation }) {
  const { connection, auditDirectory } = await sessionConnection({
    adjust: asIs,
  });
  const answer = await requestCall({ connection, operation });
  if (!answer.ok) throw new Error(`Refused: ${JSON.stringify(answer)}`);
  if (answer.result.state === "pending")
    connection.services.asks.decide({
      askId: answer.result.askId,
      viewRevision: 0,
      choice: { kind: "allowOnce" },
      attestation,
    });
  const records = await eventually({
    description: "the call.decided record",
    probe: () => {
      const found = decidedRecords({ auditDirectory });
      return Promise.resolve(found.length > 0 ? found : undefined);
    },
  });
  return {
    state: answer.result.state,
    records,
    text: auditText({ auditDirectory }),
  };
}

/** One operation of each kind, and the target its record names. */
const kindRows: readonly {
  readonly operation: Operation;
  readonly target: string | null;
}[] = [
  { operation: { kind: "shell", command: "ls" }, target: null },
  {
    operation: { kind: "path", context: "read", path: "docs/notes.md" },
    target: "docs/notes.md",
  },
  { operation: { kind: "search", path: "src" }, target: "src" },
  {
    operation: { kind: "networkFetch", url: "https://example.com/a" },
    target: "https://example.com/a",
  },
  {
    operation: { kind: "customTool", toolName: "unruled_tool", input: {} },
    target: null,
  },
  {
    operation: { kind: "childLaunch", harness: "pi", argv: ["--help"] },
    target: null,
  },
  {
    operation: {
      kind: "componentLoad",
      component: "extension",
      name: "helper",
      contentHash: "abc123",
    },
    target: null,
  },
];

describe("a call.decided record's target", () => {
  it("covers every operation kind", () => {
    expect(new Set(kindRows.map(({ operation }) => operation.kind))).toEqual(
      new Set(operationKinds),
    );
  });

  it.each(kindRows)(
    "names $target for a $operation.kind call",
    async ({ operation, target }) => {
      const { records } = await decide({ operation });
      expect(records).toEqual([
        expect.objectContaining({ operationKind: operation.kind, target }),
      ]);
    },
  );

  // Each way a decision is reached: by policy either way, or by an approver.
  const decisionRows = [
    {
      way: "allowed by policy",
      operation: { kind: "path", context: "read", path: "notes.md" },
      target: "notes.md",
      state: "decided",
      decision: "allow",
    },
    {
      way: "denied by policy",
      operation: { kind: "networkFetch", url: "https://example.com/a" },
      target: "https://example.com/a",
      state: "decided",
      decision: "deny",
    },
    {
      way: "allowed by an approver",
      operation: { kind: "path", context: "read", path: "/etc/hosts" },
      target: "/etc/hosts",
      state: "pending",
      decision: "allow",
    },
  ] as const satisfies readonly {
    readonly operation: Operation;
    readonly [field: string]: unknown;
  }[];
  it.each(decisionRows)(
    "is written for a call $way",
    async ({ operation, target, state, decision }) => {
      const decided = await decide({ operation });
      expect(decided.state).toBe(state);
      expect(decided.records).toEqual([
        expect.objectContaining({ decision, target }),
      ]);
    },
  );
});

// Test double: the broker's `open` throws, standing in for any failure
// while a call is decided; no request over the wire produces one.
describe("a call whose deciding fails", () => {
  it("is recorded as denied, naming its target", async () => {
    const failure = new Error("The ASK could not be opened");
    const { connection, auditDirectory } = await sessionConnection({
      adjust: (real) => ({
        ...real,
        services: {
          ...real.services,
          asks: {
            ...real.services.asks,
            open: () => {
              throw failure;
            },
          },
        },
      }),
    });
    const target = "/etc/hosts";
    await expect(
      requestCall({
        connection,
        operation: { kind: "path", context: "read", path: target },
      }),
    ).rejects.toBe(failure);
    expect(decidedRecords({ auditDirectory })).toEqual([
      expect.objectContaining({ decision: "deny", target }),
    ]);
  });
});

describe("a target in the audit", () => {
  it("scrubs a URL's userinfo and its query's secrets", async () => {
    const { records, text } = await decide({
      operation: {
        kind: "networkFetch",
        url: "https://bob:hunter2@example.com/a?token=t0k3n&api_key=k3y&page=2",
      },
    });
    expect(records).toEqual([
      expect.objectContaining({
        target: `https://${redactedMarker}@example.com/a?token=${redactedMarker}&api_key=${redactedMarker}&page=2`,
      }),
    ]);
    for (const secret of ["hunter2", "t0k3n", "k3y"])
      expect(text).not.toContain(secret);
  });

  it("cuts a long path and says how much was dropped", async () => {
    const extra = 100;
    const longPath = "a".repeat(maxAuditStringLength + extra);
    const { records } = await decide({
      operation: { kind: "path", context: "read", path: longPath },
    });
    expect(records).toEqual([
      expect.objectContaining({
        target: `${"a".repeat(maxAuditStringLength)}…[truncated ${extra}]`,
      }),
    ]);
  });
});
// What a call carries, through Pi's own mapping of its tool input: only
// the target may reach the audit.
const carriedRows = [
  {
    toolName: "write",
    input: { path: "notes.md", content: "carried-file-contents" },
    target: "notes.md",
    carried: ["carried-file-contents"],
  },
  {
    toolName: "edit",
    input: { path: "notes.md", oldText: "carried-old", newText: "carried-new" },
    target: "notes.md",
    carried: ["carried-old", "carried-new"],
  },
  {
    toolName: "grep",
    input: { path: "src", pattern: "carried-pattern" },
    target: "src",
    carried: ["carried-pattern"],
  },
  {
    toolName: "unruled_tool",
    input: { note: "carried-custom-input" },
    target: null,
    carried: ["carried-custom-input"],
  },
] as const;

describe("what a call carries", () => {
  it.each(carriedRows)(
    "never reaches the audit from Pi's $toolName",
    async ({ toolName, input, target, carried }) => {
      const operation = piToolOperation({ toolName, input, owner: "guard" });
      const { records, text } = await decide({ operation });
      expect(records).toEqual([expect.objectContaining({ target })]);
      for (const value of carried) expect(text).not.toContain(value);
    },
  );
});
