import fs from "node:fs";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadDaemonConfig } from "../daemon/config";
import { type AuditEvent } from "../daemon/auditRecords";
import { startDaemon, type RunningDaemon } from "../daemon/server";
import { guardLayoutFor } from "../modules/guardLayout";
import { makeStateRoot, writeDaemonConfig } from "./support/devDaemon";

// `startDaemon` in this process, over real sockets and a real state root. The
// failures here cannot be caused from outside the process: a chmod of the
// daemon's own socket does not fail, the kernel does not fail an accept on
// demand, and a full disk cannot be produced for one audit record. Each is
// injected at the narrowest point (fs.chmodSync, net.createServer, and
// fs.writeSync failing one record kind; fs.closeSync only observes), and what
// the daemon does about it is observed on the real sockets.
// What this does not show: that a real failing write takes the same path.

const stateRoots: string[] = [];
const daemons: RunningDaemon[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const daemon of daemons.splice(0)) await daemon.close();
  for (const stateRoot of stateRoots.splice(0))
    fs.rmSync(stateRoot, { recursive: true, force: true });
});

function daemonConfig() {
  const stateRoot = makeStateRoot();
  stateRoots.push(stateRoot);
  return loadDaemonConfig({ configPath: writeDaemonConfig({ stateRoot }) });
}

/** The error code a connect fails with, or `undefined` when it is accepted. */
function connectFailure({
  socketPath,
}: {
  readonly socketPath: string;
}): Promise<string | undefined> {
  return new Promise((resolve) => {
    const client = net.connect({ path: socketPath });
    client.once("connect", () => {
      client.destroy();
      resolve(undefined);
    });
    client.once("error", (error: NodeJS.ErrnoException) => resolve(error.code));
  });
}

describe("startDaemon socket checks", () => {
  it("rejects and leaves no listener when the socket check fails after listening", async () => {
    const config = daemonConfig();
    const { requestSocket } = guardLayoutFor({ stateRoot: config.stateRoot });
    const chmodFailure = new Error("chmod failed");
    const realChmod = fs.chmodSync;
    // Only the socket's chmod fails, so `run/` is prepared for real and the
    // failure lands after `listen`.
    const chmod = vi
      .spyOn(fs, "chmodSync")
      .mockImplementation((target, mode) => {
        if (target === requestSocket) throw chmodFailure;
        realChmod(target, mode);
      });

    await expect(startDaemon({ config })).rejects.toBe(chmodFailure);

    expect(chmod).toHaveBeenCalledWith(requestSocket, expect.any(Number));
    expect(await connectFailure({ socketPath: requestSocket })).toBe("ENOENT");
  });
});

/**
 * Make the audit log's write of one record kind fail, as a full disk would.
 * Every other write goes through to the real file. Returns the descriptors
 * the failing writes used, so a test can tell that the log released them.
 */
function failAuditWriteOf({
  kind,
  failure,
}: {
  readonly kind: AuditEvent["kind"];
  readonly failure: Error;
}): { readonly failedDescriptors: readonly number[] } {
  const realWrite = fs.writeSync;
  const failedDescriptors: number[] = [];
  // The audit log's only call shape is (descriptor, bytes); a string write
  // is not the log's and goes through.
  vi.spyOn(fs, "writeSync").mockImplementation(
    (descriptor: number, data: string | NodeJS.ArrayBufferView) => {
      if (typeof data === "string") return realWrite(descriptor, data);
      const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      if (view.includes(kind)) {
        failedDescriptors.push(descriptor);
        throw failure;
      }
      return realWrite(descriptor, data);
    },
  );
  return { failedDescriptors };
}

describe("startDaemon audit failures", () => {
  it("rejects and leaves no listener when the daemon.started record cannot be written", async () => {
    const config = daemonConfig();
    const { requestSocket, adminSocket } = guardLayoutFor({
      stateRoot: config.stateRoot,
    });
    const failure = new Error("disk full");
    failAuditWriteOf({ kind: "daemon.started", failure });

    await expect(startDaemon({ config })).rejects.toBe(failure);

    expect(await connectFailure({ socketPath: requestSocket })).toBe("ENOENT");
    expect(await connectFailure({ socketPath: adminSocket })).toBe("ENOENT");
  });

  it("reports the start failure first when closing the audit log fails too", async () => {
    const config = daemonConfig();
    const { requestSocket } = guardLayoutFor({ stateRoot: config.stateRoot });
    const startFailure = new Error("chmod failed");
    const closeFailure = new Error("disk full");
    const realChmod = fs.chmodSync;
    vi.spyOn(fs, "chmodSync").mockImplementation((target, mode) => {
      if (target === requestSocket) throw startFailure;
      realChmod(target, mode);
    });
    failAuditWriteOf({ kind: "audit.closed", failure: closeFailure });

    await expect(startDaemon({ config })).rejects.toSatisfy(
      (rejection: unknown) =>
        rejection instanceof AggregateError &&
        rejection.errors[0] === startFailure &&
        rejection.errors[1] === closeFailure,
    );
  });

  it("still closes the audit log when the daemon.stopped record cannot be written", async () => {
    const config = daemonConfig();
    const daemon = await startDaemon({ config });
    const failure = new Error("disk full");
    const { failedDescriptors } = failAuditWriteOf({
      kind: "daemon.stopped",
      failure,
    });
    // Calls through: it only shows that the log's descriptor is released.
    const close = vi.spyOn(fs, "closeSync");

    await expect(daemon.close()).rejects.toBe(failure);

    expect(failedDescriptors).toHaveLength(1);
    expect(close).toHaveBeenCalledWith(failedDescriptors[0]);
  });
});

describe("startDaemon accept errors", () => {
  it("logs a listening server's error and keeps serving", async () => {
    const config = daemonConfig();
    const createServer = vi.spyOn(net, "createServer");
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const daemon = await startDaemon({ config });
    daemons.push(daemon);

    const descriptorsExhausted = Object.assign(new Error("accept failed"), {
      code: "EMFILE",
    });
    for (const { value: server } of createServer.mock.results) {
      if (!(server instanceof net.Server))
        throw new Error("createServer did not return a server");
      server.emit("error", descriptorsExhausted);
    }

    const logged = stderr.mock.calls.map(([line]) => String(line)).join("");
    expect(logged).toContain('"code":"accept_error"');
    expect(logged).toContain('"detail":"EMFILE"');
    expect(await connectFailure({ socketPath: daemon.requestSocket })).toBe(
      undefined,
    );
  });
});
