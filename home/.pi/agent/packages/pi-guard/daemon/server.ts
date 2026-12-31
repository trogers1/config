import net from "node:net";
import { guardLayoutFor } from "../modules/guardLayout";
import { newEpoch } from "../modules/protocol.lib";
import { type DaemonConfig } from "./config";
import { serveConnection, type ConnectionContext } from "./connection";
import { openAuditLog } from "./auditLog";
import { openGuardStore } from "./guardStore";
import { createApproverHub } from "./approverHub";
import { createAskBroker } from "./askBroker";
import { type DaemonServices } from "./handler";
import { startDenialMonitor } from "./denialMonitor";
import { createSandboxGate } from "./sandboxGate";
import { createSessionRegistry } from "./sessions";
import { storeChangeReporter } from "./storeChangeReporter";
import { createTicketStore } from "./tickets";
import { logLifecycle } from "./log";
import { ensurePrivateDirectory, prepareRunDirectory } from "./runDirectory";
import { ConnectionSlots } from "./slots";
import {
  assertSocketPathFits,
  listenPrivately,
  removeStaleSocket,
} from "./socketFiles";

/** A daemon that is listening on both sockets. */
export type RunningDaemon = {
  /** Random per start: nothing issued under it survives a restart (D21). */
  readonly epoch: string;
  readonly requestSocket: string;
  readonly adminSocket: string;
  /** Stop accepting, drop every connection, and remove both sockets. */
  readonly close: () => Promise<void>;
};

/** The lifecycle code logged when a listening server reports an error. */
const acceptErrorCode = "accept_error";

type BoundServer = {
  readonly server: net.Server;
  readonly connections: Set<net.Socket>;
};

function closeServer({
  bound,
}: {
  readonly bound: BoundServer;
}): Promise<void> {
  // The server reports closed before its sockets' own `close` events run,
  // and those events end sessions (and record it). Wait for them as well, so
  // nothing a connection does on close happens after the server is closed.
  const connectionsClosed = [...bound.connections].map(
    (connection) =>
      new Promise<void>((resolve) => connection.once("close", () => resolve())),
  );
  const serverClosed = new Promise<void>((resolve, reject) => {
    bound.server.close((error) => (error ? reject(error) : resolve()));
    // `close` waits for connections, so drop them; node removes the socket
    // file once the server is closed.
    for (const connection of bound.connections) connection.destroy();
  });
  return Promise.all([serverClosed, ...connectionsClosed]).then(() => {});
}

async function bindServer({
  socketPath,
  context,
}: {
  readonly socketPath: string;
  readonly context: ConnectionContext;
}): Promise<BoundServer> {
  await removeStaleSocket({ socketPath });
  // A client that half-closes has ended its session: nothing it sent after
  // that could be answered anyway.
  const server = net.createServer({ allowHalfOpen: false });
  const connections = new Set<net.Socket>();
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      logLifecycle({ code: "connection_error", detail: error.code });
    });
    serveConnection({ socket, context });
  });
  const bound: BoundServer = { server, connections };
  try {
    await listenPrivately({ server, socketPath });
  } catch (error) {
    // `listen` may have succeeded before a socket check threw: never leave
    // the unverified socket serving. (If `listen` itself failed, there is
    // nothing to close.)
    if (server.listening) await closeServer({ bound });
    throw error;
  }
  // `listenPrivately` stops watching for errors once it is listening; an
  // accept failure (EMFILE, ENFILE) must be logged, not crash the daemon.
  server.on("error", (error: NodeJS.ErrnoException) => {
    logLifecycle({ code: acceptErrorCode, detail: error.code });
  });
  return bound;
}

/**
 * Bind `request.sock` and `admin.sock` under the config's state root. A
 * failure after the first bind closes what was bound before it throws.
 */
