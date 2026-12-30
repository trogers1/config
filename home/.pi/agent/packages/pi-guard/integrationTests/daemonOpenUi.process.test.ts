import { describe, expect, it } from "vitest";
import { protocolMethods, type MethodParams } from "../modules/protocol.lib";
import {
  nextMessage,
  request,
  type DaemonClient,
} from "./support/daemonClient";
import {
  connect,
  registeredWithApprover,
  startApprovingDaemon as start,
} from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";

// `session.openUi` through the real daemon process and real sockets: this
// test process is both the adapter (it registers its own session) and the
// scripted approver, which the daemon is configured to accept. It is the
// first wire method that opens an ASK. Test doubles: none.

/** Every view an adapter may ask for, from the method's own schema. */
const views = protocolMethods[
  "session.openUi"
].params.properties.view.anyOf.map((literal) => literal.const);
const { view } = requestMessage({
  method: "session.openUi",
  requestId: 0,
}).params;
const { attestation } = requestMessage({
  method: "ask.decide",
  requestId: 0,
}).params;

/** Any string: the ASK id, which the daemon chooses. */
const anyString: unknown = expect.any(String);

function openUi({
  adapter,
  requestId,
  asked = view,
}: {
  readonly adapter: DaemonClient;
  readonly requestId: number;
  readonly asked?: MethodParams<"session.openUi">["view"];
}) {
  return request({
    client: adapter,
    role: "adapter",
    message: {
      ...requestMessage({ method: "session.openUi", requestId }),
      params: { view: asked },
    },
  });
}

/** The ASK an approver was just told about. */
async function addedAsk({ approver }: { readonly approver: DaemonClient }) {
  const added = await nextMessage({ client: approver, role: "approver" });
  if (added.type !== "event" || added.event !== "ask.added")
    throw new Error(`Not ask.added: ${JSON.stringify(added)}`);
  return added.data.ask;
}

describe("session.openUi", () => {
  it.each(views)(
    "answers {} at once and asks the approvers to show %s for the session",
    async (asked) => {
      const target = await start();
      const { approver, adapter, sessionId } = await registeredWithApprover({
        target,
      });

      const response = await openUi({ adapter, requestId: 1, asked });

      expect(response).toStrictEqual({
        type: "response",
        method: "session.openUi",
        requestId: 1,
        ok: true,
        result: {},
      });
      expect(await addedAsk({ approver })).toStrictEqual({
        askId: anyString,
        sessionId,
        viewRevision: 0,
        subject: { kind: "openUi", view: asked },
      });
    },
  );

  it.each([
    { choice: { kind: "deny" }, decision: "deny" },
    { choice: { kind: "allowOnce" }, decision: "allow" },
  ] as const)(
    "resolves the ASK when an approver decides $choice.kind",
    async ({ choice, decision }) => {
      const target = await start();
      const { approver, adapter } = await registeredWithApprover({ target });
      await openUi({ adapter, requestId: 1 });
      const { askId } = await addedAsk({ approver });

      approver.send({
        message: {
          ...requestMessage({ method: "ask.decide", requestId: 0 }),
          params: { askId, viewRevision: 0, choice, attestation },
        },
      });

      // The broadcast precedes the decider's own response.
      expect(await approver.nextFrame()).toStrictEqual({
        type: "event",
        event: "ask.resolved",
        data: { askId, decision },
      });
      expect(await approver.nextFrame()).toStrictEqual({
        type: "response",
        requestId: 0,
        ok: true,
        result: {},
      });
      const late = await connect({ target, role: "approver" });
      expect(await late.nextFrame()).toMatchObject({
        event: "approver.snapshot",
        data: { asks: [] },
      });
    },
  );

  it("refuses to save rules from an ASK that is not a call's", async () => {
    const target = await start();
    const { approver, adapter } = await registeredWithApprover({ target });
    await openUi({ adapter, requestId: 1 });
    const { askId } = await addedAsk({ approver });
    const save = requestMessage({ method: "ask.decide", requestId: 0 });
    expect(save.params.choice.kind).toBe("save");

    approver.send({
      message: { ...save, params: { ...save.params, askId, viewRevision: 0 } },
    });

    // The next frame: no `ask.resolved` was sent before the refusal.
    expect(await approver.nextFrame()).toMatchObject({
      type: "response",
      ok: false,
      error: { code: "save_refused" },
    });
    const late = await connect({ target, role: "approver" });
    expect(await late.nextFrame()).toMatchObject({
      event: "approver.snapshot",
      data: { asks: [{ askId }] },
    });
  });

  it("answers too_many_pending past the session's pending-ASK limit and queues nothing more", async () => {
    const target = await start({ pendingAsksPerSession: 1 });
    const { approver, adapter } = await registeredWithApprover({ target });
    await openUi({ adapter, requestId: 1 });
    const first = await addedAsk({ approver });

    const response = await openUi({ adapter, requestId: 2 });

    expect(response).toMatchObject({
      requestId: 2,
      ok: false,
      error: { code: "too_many_pending" },
    });
    const late = await connect({ target, role: "approver" });
    expect(await late.nextFrame()).toMatchObject({
      event: "approver.snapshot",
      data: { asks: [first] },
    });
  });

  it("withdraws the ASK as a deny when the adapter disconnects", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await openUi({ adapter, requestId: 1 });
    const { askId } = await addedAsk({ approver });

    adapter.destroy();

    expect(await approver.nextFrame()).toStrictEqual({
      type: "event",
      event: "ask.resolved",
      data: { askId, decision: "deny" },
    });
    expect(await approver.nextFrame()).toStrictEqual({
      type: "event",
      event: "session.ended",
      data: { sessionId },
    });
  });

  it("answers unknown_session on another connection of the session's process, queueing nothing", async () => {
    const target = await start();
    await registeredWithApprover({ target });
    const other = await connect({ target, role: "adapter" });

    const response = await openUi({ adapter: other, requestId: 0 });

    expect(response).toMatchObject({
      requestId: 0,
      ok: false,
      error: { code: "unknown_session" },
    });
    const late = await connect({ target, role: "approver" });
    expect(await late.nextFrame()).toMatchObject({
      event: "approver.snapshot",
      data: { asks: [] },
    });
  });
});
