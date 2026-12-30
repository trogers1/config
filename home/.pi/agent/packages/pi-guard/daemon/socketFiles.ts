import fs from "node:fs";
import net from "node:net";
import { permissionBits } from "./durableFiles";

// D25, D26: the socket files. A path is removed only when it is a socket that
// refuses connections; anything else at the path is never deleted.

/** `sizeof(sockaddr_un.sun_path)` on macOS, including the terminating NUL. */
const socketPathBufferBytes = 104;
const privateSocketMode = 0o600;

/** The path cannot fit in `sun_path`, so `bind` would fail with EINVAL. */
export class SocketPathTooLongError extends Error {
  readonly socketPath: string;

  constructor({ socketPath }: { readonly socketPath: string }) {
    super(
      `The socket path is ${Buffer.byteLength(socketPath)} bytes, which does not fit in ${socketPathBufferBytes} (including the NUL): ${socketPath}`,
    );
    this.name = "SocketPathTooLongError";
    this.socketPath = socketPath;
  }
}

/** Something that is not a socket is at the socket's path. */
export class SocketPathOccupiedError extends Error {
  readonly socketPath: string;

  constructor({ socketPath }: { readonly socketPath: string }) {
    super(`${socketPath} exists and is not a socket; refusing to remove it`);
    this.name = "SocketPathOccupiedError";
    this.socketPath = socketPath;
  }
}

/** A live process already listens on the socket. */
export class SocketInUseError extends Error {
  readonly socketPath: string;

  constructor({ socketPath }: { readonly socketPath: string }) {
    super(`${socketPath} is already served by a running process`);
    this.name = "SocketInUseError";
    this.socketPath = socketPath;
  }
}

/** The bound socket is not a socket file with mode 0600. */
class SocketNotPrivateError extends Error {
  readonly socketPath: string;

  constructor({
    socketPath,
    problem,
  }: {
    readonly socketPath: string;
    readonly problem: string;
  }) {
    super(`${socketPath} is not a private socket: ${problem}`);
    this.name = "SocketNotPrivateError";
    this.socketPath = socketPath;
  }
}

export function assertSocketPathFits({
  socketPath,
}: {
  readonly socketPath: string;
}): void {
  if (Buffer.byteLength(socketPath) >= socketPathBufferBytes)
    throw new SocketPathTooLongError({ socketPath });
}

/** Whether a connect to the socket is accepted or refused; any other error throws. */
function connectOutcome({
  socketPath,
}: {
  readonly socketPath: string;
}): Promise<"accepted" | "refused"> {
  return new Promise((resolve, reject) => {
    const client = net.connect({ path: socketPath });
    client.once("connect", () => {
      client.destroy();
      resolve("accepted");
    });
    client.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve("refused");
      else reject(error);
    });
  });
}

/**
 * Remove a leftover socket file, only if it is a socket and a connect to it
 * is refused (its daemon is gone). A socket that accepts means a live
 * daemon: throw rather than take its path.
 */
export async function removeStaleSocket({
  socketPath,
}: {
  readonly socketPath: string;
}): Promise<void> {
  const stat = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (!stat.isSocket()) throw new SocketPathOccupiedError({ socketPath });
  if ((await connectOutcome({ socketPath })) === "accepted")
    throw new SocketInUseError({ socketPath });
  fs.unlinkSync(socketPath);
}

/** Listen on the path, then make the socket file private and check it is. */
export async function listenPrivately({
  server,
  socketPath,
}: {
  readonly server: net.Server;
  readonly socketPath: string;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ path: socketPath }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  // The run directory is private, so nothing can connect before the chmod.
  fs.chmodSync(socketPath, privateSocketMode);
  const stat = fs.lstatSync(socketPath);
  if (!stat.isSocket())
    throw new SocketNotPrivateError({
      socketPath,
      problem: "the path is not a socket",
    });
  const mode = stat.mode & permissionBits;
  if (mode !== privateSocketMode)
    throw new SocketNotPrivateError({
      socketPath,
      problem: `its mode is ${mode.toString(8)}, not ${privateSocketMode.toString(8)}`,
    });
}