export async function startDaemon({
  config,
}: {
  readonly config: DaemonConfig;
}): Promise<RunningDaemon> {
  const layout = guardLayoutFor({ stateRoot: config.stateRoot });
  assertSocketPathFits({ socketPath: layout.requestSocket });
  assertSocketPathFits({ socketPath: layout.adminSocket });
  prepareRunDirectory({
    stateRoot: layout.stateRoot,
    runDirectory: layout.runDirectory,
  });
  // The parent of each comes first. Each is verified, never repaired.
  for (const directory of [
    layout.storeDirectory,
    layout.promptsDirectory,
    layout.stateDirectory,
    layout.auditDirectory,
  ])
    ensurePrivateDirectory({ directory });
  const epoch = newEpoch();
  // Opened once: the store reads nothing until a handler uses it.
  const audit = openAuditLog({
    directory: layout.auditDirectory,
    epoch,
    segmentBytes: config.limits.auditSegmentBytes,
    segmentCount: config.limits.auditSegments,
  });
  const registry = createSessionRegistry();
  const approvers = createApproverHub();
  const services: DaemonServices = {
    store: openGuardStore({
      stateRoot: layout.stateRoot,
      limits: config.limits,
      reporting: { audit, onStateChange: storeChangeReporter({ approvers }) },
    }),
    audit,
    registry,
    approvers,
    asks: createAskBroker({
      approvers,
      audit,
      registry,
      limits: config.limits,
    }),
    home: config.home,
    stateRoot: layout.stateRoot,
    epoch,
    tickets: createTicketStore({
      epoch,
      ttlMs: config.limits.execTicketTtlMs,
      now: () => performance.now(),
    }),
    sandbox: createSandboxGate({
      guardExecPath: config.guardExecPath,
      timeoutMs: config.limits.sandboxCheckTimeoutMs,
      recheckIntervalMs: config.limits.sandboxRecheckIntervalMs,
      audit,
      approvers,
    }),
    denials: startDenialMonitor(),
  };
  const contextFor = ({
    socketName,
    limit,
    fullCode,
  }: Pick<ConnectionContext, "socketName" | "fullCode"> & {
    readonly limit: number;
  }): ConnectionContext => ({
    socketName,
    epoch,
    mode: config.mode,
    approvers: config.approvers,
    handshakeTimeoutMs: config.limits.handshakeTimeoutMs,
    unsentOutputBytes: config.limits.unsentOutputBytes,
    services,
    slots: new ConnectionSlots({ limit }),
    fullCode,
  });
  const bound: BoundServer[] = [];
  try {
    bound.push(
      await bindServer({
        socketPath: layout.requestSocket,
        context: contextFor({
          socketName: "request",
          limit: config.limits.requestConnections,
          fullCode: "too_many_connections",
        }),
      }),
    );
    bound.push(
      await bindServer({
        socketPath: layout.adminSocket,
        context: contextFor({
          socketName: "admin",
          limit: config.limits.approverConnections,
          fullCode: "too_many_approvers",
        }),
      }),
    );
    // Inside the try: a failed record must not leave the sockets bound.
    audit.append({ event: { kind: "daemon.started", mode: config.mode } });
  } catch (error) {
    // A shell call on the first socket may have started a check already.
    services.sandbox.stop();
    services.denials.stop();
    await Promise.all(bound.map((each) => closeServer({ bound: each })));
    // Closing writes a record and can fail too; that must not replace the
    // error that stopped the start.
    try {
      audit.close();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "The daemon failed to start, and the audit log then failed to close",
      );
    }
    throw error;
  }
  // Not awaited: only shell calls wait for it. It never rejects.
  void services.sandbox.check();
  return {
    epoch,
    requestSocket: layout.requestSocket,
    adminSocket: layout.adminSocket,
    close: async () => {
      // The sessions end first, so a call waiting for the check is recorded
      // as cancelled with its session.
      try {
        await Promise.all(bound.map((each) => closeServer({ bound: each })));
      } finally {
        services.sandbox.stop();
        services.denials.stop();
      }
      // After the servers: closing them ends every session, and those
      // records come before this one.
      try {
        audit.append({ event: { kind: "daemon.stopped" } });
      } finally {
        audit.close();
      }
    },
  };
}
