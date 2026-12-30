import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ancestry,
  auditTokenBytes,
  peerIdentity,
  PeerIdentityAddonCodesMismatchError,
  PeerIdentityError,
  peerIdentityErrorCodes,
  verifiedAddon,
  processInfo,
  SocketFdUnavailableError,
  type PeerIdentity,
  type ProcessIdentity,
  type ProcessInfo,
} from "../modules/peerIdentity";
import { peerIdentityAddonPath } from "../modules/nativeArtifacts";
import { PolicySchemaValidationError } from "../modules/policyHelpers";
import { thrownBy } from "./support/thrownBy";

// The real addon (built by `npm run build:rust` in pretest) against the real
// kernel: a Unix socket server in this process, clients in this process and
// in a spawned Node child. Nothing is substituted.

/** A pid the kernel APIs read as the kernel itself, never a user process. */
const invalidPid = 0;
/** Not an integer, so not a pid at all. */
const fractionalPid = 1.5;
/** How far Node's uptime clock may trail the kernel's process start. */
const startTimeToleranceSeconds = 2;
const microsecondsPerSecond = 1_000_000;

/** A Node child that connects to the socket and exits when it closes. */
const connectingChildScript = `
const socket = require("node:net").createConnection(process.argv[1]);
socket.on("close", () => process.exit(0));
socket.resume();
`;
/** A Node child that runs until its stdin closes. */
const waitingChildScript = `process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`;
const shellPath = "/bin/sh";
/**
 * Writes a line, waits for one on stdin, then execs a new shell that does the
 * same: one process, two images.
 */
const execBetweenLinesScript =
  "echo a; read x; exec /bin/sh -c 'echo b; read y'";

type AcceptedPeer = {
  readonly peer: PeerIdentity;
  readonly peerAncestry: readonly ProcessIdentity[];
  /** The peer's process, read by pid while it was still connected. */
  readonly peerProcess: ProcessInfo;
};

let directory: string;
let socketPath: string;
let server: net.Server;

beforeEach(async () => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-peer-")),
  );
  socketPath = path.join(directory, "peer.sock");
  server = net.createServer();
  server.listen(socketPath);
  await once(server, "listening");
});

afterEach(async () => {
  server.close();
  await once(server, "close");
  fs.rmSync(directory, { recursive: true, force: true });
});

/**
 * Resolve with the kernel's view of the next client, read on the server side
 * while the client is still connected, then close that connection.
 */
