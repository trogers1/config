import { type Socket } from "node:net";
import { peerIdentity, type PeerIdentity } from "../modules/peerIdentity";
import {
  FrameDecoder,
  ProtocolError,
  connectionErrorCodes,
  connectionErrorFrame,
  encodeFrame,
  parseHello,
  parseMessage,
  protocolVersion,
  type EventMessage,
  type ProtocolErrorCode,
  type ProtocolSocket,
  type Welcome,
  type WireMessage,
} from "../modules/protocol.lib";
import { type DaemonConfig } from "./config";
import { dispatch } from "./dispatch";
import { type DaemonServices, type HandlerConnection } from "./handler";
import { type AuditEvent } from "./auditRecords";
import { appendOrLog, logLifecycle } from "./log";
import { createReviewSlot } from "./reviewSlot";
import { sessionView } from "./sessions";
import { authorizePeer } from "./peerPolicy";
import { type ConnectionSlots } from "./slots";
import { daemonVersion } from "./version";

/** What every connection on one socket needs from the running daemon. */
export type ConnectionContext = {
  readonly socketName: ProtocolSocket;
  readonly epoch: string;
  readonly mode: DaemonConfig["mode"];
  readonly approvers: DaemonConfig["approvers"];
  readonly handshakeTimeoutMs: number;
  readonly unsentOutputBytes: number;
  /** What handlers use of the daemon; shared by every connection. */
  readonly services: DaemonServices;
  /** Shared by every connection on this socket. */
  readonly slots: ConnectionSlots;
  /** What a connection beyond the slots is refused with. */
  readonly fullCode: Extract<
    ProtocolErrorCode,
    "too_many_approvers" | "too_many_connections"
  >;
};

/**
 * After the daemon ends a connection with an error frame, how long the peer
 * has to read it and close. The socket is not destroyed sooner, because
 * closing with unread input resets the connection and can discard the frame.
 */
const closeGraceMs = 2000;

/** The lifecycle code logged when a slow reader's connection is destroyed. */
const unsentOutputLimitCode = "unsent_output_limit";

/**
 * Serve one accepted connection: identify and authorize the peer before
 * reading anything (D24), then the hello, then the requests. Every protocol
 * violation ends the connection with one error frame and no further reading.
 */
