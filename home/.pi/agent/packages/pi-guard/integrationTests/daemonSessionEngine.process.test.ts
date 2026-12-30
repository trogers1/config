import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog } from "../daemon/auditLog";
import {
  searchToolBlockedReason,
  type Operation,
  type ToolOwner,
} from "../modules/core.lib";
import { PERMISSION_BLOCK_PREFIX } from "../modules/engine.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import {
  encodeFrame,
  maxFrameBytes,
  maxOperationTextLength,
  parseMessage,
  type RequestMessage,
} from "../modules/protocol.lib";
import { request, type DaemonClient } from "./support/daemonClient";
import {
  connect,
  importSource,
  startTestDaemon,
  teamPolicySource,
  teamProfile,
  type DevDaemon,
} from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";
import {
  startSessionProcessTree,
  type SessionProcessTree,
} from "./support/sessionProcess";

// Q-1: each daemon session runs its own session engine, through the real
// daemon process, real sockets and a real store on disk. Test doubles: none.
// The profile source is imported through the daemon's own store.

/** The adapter requests these tests send. */
type SentRequest =
  | RequestMessage<"session.register">
  | RequestMessage<"session.status">
  | RequestMessage<"call.request">
  | RequestMessage<"call.cancel">;

let daemon: DevDaemon;
const directories: string[] = [];

const trees: SessionProcessTree[] = [];