function acceptNextPeer(): Promise<AcceptedPeer> {
  return new Promise((resolve, reject) => {
    server.once("connection", (socket) => {
      try {
        const peer = peerIdentity({ socket });
        resolve({
          peer,
          peerAncestry: ancestry({ expected: peer.identity }),
          peerProcess: processInfo({ pid: peer.credentials.pid }),
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } finally {
        socket.end();
      }
    });
  });
}

function spawnNode({
  script,
  args,
}: {
  readonly script: string;
  readonly args: readonly string[];
}): ChildProcess {
  return spawn(process.execPath, ["-e", script, ...args], {
    stdio: ["pipe", "ignore", "inherit"],
  });
}

/**
 * Count the lines that arrive on `socket`; the returned function resolves
 * once `count` lines have arrived in total.
 */
function lineCounter({ socket }: { readonly socket: net.Socket }) {
  let received = 0;
  let waiters: Array<{ readonly count: number; readonly resolve: () => void }> =
    [];
  socket.on("data", (chunk: Buffer) => {
    received += chunk.toString("utf8").split("\n").length - 1;
    const ready = waiters.filter(({ count }) => received >= count);
    waiters = waiters.filter(({ count }) => received < count);
    for (const { resolve } of ready) resolve();
  });
  return ({ count }: { readonly count: number }): Promise<void> =>
    received >= count
      ? Promise.resolve()
      : new Promise((resolve) => waiters.push({ count, resolve }));
}

function ownUid(): number {
  if (!process.getuid) throw new Error("process.getuid is unavailable");
  return process.getuid();
}

function ownEffectiveIds(): { readonly euid: number; readonly egid: number } {
  if (!process.geteuid || !process.getegid)
    throw new Error("process.geteuid or process.getegid is unavailable");
  return { euid: process.geteuid(), egid: process.getegid() };
}

function identityOf({ info }: { readonly info: ProcessInfo }): ProcessIdentity {
  return { pid: info.pid, startTime: info.startTime };
}

function childPid({ child }: { readonly child: ChildProcess }): number {
  if (child.pid === undefined) throw new Error("child process did not start");
  return child.pid;
}

describe("peer identity over a Unix socket", () => {
  it("reports this process as the peer of an in-process client", async () => {
    const accepted = acceptNextPeer();
    const client = net.createConnection(socketPath);
    const { peer, peerAncestry } = await accepted;
    client.destroy();
    const self = processInfo({ pid: process.pid });
    const { euid, egid } = ownEffectiveIds();

    expect(peer.credentials).toMatchObject({
      pid: process.pid,
      uid: euid,
      gid: egid,
      auditTokenFields: { pid: process.pid, euid, egid },
    });
    expect(Buffer.from(peer.credentials.auditToken, "hex")).toHaveLength(
      auditTokenBytes,
    );
    expect(peer.identity).toEqual(identityOf({ info: self }));
    expect(peer.executablePath).toBe(self.executablePath);
    expect(peerAncestry[0]).toEqual(peer.identity);
  });

  it("reports a spawned child as the peer, with this process among its ancestors", async () => {
    const accepted = acceptNextPeer();
    const child = spawnNode({
      script: connectingChildScript,
      args: [socketPath],
    });
    const exited = once(child, "exit");
    const { peer, peerAncestry, peerProcess } = await accepted;
    await exited;
    const self = processInfo({ pid: process.pid });
    const { euid, egid } = ownEffectiveIds();

    expect(peer.credentials).toMatchObject({
      pid: childPid({ child }),
      uid: euid,
      gid: egid,
      auditTokenFields: { pid: childPid({ child }), euid, egid },
    });
    expect(Buffer.from(peer.credentials.auditToken, "hex")).toHaveLength(
      auditTokenBytes,
    );
    expect(peer.identity).toEqual(identityOf({ info: peerProcess }));
    expect(peer.executablePath).toBe(fs.realpathSync(process.execPath));
    expect(peerAncestry[0]).toEqual(peer.identity);
    expect(peerAncestry).toContainEqual(identityOf({ info: self }));
  });

  it("sees an exec as the same process with a different audit token", async () => {
    const acceptedSocket = new Promise<net.Socket>((resolve) =>
      server.once("connection", resolve),
    );
    const client = net.createConnection(socketPath);
    await once(client, "connect");
    const accepted = await acceptedSocket;
    // The server only reads, so the socket's last user stays the child.
    const linesArrived = lineCounter({ socket: accepted });
    const child = spawn(shellPath, ["-c", execBetweenLinesScript], {
      stdio: ["pipe", client, "inherit"],
    });
    // Close this process's copy of the client end without shutting it down
    // (end() would shut down the end the child shares).
    client.destroy();
    try {
      await linesArrived({ count: 1 });
      const before = peerIdentity({ socket: accepted });
      const unchanged = peerIdentity({ socket: accepted });
      child.stdin?.write("\n");
      await linesArrived({ count: 2 });
      const after = peerIdentity({ socket: accepted });

      expect(unchanged.credentials.auditToken).toBe(
        before.credentials.auditToken,
      );
      expect(after.identity).toEqual(before.identity);
      expect(after.credentials.auditTokenFields.pidversion).not.toBe(
        before.credentials.auditTokenFields.pidversion,
      );
      expect(after.credentials.auditToken).not.toBe(
        before.credentials.auditToken,
      );
    } finally {
      const exited = once(child, "exit");
      child.stdin?.end();
      await exited;
      accepted.destroy();
    }
  });

  it("refuses a socket without an open descriptor", async () => {
    const accepted = new Promise<net.Socket>((resolve) =>
      server.once("connection", resolve),
    );
    const client = net.createConnection(socketPath);
    const socket = await accepted;
    socket.destroy();
    client.destroy();

    expect(thrownBy({ run: () => peerIdentity({ socket }) })).toBeInstanceOf(
      SocketFdUnavailableError,
    );
  });
});

describe("ancestry", () => {
  it("refuses an identity whose pid now names another process", () => {
    const self = identityOf({ info: processInfo({ pid: process.pid }) });
    const later = {
      ...self,
      startTime: { ...self.startTime, seconds: self.startTime.seconds + 1 },
    };

    const error = thrownBy({ run: () => ancestry({ expected: later }) });

    expect(error).toBeInstanceOf(PeerIdentityError);
    expect(error).toMatchObject({
      code: peerIdentityErrorCodes.processReplaced,
    });
  });

  it("refuses the identity of a process that has exited", async () => {
    const child = spawnNode({ script: waitingChildScript, args: [] });
    const stale = identityOf({
      info: processInfo({ pid: childPid({ child }) }),
    });
    const exited = once(child, "exit");
    child.stdin?.end();
    await exited;

    const error = thrownBy({ run: () => ancestry({ expected: stale }) });

    expect(error).toBeInstanceOf(PeerIdentityError);
    expect(error).toMatchObject({
      code: peerIdentityErrorCodes.processNotFound,
    });
  });
});

describe("addon error codes", () => {
  it("refuses an addon whose error codes differ from this module's", () => {
    const realAddon: unknown = createRequire(import.meta.url)(
      peerIdentityAddonPath,
    );
    const [dropped, ...kept] = Object.values(peerIdentityErrorCodes);
    const unexpected = "not_a_peer_identity_code";
    // The real addon with only its code list replaced: a mismatch cannot be
    // produced through the real binding, whose list is generated from Rust.
    const mismatchedAddon = Object.assign({}, realAddon, {
      errorCodes: () => [...kept, unexpected],
    });

    const error = thrownBy({
      run: () =>
        verifiedAddon({
          unverifiedAddon: mismatchedAddon,
          addonPath: peerIdentityAddonPath,
        }),
    });

    expect(error).toBeInstanceOf(PeerIdentityAddonCodesMismatchError);
    expect(error).toMatchObject({
      missing: [dropped],
      unexpected: [unexpected],
    });
  });
});

describe("process info", () => {
  it("describes this process from the kernel", () => {
    const self = processInfo({ pid: process.pid });
    const nodeStartSeconds = Date.now() / 1000 - process.uptime();
    const kernelStartSeconds =
      self.startTime.seconds +
      self.startTime.microseconds / microsecondsPerSecond;

    expect(self.pid).toBe(process.pid);
    expect(self.ppid).toBe(process.ppid);
    expect(self.uid).toBe(ownUid());
    expect(self.executablePath).toBe(fs.realpathSync(process.execPath));
    expect(Math.abs(kernelStartSeconds - nodeStartSeconds)).toBeLessThan(
      startTimeToleranceSeconds,
    );
  });

  it("reports an exited process as not found", async () => {
    const child = spawnNode({ script: waitingChildScript, args: [] });
    const pid = childPid({ child });
    const exited = once(child, "exit");
    child.stdin?.end();
    await exited;

    const error = thrownBy({ run: () => processInfo({ pid }) });

    expect(error).toBeInstanceOf(PeerIdentityError);
    expect(error).toMatchObject({
      code: peerIdentityErrorCodes.processNotFound,
    });
  });

  it("refuses pid 0 with invalid_pid, the code the binding sets", () => {
    const error = thrownBy({ run: () => processInfo({ pid: invalidPid }) });

    expect(error).toBeInstanceOf(PeerIdentityError);
    expect(error).toMatchObject({
      code: peerIdentityErrorCodes.invalidPid,
      cause: { code: peerIdentityErrorCodes.invalidPid },
    });
  });

  it("refuses a fractional pid before it reaches the addon", () => {
    const error = thrownBy({ run: () => processInfo({ pid: fractionalPid }) });

    expect(error).toBeInstanceOf(PolicySchemaValidationError);
  });
});