export function serveConnection({
  socket,
  context,
}: {
  readonly socket: Socket;
  readonly context: ConnectionContext;
}): void {
  const decoder = new FrameDecoder();
  let phase: "awaitingHello" | "established" | "closing" = "awaitingHello";
  // A function, so the checks after a call that may close are not narrowed.
  const isClosing = () => phase === "closing";
  /** What handlers see; set exactly when `phase` is established. */
  let established: HandlerConnection | undefined;
  /** Request ids sent and not yet answered (D25). */
  const outstanding = new Set<number>();
  const handshakeTimer = setTimeout(() => {
    closeWith({
      error: new ProtocolError({
        code: "handshake_required",
        message: `No hello arrived within ${context.handshakeTimeoutMs} ms`,
      }),
    });
  }, context.handshakeTimeoutMs);
  let graceTimer: NodeJS.Timeout | undefined;
  /** Stops events to this connection; set while it is a connected approver. */
  let leaveApprovers: (() => void) | undefined;

  const closeWith = ({
    error,
    requestId,
  }: {
    readonly error: unknown;
    readonly requestId?: number;
  }) => {
    if (isClosing()) return;
    phase = "closing";
    clearTimeout(handshakeTimer);
    const protocolError = toProtocolError({ error });
    logLifecycle({
      code: protocolError.code,
      ...(protocolError.code === "internal_error" && {
        detail: String(protocolError.cause),
      }),
    });
    socket.end(
      encodeFrame({
        message: connectionErrorFrame({ error: protocolError, requestId }),
      }),
    );
    // Whatever the peer still sends is discarded unread.
    socket.resume();
    graceTimer = setTimeout(() => socket.destroy(), closeGraceMs);
    graceTimer.unref();
  };

  socket.once("close", () => {
    clearTimeout(handshakeTimer);
    clearTimeout(graceTimer);
    leaveApprovers?.();
    // A session, and a held review, live exactly as long as their connection
    // (D18).
    if (established === undefined) return;
    established.review.drop();
    const ended = context.services.registry.end({ owner: established });
    if (ended === undefined) return;
    // Its pending ASKs are denied before approvers hear it ended (D19).
    context.services.asks.withdrawSession({ sessionId: ended.sessionId });
    context.services.tickets.endSession({ sessionId: ended.sessionId });
    context.services.denials.endSession({ sessionId: ended.sessionId });
    // The session is already gone, so a record that cannot be written is
    // logged, not thrown: a throw here would crash the daemon. Its calls
    // still waiting for a decision are denied (D19), and recorded so.
    const endedRecords: AuditEvent[] = [
      ...ended.calls.undecided().map((callId): AuditEvent => ({
        kind: "call.cancelled",
        sessionId: ended.sessionId,
        callId,
        cause: "sessionEnded",
      })),
      { kind: "session.ended", sessionId: ended.sessionId },
    ];
    for (const event of endedRecords)
      appendOrLog({ audit: context.services.audit, event });
    context.services.approvers.broadcast({
      message: {
        type: "event",
        event: "session.ended",
        data: { sessionId: ended.sessionId },
      },
    });
    ended.engine.dispose();
  });

  /**
   * Write a message, and drop a connection whose unsent output passes the
   * limit: a peer that does not read must not grow the daemon's memory. No
   * error frame is attempted, since it could not be delivered either.
   */
  const send = ({ message }: { readonly message: WireMessage }) => {
    socket.write(encodeFrame({ message }));
    if (socket.writableLength <= context.unsentOutputBytes) return;
    phase = "closing";
    logLifecycle({ code: unsentOutputLimitCode });
    socket.destroy();
  };

  const acceptedPeer = acceptPeer({ socket, context });
  if (acceptedPeer instanceof ProtocolError) {
    closeWith({ error: acceptedPeer });
    return;
  }
  const releaseSlot = context.slots.acquire();
  if (releaseSlot === undefined) {
    closeWith({
      error: new ProtocolError({
        code: context.fullCode,
        message: `The ${context.socketName} socket has no free connection slot`,
      }),
    });
    return;
  }
  socket.once("close", releaseSlot);

  const establish = ({ unverifiedMessage }: { unverifiedMessage: unknown }) => {
    const hello = parseHello({ socket: context.socketName, unverifiedMessage });
    const atHello = identifyPeer({ socket });
    if (atHello.credentials.auditToken !== acceptedPeer.credentials.auditToken)
      throw new ProtocolError({
        code: "peer_not_authorized",
        message: "The peer's identity changed between connect and hello",
      });
    clearTimeout(handshakeTimer);
    phase = "established";
    established = {
      role: hello.role,
      peer: acceptedPeer,
      services: context.services,
      review: createReviewSlot(),
      sendEvent: ({ message }) => {
        if (!isClosing() && socket.writable) send({ message });
      },
    };
    send({ message: welcomeFor({ context }) });
    // `send` closes a connection whose unsent output passes the limit.
    if (hello.role !== "approver" || isClosing()) return;
    // Snapshot and subscription happen in one step, so no event falls
    // between them. Reading the store may itself find a change, which goes
    // to the approvers before this one: this one has it in its snapshot.
    send({
      message: {
        type: "event",
        event: "approver.snapshot",
        data: {
          asks: context.services.asks.pending(),
          sessions: context.services.registry
            .list()
            .map((session) => sessionView({ session })),
          store: context.services.store.state(),
          sandbox: context.services.sandbox.status(),
        },
      } satisfies EventMessage<"approver.snapshot">,
    });
    if (!isClosing())
      leaveApprovers = context.services.approvers.connect({
        send,
        // An event this approver cannot be sent (one past the frame cap)
        // ends its connection, as a response that cannot be sent does.
        fail: ({ error }) => closeWith({ error }),
      });
  };

  /**
   * Validate a request and answer it without waiting for earlier ones.
   * The response is written when its handler settles; the id is free again
   * once it is.
   */
  const serveRequest = ({
    unverifiedMessage,
    connection,
  }: {
    readonly unverifiedMessage: unknown;
    readonly connection: HandlerConnection;
  }) => {
    const request = parseMessage({
      direction: "toDaemon",
      role: connection.role,
      unverifiedMessage,
    });
    if (outstanding.has(request.requestId))
      throw new DuplicateRequestIdError({ requestId: request.requestId });
    outstanding.add(request.requestId);
    dispatch({ request, connection }).then(
      (response) => {
        outstanding.delete(request.requestId);
        if (isClosing() || !socket.writable) return;
        // Nothing awaits this callback: a send that throws (a response past
        // the frame cap) ends the connection, not the daemon.
        try {
          send({ message: response });
        } catch (error) {
          closeWith({ error, requestId: request.requestId });
        }
      },
      (error: unknown) => {
        outstanding.delete(request.requestId);
        closeWith({ error, requestId: request.requestId });
      },
    );
  };

  socket.on("data", (chunk: Buffer) => {
    if (isClosing()) return;
    try {
      for (const unverifiedMessage of decoder.push({ chunk })) {
        if (established === undefined) establish({ unverifiedMessage });
        else serveRequest({ unverifiedMessage, connection: established });
        if (isClosing()) return;
      }
    } catch (error) {
      closeWith({
        error,
        ...(error instanceof DuplicateRequestIdError && {
          requestId: error.requestId,
        }),
      });
    }
  });

  socket.once("end", () => {
    if (phase === "closing") return;
    try {
      decoder.end();
    } catch (error) {
      logLifecycle({ code: toProtocolError({ error }).code });
    }
  });
}

