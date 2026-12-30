import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog } from "../daemon/auditLog";
import { type Operation } from "../modules/core.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { parseOrThrow } from "../modules/policyHelpers";
import { protocolMethods, type RequestMessage } from "../modules/protocol.lib";
import { request as exchange, type DaemonClient } from "./support/daemonClient";
import {
  connect,
  importTeamPolicy,
  startTestDaemon,
  type DevDaemon,
} from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";

// `call.begin` (P5, D32) through the real daemon process, real sockets and
// the real session engine: this test process is the adapter and registers
// its own session at the daemon's state root. Test doubles: none.

const shellCall = { kind: "shell", command: "ls -la" } as const;
/** A tool no rule names: the engine decides it as an ASK. */
const askedCall = {
  kind: "customTool",
  toolName: "unruled_tool",
  input: { value: 1 },
} as const satisfies Operation;
const anyString: unknown = expect.any(String);

/** The adapter requests these tests send. */
type SentRequest =
  | RequestMessage<"session.register">
  | RequestMessage<"call.request">
  | RequestMessage<"call.cancel">
  | RequestMessage<"call.begin">
  | RequestMessage<"posture.set">;

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

/** Send one request and parse the next frame as its response. */
const send = ({
  client,
  message,
}: {
  readonly client: DaemonClient;
  readonly message: SentRequest;
}) => exchange({ client, role: "adapter", message });

/** A daemon, and an adapter whose session is registered in a project. */
async function registered() {
  const daemon = await startTestDaemon();
  const client = await connect({ target: daemon, role: "adapter" });
  const project = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  directories.push(project);
  const sample = requestMessage({ method: "session.register", requestId: 0 });
  expect(
    await send({
      client,
      message: {
        ...sample,
        params: { ...sample.params, startupCwd: project },
      },
    }),
  ).toMatchObject({ ok: true });
  return { client, target: daemon, project };
}

let nextRequestId = 1;

function request({
  client,
  callId,
  operation,
}: {
  readonly client: DaemonClient;
  readonly callId: string;
  readonly operation: Operation;
}) {
  const sample = requestMessage({
    method: "call.request",
    requestId: nextRequestId++,
  });
  return send({
    client,
    message: { ...sample, params: { callId, operation, owner: "guard" } },
  });
}

function begin({
  client,
  callId,
  operation,
}: {
  readonly client: DaemonClient;
  readonly callId: string;
  readonly operation: Operation;
}) {
  const sample = requestMessage({
    method: "call.begin",
    requestId: nextRequestId++,
  });
  return send({
    client,
    message: { ...sample, params: { callId, operation } },
  });
}

/** The `call.begun` audit records so far. */
function begunRecords({ target }: { readonly target: DevDaemon }) {
  const read = readAuditLog({
    directory: guardLayoutFor({ stateRoot: target.stateRoot }).auditDirectory,
  });
  expect(read.problems).toEqual([]);
  return read.records.filter((record) => record.kind === "call.begun");
}

