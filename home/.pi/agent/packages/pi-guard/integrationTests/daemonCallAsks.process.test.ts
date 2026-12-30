import { describe, expect, it } from "vitest";
import { readAuditLog } from "../daemon/auditLog";
import { postureChangedMessage } from "../daemon/calls";
import { type Operation } from "../modules/core.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { type MethodParams } from "../modules/protocol.lib";
import {
  nextMessage,
  request,
  type DaemonClient,
} from "./support/daemonClient";
import {
  importTeamPolicy,
  registeredWithApprover,
  startApprovingDaemon as start,
  type DevDaemon,
} from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";

// A call whose decision is an ASK (D28), through the real daemon process,
// real sockets and the real session engine: this test process is the adapter
// (it registers its own session) and the scripted approver the daemon is
// configured to accept. Real Touch ID is M6; the attestation is trusted
// because only a verified approver peer can send it (D3). Test doubles: none.

/** A tool no rule names: the engine decides it as an ASK. */
const askedOperation = {
  kind: "customTool",
  toolName: "unruled_tool",
  input: { value: 1 },
} as const satisfies Operation;
const callId = "c1";
const { attestation } = requestMessage({
  method: "ask.decide",
  requestId: 0,
}).params;
const anyString: unknown = expect.any(String);

/** Request the asked call as `id`; resolves with the daemon's answer. */
function requestCall({
  adapter,
  requestId,
  id = callId,
}: {
  readonly adapter: DaemonClient;
  readonly requestId: number;
  readonly id?: string;
}) {
  const sample = requestMessage({ method: "call.request", requestId });
  return request({
    client: adapter,
    role: "adapter",
    message: {
      ...sample,
      params: { callId: id, operation: askedOperation, owner: "guard" },
    },
  });
}

/** Send an approver's decision on `askId`; the frames follow. */
function decide({
  approver,
  askId,
  choice,
}: {
  readonly approver: DaemonClient;
  readonly askId: string;
  readonly choice: MethodParams<"ask.decide">["choice"];
}) {
  approver.send({
    message: {
      ...requestMessage({ method: "ask.decide", requestId: 0 }),
      params: { askId, viewRevision: 0, choice, attestation },
    },
  });
}

/** The `call.*` audit records so far. */
function callRecords({ target }: { readonly target: DevDaemon }) {
  const read = readAuditLog({
    directory: guardLayoutFor({ stateRoot: target.stateRoot }).auditDirectory,
  });
  expect(read.problems).toEqual([]);
  return read.records.filter((record) => record.kind.startsWith("call."));
}

/** The call's ASK, as the approver was just told about it. */
async function addedAsk({
  approver,
  sessionId,
}: {
  readonly approver: DaemonClient;
  readonly sessionId: string;
}) {
  const added = await nextMessage({ client: approver, role: "approver" });
  expect(added).toStrictEqual({
    type: "event",
    event: "ask.added",
    data: {
      ask: {
        askId: anyString,
        sessionId,
        viewRevision: 0,
        subject: {
          kind: "call",
          callId,
          operation: askedOperation,
          owner: "guard",
          message: anyString,
        },
      },
    },
  });
  if (added.type !== "event" || added.event !== "ask.added")
    throw new Error(`Not ask.added: ${JSON.stringify(added)}`);
  return added.data.ask.askId;
}

