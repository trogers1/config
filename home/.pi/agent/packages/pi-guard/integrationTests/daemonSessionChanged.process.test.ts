import { afterEach, describe, expect, it } from "vitest";
import { type Operation } from "../modules/core.lib";
import {
  parseMessage,
  protocolMethods,
  type MethodName,
  type RequestMessage,
} from "../modules/protocol.lib";
import { parseOrThrow } from "../modules/policyHelpers";
import { storeChanged, usableStatus } from "./support/auditedStore";
import { nextMessage, type DaemonClient } from "./support/daemonClient";
import {
  connect,
  importSource,
  registeredWithApprover,
  startApprovingDaemon as start,
  teamPolicySource,
  teamProfile,
  type DevDaemon,
} from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";
import {
  spawnVias,
  startSessionProcessTree,
  type ProcessPath,
  type SessionProcessTree,
} from "./support/sessionProcess";

// `session.changed` to a session's owner and `session.updated` to every
// approver, through the real daemon process and real sockets. This test
// process is the adapter (it registers its own session) and the scripted
// approver the daemon is configured to accept; a parent and child session
// are real processes (support/sessionProcess.ts). Frames are read in the
// order the daemon wrote them, so an event that should not have been sent
// shows up where the next expected frame should be. Test doubles: none.

const { attestation } = requestMessage({
  method: "ask.decide",
  requestId: 0,
}).params;
/** A tool no rule names: the engine decides it as an ASK. */
const askedOperation = {
  kind: "customTool",
  toolName: "unruled_tool",
  input: { value: 1 },
} as const satisfies Operation;

const trees: SessionProcessTree[] = [];

afterEach(() => {
  for (const tree of trees.splice(0)) tree.dispose();
});

/** Send `message` as the adapter; read the next `count` frames, parsed. */
async function sendAndRead({
  adapter,
  message,
  count,
}: {
  readonly adapter: DaemonClient;
  readonly message: RequestMessage;
  readonly count: number;
}) {
  adapter.send({ message });
  const frames = [];
  for (let read = 0; read < count; read++)
    frames.push(
      await nextMessage({
        client: adapter,
        role: "adapter",
        outstanding: message,
      }),
    );
  return frames;
}

function postureSet({
  requestId,
  posture,
}: {
  readonly requestId: number;
  readonly posture: RequestMessage<"posture.set">["params"]["posture"];
}): RequestMessage<"posture.set"> {
  return {
    ...requestMessage({ method: "posture.set", requestId }),
    params: { posture },
  };
}

/** A request whose sample params need nothing from the session. */
function sampleRequest({
  method,
  requestId,
}: {
  readonly method: Extract<
    MethodName,
    "session.status" | "session.prompt" | "session.explain"
  >;
  readonly requestId: number;
}) {
  return requestMessage({ method, requestId });
}

/** The approver's next frame, parsed. */
function approverFrame({ approver }: { readonly approver: DaemonClient }) {
  return nextMessage({ client: approver, role: "approver" });
}

/** Import a store whose team profile is selected at the daemon's state root. */
function teamAtStateRoot({ target }: { readonly target: DevDaemon }) {
  const source = teamPolicySource({ directory: target.stateRoot });
  importSource({ stateRoot: target.stateRoot, source });
  return { source };
}