/** A request reused the id of one still awaiting its response. */
class DuplicateRequestIdError extends ProtocolError {
  readonly requestId: number;

  constructor({ requestId }: { readonly requestId: number }) {
    super({
      code: "duplicate_request_id",
      message: `Request id ${requestId} is still outstanding`,
    });
    this.name = "DuplicateRequestIdError";
    this.requestId = requestId;
  }
}

function welcomeFor({
  context,
}: {
  readonly context: ConnectionContext;
}): Welcome {
  return {
    type: "welcome",
    protocol: protocolVersion,
    epoch: context.epoch,
    daemon: { version: daemonVersion, mode: context.mode },
  };
}

/**
 * Read the peer from the kernel. Any failure to establish who it is means
 * it is refused: there is no fallback.
 */
function identifyPeer({ socket }: { readonly socket: Socket }): PeerIdentity {
  try {
    return peerIdentity({ socket });
  } catch (cause) {
    throw new ProtocolError({
      code: "peer_not_authorized",
      message: "The peer's identity could not be established",
      cause,
    });
  }
}

/** Identify and authorize the peer on accept; a refusal is returned. */
function acceptPeer({
  socket,
  context,
}: {
  readonly socket: Socket;
  readonly context: ConnectionContext;
}): PeerIdentity | ProtocolError {
  try {
    const peer = identifyPeer({ socket });
    authorizePeer({
      socketName: context.socketName,
      peer,
      approvers: context.approvers,
    });
    return peer;
  } catch (error) {
    return toProtocolError({ error });
  }
}

/**
 * A protocol error with a connection error code is reported as it is.
 * Anything else is a bug or a failure the peer must not learn details of:
 * it becomes `internal_error`, with the failure kept as the cause. That
 * includes a protocol error whose code is a method's own, which has no
 * error frame.
 */
export function toProtocolError({ error }: { readonly error: unknown }) {
  if (
    error instanceof ProtocolError &&
    connectionErrorCodes.some((allowed) => allowed === error.code)
  )
    return error;
  return new ProtocolError({
    code: "internal_error",
    message: "The daemon failed unexpectedly",
    cause: error,
  });
}
