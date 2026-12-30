import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog, type AuditLog } from "../daemon/auditLog";
import {
  AskAlreadyResolvedError,
  StaleViewError,
  TooManyPendingError,
  UnknownAskError,
  createAskBroker,
  type AskOutcome,
} from "../daemon/askBroker";
import { serveConnection, type ConnectionContext } from "../daemon/connection";
import { type DaemonServices } from "../daemon/handler";
import {
  defaultLimits,
  lineageAskViewBudget,
  pendingAskViewBudget,
  sessionAskViewBudget,
  type Limits,
} from "../daemon/limits";
import { registerSession } from "../daemon/registerSession";
import { ConnectionSlots } from "../daemon/slots";
import {
  newEpoch,
  parseMessage,
  type EventMessage,
  type MethodParams,
} from "../modules/protocol.lib";
import { handshake, type DaemonClient } from "./support/daemonClient";
import { makeStateRoot } from "./support/devDaemon";
import { eventually } from "./support/eventually";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { eventMessage, requestMessage } from "./support/protocolSamples";
import { recordingApprover } from "./support/recordingApprover";
import {
  spawnVias,
  startSessionProcessTree,
  type ProcessPath,
  type SessionProcessTree,
} from "./support/sessionProcess";
import { thrownBy } from "./support/thrownBy";

// The ASK broker over the daemon's real registry, approver hub and audit log,
// in this process: no wire method opens a call ASK until call.request is
// built (session.openUi's are tested in daemonOpenUi.process.test.ts), so
// the broker is driven directly. The session it opens ASKs for is registered through the real
// session.register handler.

const callSubject = eventMessage({ event: "ask.added" }).data.ask.subject;
const { attestation } = requestMessage({
  method: "ask.decide",
  requestId: 0,
}).params;
const allowOnce = { kind: "allowOnce" } as const;

/** The sample call subject, with a rendered message `length` characters long. */
function callSubjectOfLength({ length }: { readonly length: number }) {
  if (callSubject.kind !== "call")
    throw new Error("The ask.added sample's subject is not a call");
  return { ...callSubject, message: "x".repeat(length) };
}

/** A save that adds a Bash rule running outside the kernel sandbox. */
const unsandboxedSave = {
  kind: "save",
  ruleEdits: [
    {
      kind: "bash",
      rule: {
        pattern: "make deploy",
        cwd: "/Users/example/project",
        sandbox: "off",
        decision: "allow",
      },
    },
  ],
} as const satisfies MethodParams<"ask.decide">["choice"];

const directories: string[] = [];
const audits: AuditLog[] = [];
const clients: DaemonClient[] = [];
const sockets: net.Socket[] = [];
const servers: net.Server[] = [];
const trees: SessionProcessTree[] = [];