describe("a session's posture change", () => {
  it("is told to the owner before the answer, and to the approver, once applied", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });

    const [changed, answer] = await sendAndRead({
      adapter,
      message: postureSet({ requestId: 1, posture: "deny" }),
      count: 2,
    });

    if (answer?.type !== "response" || !answer.ok)
      throw new Error(`posture.set failed: ${JSON.stringify(answer)}`);
    const applied = parseOrThrow({
      unverifiedData: answer.result,
      schema: protocolMethods["posture.set"].result,
      message: "a posture.set result",
    });
    if (applied.state !== "applied")
      throw new Error(`Not applied: ${JSON.stringify(applied)}`);
    const { profile, posture, revisions } = applied;
    expect({ posture, revisions }).toMatchObject({
      posture: "deny",
      revisions: { posture: "1" },
    });
    expect(changed).toStrictEqual({
      type: "event",
      event: "session.changed",
      data: { profile, posture, revisions },
    });
    expect(await approverFrame({ approver })).toMatchObject({
      type: "event",
      event: "session.updated",
      data: { session: { sessionId, profile, posture, revisions } },
    });
  });

  it("is told to the owner and the approver when an approver's allow applies", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    // Pending changes nothing: the answer is the first frame.
    const [pending] = await sendAndRead({
      adapter,
      message: postureSet({ requestId: 1, posture: "allow" }),
      count: 1,
    });
    expect(pending).toMatchObject({ ok: true, result: { state: "pending" } });
    const added = await approverFrame({ approver });
    if (added.type !== "event" || added.event !== "ask.added")
      throw new Error(`Not ask.added: ${JSON.stringify(added)}`);

    approver.send({
      message: {
        ...requestMessage({ method: "ask.decide", requestId: 0 }),
        params: {
          askId: added.data.ask.askId,
          viewRevision: 0,
          choice: { kind: "allowOnce" },
          attestation,
        },
      },
    });

    const allowed = { posture: "allow", revisions: { posture: "1" } };
    expect(await approver.nextFrame()).toMatchObject({
      event: "ask.resolved",
    });
    expect(await approverFrame({ approver })).toMatchObject({
      event: "session.updated",
      data: { session: { sessionId, ...allowed } },
    });
    expect(await approver.nextFrame()).toMatchObject({ ok: true });
    expect(
      await nextMessage({ client: adapter, role: "adapter" }),
    ).toMatchObject({ event: "session.changed", data: allowed });
  });
});

describe("a root session's profile change after a store change", () => {
  it.each(["session.prompt", "session.explain"] as const)(
    "is told to the owner and the approver when %s makes its engine adopt it, and once only",
    async (method) => {
      const target = await start();
      const { approver, adapter, sessionId } = await registeredWithApprover({
        target,
      });
      const { source } = teamAtStateRoot({ target });

      const [changed, answer] = await sendAndRead({
        adapter,
        message: sampleRequest({ method, requestId: 1 }),
        count: 2,
      });

      expect(changed).toMatchObject({
        type: "event",
        event: "session.changed",
        data: { profile: teamProfile, posture: null },
      });
      expect(answer).toMatchObject({ type: "response", ok: true });
      expect(await approverFrame({ approver })).toStrictEqual(
        storeChanged({ store: usableStatus({ source }) }),
      );
      expect(await approverFrame({ approver })).toMatchObject({
        event: "session.updated",
        data: { session: { sessionId, profile: teamProfile } },
      });
      // Asked again, the engine has nothing new: the answer comes first.
      const [again] = await sendAndRead({
        adapter,
        message: sampleRequest({ method, requestId: 2 }),
        count: 1,
      });
      expect(again).toMatchObject({ type: "response", ok: true });
    },
  );

  it("reaches the approver before the ASK the adopting call opens", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    const { source } = teamAtStateRoot({ target });

    const [changed, answer] = await sendAndRead({
      adapter,
      message: {
        ...requestMessage({ method: "call.request", requestId: 1 }),
        params: { callId: "c1", operation: askedOperation, owner: "guard" },
      },
      count: 2,
    });

    expect(await approverFrame({ approver })).toStrictEqual(
      storeChanged({ store: usableStatus({ source }) }),
    );
    expect(await approverFrame({ approver })).toMatchObject({
      event: "session.updated",
      data: { session: { sessionId, profile: teamProfile } },
    });
    expect(await approverFrame({ approver })).toMatchObject({
      event: "ask.added",
      data: { ask: { sessionId } },
    });
    expect(changed).toMatchObject({
      event: "session.changed",
      data: { profile: teamProfile },
    });
    expect(answer).toMatchObject({ ok: true, result: { state: "pending" } });
  });
});