describe("call.begin", () => {
  it("issues an allowed shell call its exec ticket, once, and audits it", async () => {
    const { client, target } = await registered();
    expect(
      await request({ client, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true, result: { decision: "allow" } });

    expect(
      await begin({ client, callId: "c1", operation: shellCall }),
    ).toMatchObject({
      ok: true,
      result: { execTicket: anyString },
    });
    expect(
      await begin({ client, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: false, error: { code: "call_already_begun" } });
    expect(begunRecords({ target })).toMatchObject([
      { callId: "c1", ticketIssued: true },
    ]);
  });

  it("begins an allowed call that is not shell without a ticket", async () => {
    const { client, target, project } = await registered();
    const file = path.join(project, "README.md");
    fs.writeFileSync(file, "hello\n");
    const operation = { kind: "path", context: "read", path: file } as const;
    expect(await request({ client, callId: "c1", operation })).toMatchObject({
      ok: true,
      result: { decision: "allow" },
    });

    expect(await begin({ client, callId: "c1", operation })).toStrictEqual(
      expect.objectContaining({ ok: true, result: {} }),
    );
    expect(begunRecords({ target })).toMatchObject([
      { callId: "c1", ticketIssued: false },
    ]);
  });

  it("refuses an operation other than the one decided, and then begins the decided one", async () => {
    const { client } = await registered();
    await request({ client, callId: "c1", operation: shellCall });
    const other = { kind: "shell", command: "ls -l" } as const;

    expect(
      await begin({ client, callId: "c1", operation: other }),
    ).toMatchObject({ ok: false, error: { code: "operation_mismatch" } });
    expect(
      await begin({ client, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true });
  });

  it("refuses a rewritten call's original operation, and begins its rewrite", async () => {
    const { client } = await registered();
    const original = { kind: "shell", command: "rg needle ." } as const;
    const decided = await request({
      client,
      callId: "c1",
      operation: original,
    });
    if (
      decided.type !== "response" ||
      !decided.ok ||
      !("rewrittenOperation" in decided.result) ||
      decided.result.rewrittenOperation === undefined
    )
      throw new Error(`Expected a rewrite: ${JSON.stringify(decided)}`);

    expect(
      await begin({ client, callId: "c1", operation: original }),
    ).toMatchObject({ ok: false, error: { code: "operation_mismatch" } });
    expect(
      await begin({
        client,
        callId: "c1",
        operation: decided.result.rewrittenOperation,
      }),
    ).toMatchObject({
      ok: true,
      result: { execTicket: anyString },
    });
  });

  it("refuses a call that was denied, one still pending, and one never requested", async () => {
    const { client, target } = await registered();
    const denied = {
      kind: "path",
      context: "write",
      path: guardLayoutFor({ stateRoot: target.stateRoot }).profilesFile,
    } as const;
    await request({ client, callId: "denied", operation: denied });
    await request({ client, callId: "pending", operation: askedCall });

    expect(
      await begin({ client, callId: "denied", operation: denied }),
    ).toMatchObject({ ok: false, error: { code: "call_not_allowed" } });
    expect(
      await begin({ client, callId: "pending", operation: askedCall }),
    ).toMatchObject({ ok: false, error: { code: "call_not_allowed" } });
    expect(
      await begin({ client, callId: "never", operation: shellCall }),
    ).toMatchObject({ ok: false, error: { code: "unknown_call" } });
    expect(begunRecords({ target })).toStrictEqual([]);
  });

  it("refuses, for good, a call decided before the session's posture changed", async () => {
    const { client, target } = await registered();
    expect(
      await request({ client, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true, result: { decision: "allow" } });
    // From the registered default, `deny` applies at once.
    const posture = requestMessage({
      method: "posture.set",
      requestId: nextRequestId++,
    });
    expect(
      await send({
        client,
        message: { ...posture, params: { posture: "deny" } },
      }),
    ).toMatchObject({ ok: true, result: { state: "applied" } });

    expect(
      await begin({ client, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: false, error: { code: "stale_revision" } });
    expect(
      await begin({ client, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: false, error: { code: "stale_revision" } });
    expect(begunRecords({ target })).toStrictEqual([]);
  });

  it("refuses a call decided before the session's policy changed", async () => {
    const { client, target, project } = await registered();
    const operation = { kind: "path", context: "read", path: project } as const;
    expect(await request({ client, callId: "c1", operation })).toMatchObject({
      ok: true,
      result: { decision: "allow" },
    });
    importTeamPolicy({ stateRoot: target.stateRoot });
    // The engine adopts the new policy when it next decides.
    expect(await request({ client, callId: "c2", operation })).toMatchObject({
      ok: true,
      result: { decision: "allow" },
    });

    expect(await begin({ client, callId: "c1", operation })).toMatchObject({
      ok: false,
      error: { code: "stale_revision" },
    });
    expect(await begin({ client, callId: "c2", operation })).toMatchObject({
      ok: true,
    });
  });

  it("refuses a call decided before the session's configuration failed", async () => {
    const { client, target, project } = await registered();
    const operation = { kind: "path", context: "read", path: project } as const;
    expect(await request({ client, callId: "c1", operation })).toMatchObject({
      ok: true,
      result: { decision: "allow" },
    });
    // A source the store never wrote: the store fails, and so does the engine.
    const { profilesFile } = guardLayoutFor({ stateRoot: target.stateRoot });
    fs.writeFileSync(profilesFile, "{}", { mode: 0o600 });
    expect(await request({ client, callId: "c2", operation })).toMatchObject({
      ok: true,
      result: { decision: "deny" },
    });

    expect(await begin({ client, callId: "c1", operation })).toMatchObject({
      ok: false,
      error: { code: "stale_revision" },
    });
  });

  it("refuses a call decided before the store changed, with no call since", async () => {
    const { client, target, project } = await registered();
    const operation = { kind: "path", context: "read", path: project } as const;
    expect(await request({ client, callId: "c1", operation })).toMatchObject({
      ok: true,
      result: { decision: "allow" },
    });
    // No call.request follows, so the session's engine has not refreshed.
    importTeamPolicy({ stateRoot: target.stateRoot });

    expect(await begin({ client, callId: "c1", operation })).toMatchObject({
      ok: false,
      error: { code: "stale_revision" },
    });
  });

  it("refuses a call decided before the store failed, with no call since", async () => {
    const { client, target, project } = await registered();
    const operation = { kind: "path", context: "read", path: project } as const;
    expect(await request({ client, callId: "c1", operation })).toMatchObject({
      ok: true,
      result: { decision: "allow" },
    });
    const { profilesFile } = guardLayoutFor({ stateRoot: target.stateRoot });
    fs.writeFileSync(profilesFile, "{}", { mode: 0o600 });

    expect(await begin({ client, callId: "c1", operation })).toMatchObject({
      ok: false,
      error: { code: "stale_revision" },
    });
  });

  it("refuses a call cancelled before it was decided", async () => {
    const { client } = await registered();
    await request({ client, callId: "c1", operation: askedCall });
    const cancel = requestMessage({
      method: "call.cancel",
      requestId: nextRequestId++,
    });
    await send({ client, message: { ...cancel, params: { callId: "c1" } } });

    expect(
      await begin({ client, callId: "c1", operation: askedCall }),
    ).toMatchObject({ ok: false, error: { code: "call_cancelled" } });
  });
});

describe("exec.redeem by the session's own process", () => {
  it("refuses the process that registered the session: only a descendant redeems", async () => {
    const { client, target } = await registered();
    await request({ client, callId: "c1", operation: shellCall });
    const begun = await begin({ client, callId: "c1", operation: shellCall });
    if (begun.type !== "response" || !begun.ok)
      throw new Error(`call.begin failed: ${JSON.stringify(begun)}`);
    const { execTicket } = parseOrThrow({
      unverifiedData: begun.result,
      schema: protocolMethods["call.begin"].result,
      message: "a call.begin result",
    });
    if (execTicket === undefined)
      throw new Error("The daemon issued the shell call no ticket");

    // This test process registered the session, on its adapter connection.
    const exec = await connect({ target, role: "exec" });
    const redeem = requestMessage({ method: "exec.redeem", requestId: 0 });
    expect(
      await exchange({
        client: exec,
        role: "exec",
        message: { ...redeem, params: { ticket: execTicket } },
      }),
    ).toMatchObject({ ok: false, error: { code: "peer_not_authorized" } });
  });
});
