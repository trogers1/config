import net from "node:net";
import {
  FrameDecoder,
  encodeFrame,
  frameHeaderBytes,
  parseHandshakeReply,
  parseMessage,
  type ErrorFrame,
  type MethodName,
  type ProtocolRole,
  type RequestMessage,
  type Welcome,
  type WireMessage,
} from "../../modules/protocol.lib";
import { hello } from "./protocolSamples";

// A raw framed client for tests, built on protocol.lib's own codec. It speaks
// the wire protocol byte by byte, so tests can send exactly what a faulty or
// hostile peer would. It is test support, not the production adapter client.

export type DaemonClient = {
  readonly socket: net.Socket;
  /** Encode a message as a frame and write it. */
  readonly send: (options: { readonly message: WireMessage }) => void;
  /** Write bytes exactly as given. */
  readonly sendRaw: (options: { readonly bytes: Uint8Array }) => void;
  /** The next frame's JSON value; rejects if the connection closes first. */
  readonly nextFrame: () => Promise<unknown>;
  /**
   * The next response or error frame, taken out of order: the events before
   * it stay queued for `nextFrame` and `takeEvents`.
   */
  readonly nextResponse: () => Promise<unknown>;
  /** Every frame queued now, which no reader has taken, in order. */
  readonly takeQueued: () => unknown[];
  /** Resolves when the connection has closed. */
  readonly closed: Promise<void>;
  readonly destroy: () => void;
};

/** A frame header declaring `length` body bytes, whether or not they follow. */
export function frameHeader({ length }: { readonly length: number }): Buffer {
  const header = Buffer.alloc(frameHeaderBytes);
  header.writeUInt32BE(length);
  return header;
}

/** A frame with an arbitrary body, as a faulty or hostile peer sends it. */
export function rawFrame({ body }: { readonly body: Uint8Array }): Buffer {
  return Buffer.concat([frameHeader({ length: body.length }), body]);
}

/**
 * Frame an already-created socket: a client's own, or one a scripted
 * server accepted. Nothing is sent, and the socket may still be connecting.
 */
export function framedConnection({
  socket,
}: {
  readonly socket: net.Socket;
}): DaemonClient {
  const decoder = new FrameDecoder();
  const frames: unknown[] = [];
  const waiting: {
    accepts: (frame: unknown) => boolean;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }[] = [];
  const anyFrame = () => true;
  const isAnswer = (frame: unknown) =>
    typeof frame === "object" &&
    frame !== null &&
    "type" in frame &&
    (frame.type === "response" || frame.type === "error");
  const next = ({
    accepts,
  }: {
    readonly accepts: (frame: unknown) => boolean;
  }): Promise<unknown> => {
    const index = frames.findIndex(accepts);
    if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0]);
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) =>
      waiting.push({ accepts, resolve, reject }),
    );
  };
  let failure: Error | undefined;

  const fail = ({ error }: { readonly error: Error }) => {
    failure ??= error;
    for (const waiter of waiting.splice(0)) waiter.reject(failure);
  };

  socket.on("data", (chunk: Buffer) => {
    try {
      for (const value of decoder.push({ chunk })) {
        const index = waiting.findIndex((waiter) => waiter.accepts(value));
        const waiter = index < 0 ? undefined : waiting.splice(index, 1)[0];
        if (waiter) waiter.resolve(value);
        else frames.push(value);
      }
    } catch (error) {
      fail({
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  });
  // A reset is an ordinary outcome for these tests; it ends the connection.
  socket.on("error", (error) => fail({ error }));
  const closed = new Promise<void>((resolve) => {
    socket.once("close", () => {
      fail({ error: new Error("The connection closed") });
      resolve();
    });
  });

  return {
    socket,
    send: ({ message }) => {
      socket.write(encodeFrame({ message }));
    },
    sendRaw: ({ bytes }) => {
      socket.write(bytes);
    },
    nextFrame: () => next({ accepts: anyFrame }),
    nextResponse: () => next({ accepts: isAnswer }),
    takeQueued: () => frames.splice(0),
    closed,
    destroy: () => socket.destroy(),
  };
}

/** Connect to a daemon socket without sending anything. */
export async function connectClient({
  socketPath,
}: {
  readonly socketPath: string;
}): Promise<DaemonClient> {
  const socket = net.connect({ path: socketPath });
  const client = framedConnection({ socket });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return client;
}

/** The hello sample, for a role. */
export function helloFor({ role }: { readonly role: ProtocolRole }) {
  return { ...hello, role };
}

/** Connect, say hello as `role`, and return the daemon's first reply. */
export async function handshake({
  socketPath,
  role,
}: {
  readonly socketPath: string;
  readonly role: ProtocolRole;
}): Promise<{
  readonly client: DaemonClient;
  readonly reply: Welcome | ErrorFrame;
}> {
  const client = await connectClient({ socketPath });
  client.send({ message: helloFor({ role }) });
  const reply = parseHandshakeReply({
    unverifiedMessage: await client.nextFrame(),
  });
  return { client, reply };
}

/**
 * The next frame, parsed under the protocol's rules for `role`; a response
 * is read as the answer to `outstanding`.
 */
export async function nextMessage({
  client,
  role,
  outstanding,
}: {
  readonly client: DaemonClient;
  readonly role: ProtocolRole;
  readonly outstanding?: RequestMessage;
}) {
  return parseMessage({
    direction: "fromDaemon",
    role,
    unverifiedMessage: await client.nextFrame(),
    outstandingRequests: new Map<number, MethodName>(
      outstanding === undefined
        ? []
        : [[outstanding.requestId, outstanding.method]],
    ),
  });
}

/** What a newly connected approver's first frame, its snapshot, holds. */
export async function approverSnapshot({
  approver,
}: {
  readonly approver: DaemonClient;
}) {
  const snapshot = await nextMessage({ client: approver, role: "approver" });
  if (snapshot.type !== "event" || snapshot.event !== "approver.snapshot")
    throw new Error(`Not a snapshot: ${JSON.stringify(snapshot)}`);
  return snapshot.data;
}

/**
 * Send one request and read its response, parsed: the next response or
 * error frame. Events sent before it stay queued for `nextFrame`.
 */
export async function request({
  client,
  role,
  message,
}: {
  readonly client: DaemonClient;
  readonly role: ProtocolRole;
  readonly message: RequestMessage;
}) {
  client.send({ message });
  return parseMessage({
    direction: "fromDaemon",
    role,
    unverifiedMessage: await client.nextResponse(),
    outstandingRequests: new Map<number, MethodName>([
      [message.requestId, message.method],
    ]),
  });
}