describe("a session whose state is unchanged", () => {
  it("is told nothing by a call or a query", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    const requests: RequestMessage[] = [
      sampleRequest({ method: "session.status", requestId: 1 }),
      sampleRequest({ method: "session.prompt", requestId: 2 }),
      sampleRequest({ method: "session.explain", requestId: 3 }),
      {
        ...requestMessage({ method: "call.request", requestId: 4 }),
        params: {
          callId: "c1",
          operation: { kind: "shell", command: "ls -la" },
          owner: "guard",
        },
      },
    ];
    for (const message of requests) {
      const [answer] = await sendAndRead({ adapter, message, count: 1 });
      expect(answer).toMatchObject({
        type: "response",
        requestId: message.requestId,
        ok: true,
      });
    }

    // The first change sent is the one made next.
    const [changed] = await sendAndRead({
      adapter,
      message: postureSet({ requestId: 5, posture: "deny" }),
      count: 1,
    });
    expect(changed).toMatchObject({
      event: "session.changed",
      data: { posture: "deny", revisions: { posture: "1" } },
    });
    expect(await approverFrame({ approver })).toMatchObject({
      event: "session.updated",
      data: { session: { sessionId, revisions: { posture: "1" } } },
    });
  });
});

/** Register a session for the process at `path`; its registration result. */
async function registerAt({
  tree,
  path,
  target,
}: {
  readonly tree: SessionProcessTree;
  readonly path: ProcessPath;
  readonly target: DevDaemon;
}) {
  const response = parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await tree.register({
      path,
      startupCwd: target.stateRoot,
    }),
    outstandingRequests: new Map([[0, "session.register" as const]]),
  });
  if (response.type !== "response" || !response.ok)
    throw new Error(`Registration failed: ${JSON.stringify(response)}`);
  return parseOrThrow({
    unverifiedData: response.result,
    schema: protocolMethods["session.register"].result,
    message: "a session.register result",
  });
}

describe("a parent session's change", () => {
  it("is told to its child only as the child's own change, when it changes the child's posture", async () => {
    const target = await start();
    const approver = await connect({ target, role: "approver" });
    expect(await approver.nextFrame()).toMatchObject({
      event: "approver.snapshot",
    });
    const tree = startSessionProcessTree({ socketPath: target.requestSocket });
    trees.push(tree);
    const parent = await registerAt({ tree, path: [], target });
    const childPath = [
      await tree.spawnChild({ path: [], via: spawnVias.direct }),
    ];
    const child = await registerAt({ tree, path: childPath, target });
    expect(child.parentSessionId).toBe(parent.sessionId);
    for (const { sessionId } of [parent, child])
      expect(await approverFrame({ approver })).toMatchObject({
        event: "session.added",
        data: { session: { sessionId } },
      });

    const parentDenied = await tree.exchange({
      path: [],
      message: postureSet({ requestId: 1, posture: "deny" }),
    });
    expect(parentDenied.events).toMatchObject([
      { event: "session.changed", data: { posture: "deny" } },
    ]);
    const childStatus = await tree.exchange({
      path: childPath,
      message: sampleRequest({ method: "session.status", requestId: 2 }),
    });
    // The tightening cascades: the child is told of it as its own change.
    expect(childStatus).toMatchObject({
      response: { ok: true },
      events: [{ event: "session.changed", data: { posture: "deny" } }],
    });
    for (const { sessionId } of [parent, child])
      expect(await approverFrame({ approver })).toMatchObject({
        event: "session.updated",
        data: { session: { sessionId, posture: "deny" } },
      });

    // Loosening does not cascade, so the child is not told of it.
    const parentCleared = await tree.exchange({
      path: [],
      message: postureSet({ requestId: 3, posture: "off" }),
    });
    expect(parentCleared.events).toMatchObject([
      { event: "session.changed", data: { posture: null } },
    ]);
    expect(
      await tree.exchange({
        path: childPath,
        message: sampleRequest({ method: "session.status", requestId: 4 }),
      }),
    ).toMatchObject({ response: { ok: true }, events: [] });
    expect(await approverFrame({ approver })).toMatchObject({
      event: "session.updated",
      data: { session: { sessionId: parent.sessionId, posture: null } },
    });

    // The child's own change is the next the approver hears.
    const childCleared = await tree.exchange({
      path: childPath,
      message: postureSet({ requestId: 5, posture: "off" }),
    });
    expect(childCleared.events).toMatchObject([
      { event: "session.changed", data: { posture: null } },
    ]);
    expect(await approverFrame({ approver })).toMatchObject({
      event: "session.updated",
      data: { session: { sessionId: child.sessionId, posture: null } },
    });
  });
});