afterEach(() => {
  for (const tree of trees.splice(0)) tree.dispose();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function projectDirectory(): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  directories.push(directory);
  return directory;
}

const adapter = () => connect({ target: daemon, role: "adapter" });

/** Send `message` and parse the answer under the protocol's own rules. */
const ask = ({
  client,
  message,
}: {
  readonly client: DaemonClient;
  readonly message: SentRequest;
}) => request({ client, role: "adapter", message });

/**
 * Send `requests` in one write, so each is read before the one ahead of it
 * settles, and return the answers by requestId: they arrive as they settle.
 */
async function sendTogether({
  client,
  requests,
}: {
  readonly client: DaemonClient;
  readonly requests: readonly SentRequest[];
}) {
  client.sendRaw({
    bytes: Buffer.concat(requests.map((message) => encodeFrame({ message }))),
  });
  const outstandingRequests = new Map(
    requests.map(({ requestId, method }) => [requestId, method] as const),
  );
  const answers = new Map<number, unknown>();
  while (answers.size < requests.length) {
    const response = parseMessage({
      direction: "fromDaemon",
      role: "adapter",
      unverifiedMessage: await client.nextFrame(),
      outstandingRequests,
    });
    if (response.type !== "response")
      throw new Error(`Expected a response, got a ${response.type}`);
    answers.set(response.requestId, response);
  }
  return answers;
}

/** Register the client's session at `startupCwd`. */
function register({
  client,
  startupCwd,
}: {
  readonly client: DaemonClient;
  readonly startupCwd: string;
}) {
  const sample = requestMessage({ method: "session.register", requestId: 0 });
  return ask({
    client,
    message: { ...sample, params: { ...sample.params, startupCwd } },
  });
}

const status = ({ client }: { readonly client: DaemonClient }) =>
  ask({
    client,
    message: requestMessage({ method: "session.status", requestId: 1 }),
  });

describe("a daemon session's engine", () => {
  it("reports the profile the daemon chose for the session", async () => {
    daemon = await startTestDaemon();
    const project = projectDirectory();
    importSource({
      stateRoot: daemon.stateRoot,
      source: teamPolicySource({ directory: project }),
    });
    const client = await adapter();
    expect(await register({ client, startupCwd: project })).toMatchObject({
      ok: true,
      result: { profile: teamProfile },
    });
    const namesTeamProfile: unknown = expect.stringContaining(teamProfile);
    expect(await status({ client })).toMatchObject({
      ok: true,
      result: { statusLine: namesTeamProfile },
    });
  });

  it("answers status only on the connection that registered the session", async () => {
    daemon = await startTestDaemon();
    const registered = await adapter();
    expect(
      await register({ client: registered, startupCwd: projectDirectory() }),
    ).toMatchObject({ ok: true });
    // The same process, another connection: it registered nothing.
    const other = await adapter();
    expect(await status({ client: other })).toMatchObject({
      ok: false,
      error: { code: "unknown_session" },
    });
  });
});

function callRequest({
  requestId,
  callId,
  operation,
  owner = "guard",
}: {
  readonly requestId: number;
  readonly callId: string;
  readonly operation: Operation;
  readonly owner?: ToolOwner;
}): RequestMessage<"call.request"> {
  const sample = requestMessage({ method: "call.request", requestId });
  return { ...sample, params: { callId, operation, owner } };
}

/** A daemon with one session, registered on `client` at `project`. */
async function registeredSession() {
  daemon = await startTestDaemon();
  const project = projectDirectory();
  const client = await adapter();
  expect(await register({ client, startupCwd: project })).toMatchObject({
    ok: true,
  });
  return { client, project };
}

function cancelRequest({
  requestId,
  callId,
}: {
  readonly requestId: number;
  readonly callId: string;
}): RequestMessage<"call.cancel"> {
  const sample = requestMessage({ method: "call.cancel", requestId });
  return { ...sample, params: { callId } };
}

/** The call audit records so far. */
function callRecords() {
  const read = readAuditLog({
    directory: guardLayoutFor({ stateRoot: daemon.stateRoot }).auditDirectory,
  });
  expect(read.problems).toEqual([]);
  return read.records.filter((record) => record.kind.startsWith("call."));
}

/** The `call.decided` audit records so far. */
function decidedRecords() {
  return callRecords().filter((record) => record.kind === "call.decided");
}

describe("call.request", () => {
  it("allows reading a file in the session root, and records it", async () => {
    const { client, project } = await registeredSession();
    const file = path.join(project, "README.md");
    fs.writeFileSync(file, "hello\n");
    const operation = { kind: "path", context: "read", path: file } as const;
    expect(
      await ask({
        client,
        message: callRequest({ requestId: 1, callId: "c1", operation }),
      }),
    ).toMatchObject({
      ok: true,
      result: { state: "decided", decision: "allow" },
    });
    expect(decidedRecords()).toMatchObject([
      { callId: "c1", operationKind: "path", command: null, decision: "allow" },
    ]);
  });

  it("denies a write to the daemon's own state", async () => {
    const { client } = await registeredSession();
    const operation = {
      kind: "path",
      context: "write",
      path: guardLayoutFor({ stateRoot: daemon.stateRoot }).profilesFile,
    } as const;
    expect(
      await ask({
        client,
        message: callRequest({ requestId: 1, callId: "c1", operation }),
      }),
    ).toMatchObject({
      ok: true,
      result: { state: "decided", decision: "deny" },
    });
  });

  it("denies Pi's search tool, naming why, and records it", async () => {
    const { client, project } = await registeredSession();
    const operation = { kind: "search", path: project } as const;
    expect(
      await ask({
        client,
        message: callRequest({ requestId: 1, callId: "c1", operation }),
      }),
    ).toMatchObject({
      ok: true,
      result: {
        state: "decided",
        decision: "deny",
        message: `${PERMISSION_BLOCK_PREFIX}${searchToolBlockedReason}`,
      },
    });
    expect(decidedRecords()).toMatchObject([
      { callId: "c1", operationKind: "search", decision: "deny" },
    ]);
  });

  it("records a shell call's full command", async () => {
    const { client } = await registeredSession();
    const command = "ls -la";
    const response = await ask({
      client,
      message: callRequest({
        requestId: 1,
        callId: "c1",
        operation: { kind: "shell", command },
      }),
    });
    expect(response).toMatchObject({ ok: true, result: { state: "decided" } });
    expect(decidedRecords()).toMatchObject([
      { callId: "c1", operationKind: "shell", command },
    ]);
  });

  it("answers a search's protected-path rewrite and audits it", async () => {
    const { client } = await registeredSession();
    const command = "rg needle .";
    const response = await ask({
      client,
      message: callRequest({
        requestId: 1,
        callId: "c1",
        operation: { kind: "shell", command },
      }),
    });
    // The session's guard paths are protected: the daemon's state root.
    const protectsStateRoot: unknown = expect.stringMatching(
      new RegExp(`--iglob '!\\*\\*[^']*/${path.basename(daemon.stateRoot)}'`),
    );
    const rewritten = { kind: "shell", command: protectsStateRoot };
    expect(response).toMatchObject({
      ok: true,
      result: { state: "decided", rewrittenOperation: rewritten },
    });
    // The audit holds the command as rewritten: what would run (Q-8).
    const [record] = decidedRecords();
    expect(response).toMatchObject({
      result: { rewrittenOperation: { command: record?.command } },
    });
  });

  it("refuses a search too long to answer in one frame, and keeps serving other sessions", async () => {
    const { client } = await registeredSession();
    // Another process's session, on its own connection.
    const other = startSessionProcessTree({ socketPath: daemon.requestSocket });
    trees.push(other);
    expect(
      await other.register({ path: [], startupCwd: projectDirectory() }),
    ).toMatchObject({ ok: true });
    const searchFor = ({ pattern }: { readonly pattern: string }) =>
      callRequest({
        requestId: 1,
        callId: "c1",
        operation: { kind: "shell", command: `rg ${pattern} .` },
      });
    // The request frame is just under the cap; its rewritten answer is not.
    const overhead = encodeFrame({ message: searchFor({ pattern: "" }) });
    const message = searchFor({
      pattern: "a".repeat(maxFrameBytes - overhead.length),
    });

    client.send({ message });

    expect(await client.nextFrame()).toMatchObject({
      type: "error",
      error: { code: "invalid_message" },
    });
    await client.closed;
    expect(
      await other.request({
        path: [],
        message: requestMessage({ method: "session.status", requestId: 1 }),
      }),
    ).toMatchObject({ ok: true });
  });

  it("answers a search whose command is as long as a request may carry", async () => {
    const { client } = await registeredSession();
    const command = `rg ${"a".repeat(maxOperationTextLength - "rg  .".length)} .`;
    expect(
      await ask({
        client,
        message: callRequest({
          requestId: 1,
          callId: "c1",
          operation: { kind: "shell", command },
        }),
      }),
    ).toMatchObject({
      ok: true,
      result: { state: "decided", decision: "allow" },
    });
  });

  it("denies a native operation for a tool another component owns", async () => {
    const { client, project } = await registeredSession();
    const operation = { kind: "path", context: "read", path: project } as const;
    expect(
      await ask({
        client,
        message: callRequest({
          requestId: 1,
          callId: "c1",
          operation,
          owner: "other",
        }),
      }),
    ).toMatchObject({ ok: true, result: { decision: "deny" } });
  });

  it("blocks a live session's calls once its store is edited outside the daemon", async () => {
    daemon = await startTestDaemon();
    const project = projectDirectory();
    importSource({
      stateRoot: daemon.stateRoot,
      source: teamPolicySource({ directory: project }),
    });
    const client = await adapter();
    expect(await register({ client, startupCwd: project })).toMatchObject({
      ok: true,
      result: { profile: teamProfile },
    });
    const operation = { kind: "path", context: "read", path: project } as const;
    expect(
      await ask({
        client,
        message: callRequest({ requestId: 1, callId: "c1", operation }),
      }),
    ).toMatchObject({ ok: true, result: { decision: "allow" } });
    // A valid source the store did not write: adopting it would still allow.
    const { profilesFile } = guardLayoutFor({ stateRoot: daemon.stateRoot });
    fs.appendFileSync(profilesFile, "\n");
    const storeFailure: unknown = expect.stringContaining("source_changed");
    expect(
      await ask({
        client,
        message: callRequest({ requestId: 2, callId: "c2", operation }),
      }),
    ).toMatchObject({
      ok: true,
      result: { decision: "deny", message: storeFailure },
    });
  });

  it("refuses a reused callId while the first is still being decided", async () => {
    const { client, project } = await registeredSession();
    const operation = { kind: "path", context: "read", path: project } as const;
    const byId = await sendTogether({
      client,
      requests: [1, 2].map((requestId) =>
        callRequest({ requestId, callId: "c1", operation }),
      ),
    });
    expect(byId.get(1)).toMatchObject({ ok: true });
    expect(byId.get(2)).toMatchObject({
      ok: false,
      error: { code: "call_already_exists" },
    });
    expect(decidedRecords()).toHaveLength(1);
  });
});

describe("call.cancel", () => {
  it("denies a call still being decided, and audits the cancel", async () => {
    const { client, project } = await registeredSession();
    const operation = { kind: "path", context: "read", path: project } as const;
    // The cancel is read while the request is being decided.
    const byId = await sendTogether({
      client,
      requests: [
        callRequest({ requestId: 1, callId: "c1", operation }),
        cancelRequest({ requestId: 2, callId: "c1" }),
      ],
    });
    expect(byId.get(1)).toMatchObject({
      ok: true,
      result: { decision: "deny" },
    });
    expect(byId.get(2)).toMatchObject({
      ok: true,
      result: { outcome: "cancelled" },
    });
    expect(callRecords()).toMatchObject([
      { kind: "call.cancelled", callId: "c1", cause: "request" },
    ]);
  });

  it("leaves a decided call as it is", async () => {
    const { client, project } = await registeredSession();
    const operation = { kind: "path", context: "read", path: project } as const;
    expect(
      await ask({
        client,
        message: callRequest({ requestId: 1, callId: "c1", operation }),
      }),
    ).toMatchObject({ ok: true, result: { decision: "allow" } });
    expect(
      await ask({
        client,
        message: cancelRequest({ requestId: 2, callId: "c1" }),
      }),
    ).toMatchObject({ ok: true, result: { outcome: "alreadyResolved" } });
    expect(callRecords()).toMatchObject([{ kind: "call.decided" }]);
  });

  it("answers unknown_call for a call the session never had", async () => {
    const { client } = await registeredSession();
    expect(
      await ask({
        client,
        message: cancelRequest({ requestId: 1, callId: "c9" }),
      }),
    ).toMatchObject({ ok: false, error: { code: "unknown_call" } });
  });
});