describe("a call decided by an ASK", () => {
  it.each([
    { choice: { kind: "allowOnce" }, decision: "allow" },
    { choice: { kind: "deny" }, decision: "deny" },
  ] as const)(
    "answers pending, and resolves the call $decision when an approver decides $choice.kind",
    async ({ choice, decision }) => {
      const target = await start();
      const { approver, adapter, sessionId } = await registeredWithApprover({
        target,
      });

      const answer = await requestCall({ adapter, requestId: 1 });
      const askId = await addedAsk({ approver, sessionId });
      expect(answer).toMatchObject({
        requestId: 1,
        ok: true,
        result: { state: "pending", askId },
      });
      expect(callRecords({ target })).toStrictEqual([]);

      decide({ approver, askId, choice });

      expect(
        await nextMessage({ client: adapter, role: "adapter" }),
      ).toStrictEqual({
        type: "event",
        event: "call.resolved",
        data: { callId, askId, decision, message: anyString },
      });
      expect(callRecords({ target })).toMatchObject([
        { kind: "call.decided", callId, decision },
      ]);
    },
  );

  it("denies, and records denied, a call an approver allows after the session's posture changed", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    const askId = await addedAsk({ approver, sessionId });
    // While the call waits on its ASK: `deny` applies at once.
    const posture = requestMessage({ method: "posture.set", requestId: 2 });
    expect(
      await request({
        client: adapter,
        role: "adapter",
        message: { ...posture, params: { posture: "deny" } },
      }),
    ).toMatchObject({ ok: true, result: { state: "applied" } });

    decide({ approver, askId, choice: { kind: "allowOnce" } });

    // The posture change was told to the adapter before its answer.
    expect(
      await nextMessage({ client: adapter, role: "adapter" }),
    ).toMatchObject({ event: "session.changed", data: { posture: "deny" } });
    expect(
      await nextMessage({ client: adapter, role: "adapter" }),
    ).toStrictEqual({
      type: "event",
      event: "call.resolved",
      data: {
        callId,
        askId,
        decision: "deny",
        message: postureChangedMessage,
      },
    });
    expect(callRecords({ target })).toMatchObject([
      { kind: "call.decided", callId, decision: "deny" },
    ]);
  });

  it("denies, and records denied, a call an approver allows after the policy changed", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    const askId = await addedAsk({ approver, sessionId });
    // While the call waits on its ASK: the store changes, and another call
    // on the session makes its engine adopt the new policy.
    importTeamPolicy({ stateRoot: target.stateRoot });
    const sample = requestMessage({ method: "call.request", requestId: 2 });
    const read = {
      kind: "path",
      context: "read",
      path: target.stateRoot,
    } as const satisfies Operation;
    expect(
      await request({
        client: adapter,
        role: "adapter",
        message: {
          ...sample,
          params: { callId: "c2", operation: read, owner: "guard" },
        },
      }),
    ).toMatchObject({ ok: true, result: { state: "decided" } });

    decide({ approver, askId, choice: { kind: "allowOnce" } });

    // The allow is stale, so the engine restarts and, its one ASK spent,
    // does not approve the tool. The daemon's own check would deny an allow
    // here too, as "policy changed": the engine's reason is what shows the
    // allow was found stale before it reached the engine.
    const engineRefusal: unknown = expect.stringContaining(
      `${askedOperation.toolName} was not approved`,
    );
    // The adoption by c2 was told to the adapter before c2's answer.
    expect(
      await nextMessage({ client: adapter, role: "adapter" }),
    ).toMatchObject({ event: "session.changed" });
    expect(
      await nextMessage({ client: adapter, role: "adapter" }),
    ).toStrictEqual({
      type: "event",
      event: "call.resolved",
      data: { callId, askId, decision: "deny", message: engineRefusal },
    });
    expect(callRecords({ target })).toMatchObject([
      { kind: "call.decided", callId: "c2" },
      { kind: "call.decided", callId, decision: "deny" },
    ]);
  });

  it("withdraws the ASK when the call is cancelled, and records no decision", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    const askId = await addedAsk({ approver, sessionId });
    const cancel = requestMessage({ method: "call.cancel", requestId: 2 });

    const cancelled = await request({
      client: adapter,
      role: "adapter",
      message: { ...cancel, params: { callId } },
    });

    expect(cancelled).toMatchObject({
      ok: true,
      result: { outcome: "cancelled" },
    });
    expect(await approver.nextFrame()).toStrictEqual({
      type: "event",
      event: "ask.resolved",
      data: { askId, decision: "deny" },
    });
    decide({ approver, askId, choice: { kind: "allowOnce" } });
    expect(await approver.nextFrame()).toMatchObject({
      ok: false,
      error: { code: "already_resolved" },
    });
    expect(callRecords({ target })).toMatchObject([
      { kind: "call.cancelled", callId, cause: "request" },
    ]);
  });

  it("withdraws the ASK when the adapter disconnects, and records the call cancelled by the session's end", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    const askId = await addedAsk({ approver, sessionId });

    adapter.destroy();

    expect(await approver.nextFrame()).toStrictEqual({
      type: "event",
      event: "ask.resolved",
      data: { askId, decision: "deny" },
    });
    expect(await approver.nextFrame()).toMatchObject({
      event: "session.ended",
    });
    expect(callRecords({ target })).toMatchObject([
      {
        kind: "call.cancelled",
        sessionId,
        callId,
        cause: "sessionEnded",
      },
    ]);
  });

  it("answers too_many_pending past the session's pending-ASK limit, and denies that call", async () => {
    const target = await start({ pendingAsksPerSession: 1 });
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    await addedAsk({ approver, sessionId });

    const second = await requestCall({ adapter, requestId: 2, id: "c2" });

    expect(second).toMatchObject({
      requestId: 2,
      ok: false,
      error: { code: "too_many_pending" },
    });
    expect(callRecords({ target })).toMatchObject([
      { kind: "call.decided", callId: "c2", decision: "deny" },
    ]);
  });
});