afterEach(async () => {
  for (const tree of trees.splice(0)) tree.dispose();
  for (const client of clients.splice(0)) client.destroy();
  // Sessions end (and are recorded) as their sockets close: before the
  // audit log closes.
  const socketsClosed = sockets
    .splice(0)
    .map((socket) =>
      socket.closed
        ? Promise.resolve()
        : new Promise<void>((resolve) => socket.once("close", () => resolve())),
    );
  for (const server of servers.splice(0)) server.close();
  await Promise.all(socketsClosed);
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

/** A live session, a broker for it, and what approvers and owners were told. */
async function brokerWithSession({
  limits,
}: {
  readonly limits?: Partial<Limits>;
} = {}) {
  const { connection, registry, audit, layout, stateRoot } =
    await inProcessAdapterConnection({ directories });
  audits.push(audit);
  const sample = requestMessage({ method: "session.register", requestId: 0 });
  const registered = registerSession({
    request: { ...sample, params: { ...sample.params, startupCwd: stateRoot } },
    connection,
  });
  if (!registered.ok) throw new Error(JSON.stringify(registered));
  const { approvers } = connection.services;
  const events: EventMessage[] = [];
  approvers.connect(recordingApprover({ events }));
  const broker =
    limits === undefined
      ? connection.services.asks
      : createAskBroker({
          approvers,
          audit,
          registry,
          limits: { ...defaultLimits, ...limits },
        });
  const open = () => {
    const received: AskOutcome[] = [];
    const view = broker.open({
      sessionId: registered.result.sessionId,
      subject: callSubject,
      onResolved: ({ outcome }) => received.push(outcome),
    });
    return { view, received };
  };
  const auditRecords = () =>
    readAuditLog({ directory: layout.auditDirectory }).records;
  return {
    broker,
    open,
    events,
    auditRecords,
    sessionId: registered.result.sessionId,
  };
}

/**
 * The daemon's request and admin sockets served in this process by the real
 * connection code, over `services`. Only the bootstrap is not `startDaemon`'s,
 * because its services are not reachable from outside to open an ASK.
 */
async function serveInProcess({
  services,
}: {
  readonly services: DaemonServices;
}) {
  const socketDirectory = makeStateRoot();
  directories.push(socketDirectory);
  const serve = async ({
    socketName,
    fullCode,
  }: Pick<ConnectionContext, "socketName" | "fullCode">) => {
    const socketPath = path.join(socketDirectory, `${socketName}.sock`);
    const server = net.createServer({ allowHalfOpen: false });
    server.on("connection", (socket) => {
      sockets.push(socket);
      serveConnection({
        socket,
        context: {
          socketName,
          epoch: newEpoch(),
          mode: "dev",
          approvers: [{ executablePath: fs.realpathSync(process.execPath) }],
          handshakeTimeoutMs: defaultLimits.handshakeTimeoutMs,
          unsentOutputBytes: defaultLimits.unsentOutputBytes,
          services,
          slots: new ConnectionSlots({ limit: 4 }),
          fullCode,
        },
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return socketPath;
  };
  return {
    requestSocket: await serve({
      socketName: "request",
      fullCode: "too_many_connections",
    }),
    adminSocket: await serve({
      socketName: "admin",
      fullCode: "too_many_approvers",
    }),
  };
}

/** Register a session over the request socket; resolve with its id. */
async function registerOverSocket({
  requestSocket,
  startupCwd,
}: {
  readonly requestSocket: string;
  readonly startupCwd: string;
}) {
  const { client } = await handshake({
    socketPath: requestSocket,
    role: "adapter",
  });
  clients.push(client);
  const sample = requestMessage({ method: "session.register", requestId: 0 });
  client.send({
    message: { ...sample, params: { ...sample.params, startupCwd } },
  });
  const response = parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await client.nextFrame(),
    outstandingRequests: new Map([[0, sample.method]]),
  });
  if (response.type !== "response" || !response.ok)
    throw new Error(`Not registered: ${JSON.stringify(response)}`);
  if (!("sessionId" in response.result))
    throw new Error(`Not a registration: ${JSON.stringify(response)}`);
  return { client, sessionId: response.result.sessionId };
}

/**
 * A session with one pending ASK, served in this process, and a connected
 * approver whose snapshot was read.
 */
async function pendingAskWithApprover() {
  const { connection, audit, stateRoot } = await inProcessAdapterConnection({
    directories,
  });
  audits.push(audit);
  const { services } = connection;
  const { requestSocket, adminSocket } = await serveInProcess({ services });
  const { sessionId } = await registerOverSocket({
    requestSocket,
    startupCwd: stateRoot,
  });
  const received: AskOutcome[] = [];
  const view = services.asks.open({
    sessionId,
    subject: callSubject,
    onResolved: ({ outcome }) => received.push(outcome),
  });
  const connectApprover = async () => {
    const { client } = await handshake({
      socketPath: adminSocket,
      role: "approver",
    });
    clients.push(client);
    expect(await client.nextFrame()).toMatchObject({
      event: "approver.snapshot",
    });
    return client;
  };
  return { services, view, received, connectApprover };
}

/**
 * Two live sessions, each registered by its own real process over the
 * request socket served in this process, and the broker they share.
 */
async function twoSessions() {
  const { connection, audit, stateRoot } = await inProcessAdapterConnection({
    directories,
  });
  audits.push(audit);
  const { asks, registry } = connection.services;
  const { requestSocket } = await serveInProcess({
    services: connection.services,
  });
  const registerProcess = async () => {
    const tree = startSessionProcessTree({ socketPath: requestSocket });
    trees.push(tree);
    expect(
      await tree.register({ path: [], startupCwd: stateRoot }),
    ).toMatchObject({ ok: true });
  };
  await registerProcess();
  await registerProcess();
  const [first, second] = registry.list();
  if (first === undefined || second === undefined)
    throw new Error("Two sessions were not registered");
  return { asks, first: first.sessionId, second: second.sessionId };
}

/** The bytes of pending ASK views one session may hold under the defaults. */
const sessionShare = sessionAskViewBudget({ limits: defaultLimits });

/**
 * A root session, its child and the child's child, each a real process
 * registered over the request socket served in this process, an unrelated
 * root in another tree, and a broker over their registry with `limits`.
 */
async function lineageSessions({
  limits,
}: {
  readonly limits: Partial<Limits>;
}) {
  const { connection, audit, stateRoot } = await inProcessAdapterConnection({
    directories,
  });
  audits.push(audit);
  const { services } = connection;
  const { requestSocket } = await serveInProcess({ services });
  const startTree = () => {
    const tree = startSessionProcessTree({ socketPath: requestSocket });
    trees.push(tree);
    return tree;
  };
  const registerAt = async ({
    tree,
    at,
  }: {
    readonly tree: SessionProcessTree;
    readonly at: ProcessPath;
  }) => {
    const before = new Set(services.registry.list().map((s) => s.sessionId));
    expect(
      await tree.register({ path: at, startupCwd: stateRoot }),
    ).toMatchObject({ ok: true });
    const added = services.registry
      .list()
      .filter((session) => !before.has(session.sessionId));
    if (added.length !== 1 || added[0] === undefined)
      throw new Error(`Expected one new session, got ${added.length}`);
    return added[0];
  };
  const tree = startTree();
  const root = await registerAt({ tree, at: [] });
  const childAt = [await tree.spawnChild({ path: [], via: spawnVias.direct })];
  const child = await registerAt({ tree, at: childAt });
  const grandchildAt = [
    ...childAt,
    await tree.spawnChild({ path: childAt, via: spawnVias.direct }),
  ];
  const grandchild = await registerAt({ tree, at: grandchildAt });
  if (
    child.parentSessionId !== root.sessionId ||
    grandchild.parentSessionId !== child.sessionId
  )
    throw new Error("The sessions did not register as one lineage");
  const unrelated = await registerAt({ tree: startTree(), at: [] });
  const broker = createAskBroker({
    approvers: services.approvers,
    audit,
    registry: services.registry,
    limits: { ...defaultLimits, ...limits },
  });
  const open = ({
    session,
    subject = callSubject,
  }: {
    readonly session: { readonly sessionId: string };
    readonly subject?: typeof callSubject;
  }) =>
    broker.open({
      sessionId: session.sessionId,
      subject,
      onResolved: () => {},
    });
  /** End the child's session; its process, and its child's, keep running. */
  const endChild = async () => {
    tree.disconnect({ path: childAt });
    await eventually({
      description: "the child's session to end",
      probe: () =>
        Promise.resolve(
          services.registry
            .list()
            .every((session) => session.sessionId !== child.sessionId) ||
            undefined,
        ),
    });
  };
  return { broker, open, root, child, grandchild, unrelated, endChild };
}

/** The `TooManyPendingError` `run` throws, which must name `limit`. */
function expectRefusedAt({
  run,
  limit,
}: {
  readonly run: () => unknown;
  readonly limit: TooManyPendingError["limit"];
}) {
  const error = thrownBy({ run });
  expect(error).toBeInstanceOf(TooManyPendingError);
  expect(error).toHaveProperty("limit", limit);
}

/**
 * Send `ask.decide` from an approver; resolve with its response, skipping
 * the events sent to it meanwhile.
 */
async function decideOverWire({
  approver,
  requestId,
  params,
}: {
  readonly approver: DaemonClient;
  readonly requestId: number;
  readonly params: MethodParams<"ask.decide">;
}) {
  approver.send({
    message: { type: "request", requestId, method: "ask.decide", params },
  });
  for (;;) {
    const message = parseMessage({
      direction: "fromDaemon",
      role: "approver",
      unverifiedMessage: await approver.nextFrame(),
      outstandingRequests: new Map([[requestId, "ask.decide" as const]]),
    });
    if (message.type === "response") return message;
  }
}

describe("the ASK broker's connection wiring", () => {
  it("denies a session's pending ASKs when its adapter disconnects, before approvers hear it ended", async () => {
    const { connection, audit, stateRoot } = await inProcessAdapterConnection({
      directories,
    });
    audits.push(audit);
    const { services } = connection;
    const { requestSocket } = await serveInProcess({ services });
    const { client, sessionId } = await registerOverSocket({
      requestSocket,
      startupCwd: stateRoot,
    });
    const events: EventMessage[] = [];
    services.approvers.connect(recordingApprover({ events }));
    const received: AskOutcome[] = [];
    const view = services.asks.open({
      sessionId,
      subject: callSubject,
      onResolved: ({ outcome }) => received.push(outcome),
    });

    client.destroy();

    await eventually({
      description: "the session's end",
      probe: () =>
        Promise.resolve(
          events.some((event) => event.event === "session.ended") || undefined,
        ),
    });
    expect(received).toStrictEqual([{ kind: "withdrawn" }]);
    expect(events.slice(1)).toStrictEqual([
      {
        type: "event",
        event: "ask.resolved",
        data: { askId: view.askId, decision: "deny" },
      },
      { type: "event", event: "session.ended", data: { sessionId } },
    ]);
    expect(services.asks.pending()).toStrictEqual([]);
  });

  it("lists the pending ASKs in a new approver's snapshot", async () => {
    const { connection, audit, stateRoot } = await inProcessAdapterConnection({
      directories,
    });
    audits.push(audit);
    const { services } = connection;
    const { requestSocket, adminSocket } = await serveInProcess({ services });
    const { sessionId } = await registerOverSocket({
      requestSocket,
      startupCwd: stateRoot,
    });
    const view = services.asks.open({
      sessionId,
      subject: callSubject,
      onResolved: () => {},
    });

    const { client: approver } = await handshake({
      socketPath: adminSocket,
      role: "approver",
    });
    clients.push(approver);

    expect(await approver.nextFrame()).toMatchObject({
      event: "approver.snapshot",
      data: { asks: [view] },
    });
  });
});

describe("the ASK broker", () => {
  it("tells approvers about a new ASK, at view revision 0", async () => {
    const { open, events, sessionId } = await brokerWithSession();

    const { view } = open();

    expect(view).toMatchObject({ sessionId, viewRevision: 0 });
    expect(events).toStrictEqual([
      { type: "event", event: "ask.added", data: { ask: view } },
    ]);
  });

  it("refuses an ASK past the session's limit", async () => {
    const { open, broker } = await brokerWithSession({
      limits: { pendingAsksPerSession: 2, pendingAsksTotal: 10 },
    });
    open();
    open();

    expect(() => open()).toThrow(TooManyPendingError);
    expect(broker.pending()).toHaveLength(2);
  });

  it("refuses an ASK past the daemon's total limit", async () => {
    const { open, broker } = await brokerWithSession({
      limits: { pendingAsksPerSession: 10, pendingAsksTotal: 2 },
    });
    open();
    open();

    expect(() => open()).toThrow(TooManyPendingError);
    expect(broker.pending()).toHaveLength(2);
  });

  it("frees a slot when an ASK resolves", async () => {
    const { open, broker } = await brokerWithSession({
      limits: { pendingAsksPerSession: 1, pendingAsksTotal: 1 },
    });
    const { view } = open();
    broker.decide({
      askId: view.askId,
      viewRevision: 0,
      choice: allowOnce,
      attestation,
    });

    expect(() => open()).not.toThrow();
  });

  it("refuses an ASK whose view alone would not fit an approver's frame", async () => {
    const { broker, events, sessionId } = await brokerWithSession();
    const open = () =>
      broker.open({
        sessionId,
        subject: callSubjectOfLength({
          length: pendingAskViewBudget({ limits: defaultLimits }),
        }),
        onResolved: () => {},
      });

    expect(open).toThrow(TooManyPendingError);
    expect(broker.pending()).toStrictEqual([]);
    expect(events).toStrictEqual([]);
  });

  it("refuses an ASK once the pending views would not fit an approver's snapshot, and frees their bytes as one resolves", async () => {
    // One session whose share, and its lineage's, is the whole budget: only
    // the daemon-wide byte check can refuse.
    const { broker, sessionId } = await brokerWithSession({
      limits: {
        pendingAsksPerSession: defaultLimits.pendingAsksTotal,
        pendingAsksPerLineage: defaultLimits.pendingAsksTotal,
      },
    });
    const thirdOfBudget = Math.floor(
      pendingAskViewBudget({ limits: defaultLimits }) / 3,
    );
    const open = () =>
      broker.open({
        sessionId,
        subject: callSubjectOfLength({ length: thirdOfBudget }),
        onResolved: () => {},
      });
    const first = open();
    open();

    expect(open).toThrow(TooManyPendingError);
    expect(broker.pending()).toHaveLength(2);
    broker.withdraw({ askId: first.askId });
    expect(open).not.toThrow();
  });

  it("refuses a session's ASK past its byte share, while another session's ordinary ASK still opens", async () => {
    const { asks, first, second } = await twoSessions();
    const open = ({
      sessionId,
      subject,
    }: {
      readonly sessionId: string;
      readonly subject: typeof callSubject;
    }) => asks.open({ sessionId, subject, onResolved: () => {} });
    const halfShare = callSubjectOfLength({
      length: Math.floor(sessionShare / 2),
    });
    open({ sessionId: first, subject: halfShare });

    expect(() => open({ sessionId: first, subject: halfShare })).toThrow(
      TooManyPendingError,
    );
    expect(() =>
      open({ sessionId: second, subject: callSubject }),
    ).not.toThrow();
    expect(asks.pending()).toHaveLength(2);
  });

  it("frees a session's byte share when its ASK is decided, and when one is withdrawn", async () => {
    const { broker, sessionId } = await brokerWithSession();
    const open = () =>
      broker.open({
        sessionId,
        subject: callSubjectOfLength({ length: Math.floor(sessionShare / 2) }),
        onResolved: () => {},
      });
    const decided = open();
    expect(open).toThrow(TooManyPendingError);

    broker.decide({
      askId: decided.askId,
      viewRevision: 0,
      choice: allowOnce,
      attestation,
    });
    const withdrawn = open();
    expect(open).toThrow(TooManyPendingError);
    broker.withdraw({ askId: withdrawn.askId });
    expect(open).not.toThrow();
  });

  it("refuses an ASK past its lineage's count across its sessions, while an unrelated root's still opens, and frees room as one is decided", async () => {
    const { broker, open, root, child, grandchild, unrelated } =
      await lineageSessions({
        limits: {
          pendingAsksPerSession: 2,
          pendingAsksPerLineage: 3,
          pendingAsksTotal: 10,
        },
      });
    const decided = open({ session: root });
    open({ session: root });
    open({ session: child });

    expectRefusedAt({
      run: () => open({ session: grandchild }),
      limit: "pendingAsksPerLineage",
    });
    expect(() => open({ session: unrelated })).not.toThrow();
    expect(broker.pending()).toHaveLength(4);

    broker.decide({
      askId: decided.askId,
      viewRevision: 0,
      choice: allowOnce,
      attestation,
    });
    expect(() => open({ session: grandchild })).not.toThrow();
  });

  it("refuses an ASK past its lineage's byte share across its sessions, while an unrelated root's still opens, and frees room as one is withdrawn", async () => {
    const limits = {
      ...defaultLimits,
      pendingAsksPerSession: 8,
      pendingAsksPerLineage: 16,
    };
    const { broker, open, root, child, grandchild, unrelated } =
      await lineageSessions({ limits });
    // Each within a session's share; three past the lineage's.
    const thirdOfLineageShare = callSubjectOfLength({
      length: Math.floor(lineageAskViewBudget({ limits }) / 3),
    });
    const openThird = ({
      session,
    }: {
      readonly session: { readonly sessionId: string };
    }) => open({ session, subject: thirdOfLineageShare });
    const withdrawn = openThird({ session: root });
    openThird({ session: child });

    expectRefusedAt({
      run: () => openThird({ session: grandchild }),
      limit: "lineageAskViewBytes",
    });
    expect(() => openThird({ session: unrelated })).not.toThrow();
    expect(broker.pending()).toHaveLength(3);

    broker.withdraw({ askId: withdrawn.askId });
    expect(() => openThird({ session: grandchild })).not.toThrow();
  });

  it("counts a session towards its lineage after the session between it and the root ended", async () => {
    const { open, root, grandchild, unrelated, endChild } =
      await lineageSessions({
        limits: {
          pendingAsksPerSession: 2,
          pendingAsksPerLineage: 2,
          pendingAsksTotal: 10,
        },
      });
    await endChild();
    open({ session: root });
    open({ session: grandchild });

    expectRefusedAt({
      run: () => open({ session: root }),
      limit: "pendingAsksPerLineage",
    });
    expect(() => open({ session: unrelated })).not.toThrow();
  });

  it("lets the first decision win and refuses the second as already resolved", async () => {
    const { open, broker, events } = await brokerWithSession();
    const { view, received } = open();
    const decision = { askId: view.askId, viewRevision: 0, attestation };

    broker.decide({ ...decision, choice: allowOnce });
    expect(() =>
      broker.decide({ ...decision, choice: { kind: "deny" } }),
    ).toThrow(AskAlreadyResolvedError);

    expect(received).toStrictEqual([
      { kind: "decided", choice: allowOnce, attestation },
    ]);
    expect(events.at(-1)).toStrictEqual({
      type: "event",
      event: "ask.resolved",
      data: { askId: view.askId, decision: "allow" },
    });
    expect(broker.pending()).toStrictEqual([]);
  });

  it("refuses a decision made against another view revision and keeps the ASK pending", async () => {
    const { open, broker } = await brokerWithSession();
    const { view, received } = open();

    expect(() =>
      broker.decide({
        askId: view.askId,
        viewRevision: 1,
        choice: allowOnce,
        attestation,
      }),
    ).toThrow(StaleViewError);
    expect(received).toStrictEqual([]);
    expect(broker.pending()).toStrictEqual([view]);
  });

  it("refuses a decision on an ASK it never had", async () => {
    const { broker } = await brokerWithSession();

    expect(() =>
      broker.decide({
        askId: "no-such-ask",
        viewRevision: 0,
        choice: allowOnce,
        attestation,
      }),
    ).toThrow(UnknownAskError);
  });

  it("records the decision and its attestation in the audit log", async () => {
    const { open, broker, auditRecords, sessionId } = await brokerWithSession();
    const { view } = open();

    broker.decide({
      askId: view.askId,
      viewRevision: 0,
      choice: allowOnce,
      attestation,
    });

    expect(auditRecords().at(-1)).toMatchObject({
      kind: "ask.resolved",
      askId: view.askId,
      sessionId,
      callId: callSubject.kind === "call" ? callSubject.callId : null,
      resolution: "allowOnce",
      attestation: attestation.kind,
    });
  });

  it("withdraws every ASK of an ended session even when one owner fails on its outcome", async () => {
    const { open, broker, sessionId } = await brokerWithSession();
    broker.open({
      sessionId,
      subject: callSubject,
      onResolved: () => {
        throw new Error("The owner failed");
      },
    });
    const { received } = open();

    broker.withdrawSession({ sessionId });

    expect(received).toStrictEqual([{ kind: "withdrawn" }]);
    expect(broker.pending()).toStrictEqual([]);
  });

  it("withdraws a cancelled call's ASK as a deny, and refuses a later decision", async () => {
    const { open, broker, events, auditRecords } = await brokerWithSession();
    const { view, received } = open();

    broker.withdraw({ askId: view.askId });

    expect(received).toStrictEqual([{ kind: "withdrawn" }]);
    expect(events.at(-1)).toMatchObject({
      event: "ask.resolved",
      data: { askId: view.askId, decision: "deny" },
    });
    expect(auditRecords().at(-1)).toMatchObject({
      kind: "ask.resolved",
      resolution: "withdrawn",
      attestation: null,
    });
    expect(() =>
      broker.decide({
        askId: view.askId,
        viewRevision: 0,
        choice: allowOnce,
        attestation,
      }),
    ).toThrow(AskAlreadyResolvedError);
  });
});

describe("ask.decide over the admin socket", () => {
  it("lets the first approver's decision win and answers the second already_resolved", async () => {
    const { view, received, connectApprover, services } =
      await pendingAskWithApprover();
    const first = await connectApprover();
    const second = await connectApprover();
    const params = { askId: view.askId, viewRevision: 0, attestation };

    const won = await decideOverWire({
      approver: first,
      requestId: 0,
      params: { ...params, choice: allowOnce },
    });
    const lost = await decideOverWire({
      approver: second,
      requestId: 0,
      params: { ...params, choice: { kind: "deny" } },
    });

    expect(won).toMatchObject({ ok: true, result: {} });
    expect(lost).toMatchObject({
      ok: false,
      error: { code: "already_resolved" },
    });
    expect(received).toStrictEqual([
      { kind: "decided", choice: allowOnce, attestation },
    ]);
    expect(services.asks.pending()).toStrictEqual([]);
  });

  it("answers a decision against another view revision stale_view and keeps the ASK pending", async () => {
    const { view, received, connectApprover, services } =
      await pendingAskWithApprover();
    const approver = await connectApprover();

    const response = await decideOverWire({
      approver,
      requestId: 0,
      params: {
        askId: view.askId,
        viewRevision: 1,
        choice: allowOnce,
        attestation,
      },
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: "stale_view" },
    });
    expect(received).toStrictEqual([]);
    expect(services.asks.pending()).toStrictEqual([view]);
  });

  it.each([
    {
      label: "an unknown ASK",
      askId: "no-such-ask",
      viewRevision: 0,
      code: "unknown_ask",
    },
    {
      label: "another view revision",
      askId: undefined,
      viewRevision: 1,
      code: "stale_view",
    },
  ] as const)(
    "checks a save against $label before anything else",
    async ({ askId, viewRevision, code }) => {
      const { view, connectApprover } = await pendingAskWithApprover();
      const approver = await connectApprover();

      const response = await decideOverWire({
        approver,
        requestId: 0,
        params: {
          askId: askId ?? view.askId,
          viewRevision,
          choice: unsandboxedSave,
          attestation,
        },
      });

      expect(response).toMatchObject({ ok: false, error: { code } });
    },
  );

  it("answers a save after another decision already_resolved", async () => {
    const { view, received, connectApprover } = await pendingAskWithApprover();
    const approver = await connectApprover();
    const params = { askId: view.askId, viewRevision: 0, attestation };
    expect(
      await decideOverWire({
        approver,
        requestId: 0,
        params: { ...params, choice: allowOnce },
      }),
    ).toMatchObject({ ok: true });

    const late = await decideOverWire({
      approver,
      requestId: 1,
      params: { ...params, choice: unsandboxedSave },
    });

    expect(late).toMatchObject({
      ok: false,
      error: { code: "already_resolved" },
    });
    expect(received).toStrictEqual([
      { kind: "decided", choice: allowOnce, attestation },
    ]);
  });
});
