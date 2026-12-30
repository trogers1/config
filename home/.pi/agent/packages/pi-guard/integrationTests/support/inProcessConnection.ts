import net from "node:net";
import path from "node:path";
import { openAuditLog } from "../../daemon/auditLog";
import { createApproverHub } from "../../daemon/approverHub";
import { createAskBroker } from "../../daemon/askBroker";
import { defaultLimits } from "../../daemon/limits";
import { openGuardStore } from "../../daemon/guardStore";
import { type HandlerConnection } from "../../daemon/handler";
import { ensurePrivateDirectory } from "../../daemon/runDirectory";
import { createSessionRegistry } from "../../daemon/sessions";
import { createTicketStore } from "../../daemon/tickets";
import { guardLayoutFor } from "../../modules/guardLayout";
import { peerIdentity } from "../../modules/peerIdentity";
import { newEpoch, type EventMessage } from "../../modules/protocol.lib";
import { makeStateRoot } from "./devDaemon";

/** The identity of this test process as a real daemon socket would read it. */
async function acceptedPeer({
  directories,
}: {
  readonly directories: string[];
}) {
  const socketDirectory = makeStateRoot();
  directories.push(socketDirectory);
  const socketPath = path.join(socketDirectory, "s");
  const server = net.createServer();
  const accepted = new Promise<net.Socket>((resolve) =>
    server.once("connection", resolve),
  );
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const client = net.connect({ path: socketPath });
  try {
    return peerIdentity({ socket: await accepted });
  } finally {
    client.destroy();
    server.close();
  }
}

/**
 * An adapter connection for calling a daemon handler in this process, over
 * the daemon's real store, audit log, registry and approver hub on a new
 * state root (also the configured home). Only the socket is not the
 * daemon's: the peer is this process, read through a real accepted socket.
 * Every directory created is pushed onto `directories` for cleanup; the
 * caller closes `audit`.
 */
export async function inProcessAdapterConnection({
  directories,
}: {
  readonly directories: string[];
}) {
  const stateRoot = makeStateRoot();
  directories.push(stateRoot);
  const layout = guardLayoutFor({ stateRoot });
  for (const directory of [
    layout.storeDirectory,
    layout.stateDirectory,
    layout.auditDirectory,
  ])
    ensurePrivateDirectory({ directory });
  const registry = createSessionRegistry();
  const epoch = newEpoch();
  const audit = openAuditLog({
    directory: layout.auditDirectory,
    epoch,
    segmentBytes: defaultLimits.auditSegmentBytes,
    segmentCount: defaultLimits.auditSegments,
  });
  const approvers = createApproverHub();
  /** The events the daemon sent this connection, oldest first. */
  const events: EventMessage[] = [];
  const connection: HandlerConnection = {
    role: "adapter",
    peer: await acceptedPeer({ directories }),
    services: {
      store: openGuardStore({ stateRoot, limits: defaultLimits }),
      audit,
      registry,
      approvers,
      asks: createAskBroker({
        approvers,
        audit,
        registry,
        limits: defaultLimits,
      }),
      home: stateRoot,
      stateRoot,
      epoch,
      tickets: createTicketStore({
        epoch,
        ttlMs: defaultLimits.execTicketTtlMs,
        now: () => performance.now(),
      }),
    },
    sendEvent: ({ message }) => {
      events.push(message);
    },
  };
  return { connection, registry, audit, layout, stateRoot, events };
}
