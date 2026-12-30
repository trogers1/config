import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonUsageError, configFlag } from "../daemon/arguments";
import { RelativeDaemonConfigPathError } from "../daemon/config";
import { permissionBits } from "../daemon/durableFiles";
import { UnsafeDirectoryError } from "../daemon/runDirectory";
import {
  SocketInUseError,
  SocketPathOccupiedError,
  SocketPathTooLongError,
} from "../daemon/socketFiles";
import { guardLayoutFor, guardLayoutNames } from "../modules/guardLayout";
import {
  configArguments,
  launchDaemon,
  makeStateRoot,
  startDevDaemon,
  writeDaemonConfig,
  type DevDaemon,
  type LaunchedDaemon,
} from "./support/devDaemon";
import { groupReadableDirectoryMode } from "./support/fileModes";

// D25, D26: the daemon's run directory and sockets, through the real
// `daemon/main.ts` in a real process. Real sockets and files; nothing is
// substituted. The daemon serves no protocol yet, so these tests look only at
// the files and at whether a connect to a socket is accepted.

const privateDirectoryMode = 0o700;
const privateSocketMode = 0o600;
const failureExitCode = 1;
/** Longer than `sun_path` on macOS (104 bytes), so no socket path fits. */
const overlongDirectoryName = "d".repeat(100);

const daemons: LaunchedDaemon[] = [];
const stateRoots: string[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.kill();
  for (const stateRoot of stateRoots.splice(0))
    fs.rmSync(stateRoot, { recursive: true, force: true });
});

async function startedDaemon(): Promise<DevDaemon> {
  const daemon = await startDevDaemon();
  daemons.push(daemon);
  stateRoots.push(daemon.stateRoot);
  return daemon;
}

/** A temporary state root, removed after the test. */
function temporaryStateRoot(): string {
  const stateRoot = makeStateRoot();
  stateRoots.push(stateRoot);
  return stateRoot;
}

/** Run the daemon on a state root until it exits, and return how it ended. */
async function failedStart({
  stateRoot,
  overrides,
}: {
  /** Where `daemon.json` is written, and the daemon's HOME. */
  readonly stateRoot: string;
  readonly overrides?: Parameters<typeof writeDaemonConfig>[0]["overrides"];
}) {
  const configPath = writeDaemonConfig({ stateRoot, overrides });
  const daemon = launchDaemon({
    args: configArguments({ configPath }),
    stateRoot,
  });
  daemons.push(daemon);
  const status = await daemon.exit;
  return { status, fatal: daemon.fatalEvent() };
}

function modeOf({ target }: { readonly target: string }): number {
  return fs.lstatSync(target).mode & permissionBits;
}

/** Whether a connect to the socket is accepted. */
function accepts({ socketPath }: { readonly socketPath: string }) {
  return new Promise<boolean>((resolve) => {
    const client = net.connect({ path: socketPath });
    client.once("connect", () => {
      client.destroy();
      resolve(true);
    });
    client.once("error", () => resolve(false));
  });
}

describe("daemon run directory and sockets", () => {
  it("creates run/ as 0700 and both sockets as 0600 sockets", async () => {
    const daemon = await startedDaemon();
    const layout = guardLayoutFor({ stateRoot: daemon.stateRoot });
    expect(daemon.requestSocket).toBe(layout.requestSocket);
    expect(daemon.adminSocket).toBe(layout.adminSocket);
    expect(modeOf({ target: layout.runDirectory })).toBe(privateDirectoryMode);
    for (const socketPath of [layout.requestSocket, layout.adminSocket]) {
      expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
      expect(modeOf({ target: socketPath })).toBe(privateSocketMode);
      expect(await accepts({ socketPath })).toBe(true);
    }
  });

  it("replaces the sockets a killed daemon left behind", async () => {
    const first = await startedDaemon();
    await first.kill();
    for (const socketPath of [first.requestSocket, first.adminSocket])
      expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
    const second = launchDaemon({
      args: configArguments({ configPath: first.configPath }),
      stateRoot: first.stateRoot,
    });
    daemons.push(second);
    const ready = await second.ready();
    expect(ready.requestSocket).toBe(first.requestSocket);
    expect(await accepts({ socketPath: ready.requestSocket })).toBe(true);
    expect(await accepts({ socketPath: ready.adminSocket })).toBe(true);
  });

  it("refuses a regular file at a socket path and does not delete it", async () => {
    const stateRoot = temporaryStateRoot();
    const layout = guardLayoutFor({ stateRoot });
    fs.mkdirSync(layout.runDirectory, { mode: privateDirectoryMode });
    const contents = "not a socket";
    fs.writeFileSync(layout.requestSocket, contents);
    const { status, fatal } = await failedStart({ stateRoot });
    expect(status.code).toBe(failureExitCode);
    expect(fatal.code).toBe(SocketPathOccupiedError.name);
    expect(fs.readFileSync(layout.requestSocket, "utf8")).toBe(contents);
  });

  it("refuses to start beside a running daemon and leaves it serving", async () => {
    const first = await startedDaemon();
    const { status, fatal } = await failedStart({
      stateRoot: first.stateRoot,
    });
    expect(status.code).toBe(failureExitCode);
    expect(fatal.code).toBe(SocketInUseError.name);
    expect(await accepts({ socketPath: first.requestSocket })).toBe(true);
    expect(await accepts({ socketPath: first.adminSocket })).toBe(true);
  });

  it("refuses a state root that does not exist", async () => {
    const stateRoot = temporaryStateRoot();
    const missing = path.join(stateRoot, "missing");
    const { status, fatal } = await failedStart({
      stateRoot,
      overrides: { stateRoot: missing },
    });
    expect(status.code).toBe(failureExitCode);
    expect(fatal.code).toBe(UnsafeDirectoryError.name);
  });

  it("refuses a state root that is not mode 0700", async () => {
    const stateRoot = temporaryStateRoot();
    fs.chmodSync(stateRoot, groupReadableDirectoryMode);
    const { status, fatal } = await failedStart({ stateRoot });
    expect(status.code).toBe(failureExitCode);
    expect(fatal.code).toBe(UnsafeDirectoryError.name);
    expect(fs.existsSync(guardLayoutFor({ stateRoot }).runDirectory)).toBe(
      false,
    );
  });

  it("refuses a run/ that is not mode 0700 and does not repair it", async () => {
    const stateRoot = temporaryStateRoot();
    const { runDirectory } = guardLayoutFor({ stateRoot });
    fs.mkdirSync(runDirectory, { mode: privateDirectoryMode });
    fs.chmodSync(runDirectory, groupReadableDirectoryMode);
    const { status, fatal } = await failedStart({ stateRoot });
    expect(status.code).toBe(failureExitCode);
    expect(fatal.code).toBe(UnsafeDirectoryError.name);
    expect(modeOf({ target: runDirectory })).toBe(groupReadableDirectoryMode);
  });

  it("refuses a run/ that is a symlink to a private directory", async () => {
    const stateRoot = temporaryStateRoot();
    const elsewhere = temporaryStateRoot();
    const { runDirectory } = guardLayoutFor({ stateRoot });
    fs.symlinkSync(elsewhere, runDirectory);
    const { status, fatal } = await failedStart({ stateRoot });
    expect(status.code).toBe(failureExitCode);
    expect(fatal.code).toBe(UnsafeDirectoryError.name);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses a socket path that does not fit sun_path", async () => {
    const stateRoot = path.join(temporaryStateRoot(), overlongDirectoryName);
    fs.mkdirSync(stateRoot, { mode: privateDirectoryMode });
    const { status, fatal } = await failedStart({ stateRoot });
    expect(status.code).toBe(failureExitCode);
    expect(fatal.code).toBe(SocketPathTooLongError.name);
  });

  it("removes both sockets and exits 0 on SIGTERM", async () => {
    const daemon = await startedDaemon();
    const status = await daemon.stop();
    expect(status).toEqual({ code: 0, signal: null });
    expect(fs.existsSync(daemon.requestSocket)).toBe(false);
    expect(fs.existsSync(daemon.adminSocket)).toBe(false);
  });

  it("creates the store, prompts, state and audit directories as 0700", async () => {
    const daemon = await startedDaemon();
    const layout = guardLayoutFor({ stateRoot: daemon.stateRoot });
    for (const directory of [
      layout.storeDirectory,
      layout.promptsDirectory,
      layout.stateDirectory,
      layout.auditDirectory,
    ]) {
      expect(fs.lstatSync(directory).isDirectory()).toBe(true);
      expect(modeOf({ target: directory })).toBe(privateDirectoryMode);
    }
  });

  it("refuses, without repairing, a state directory that is not mode 0700", async () => {
    const stateRoot = temporaryStateRoot();
    const { stateDirectory } = guardLayoutFor({ stateRoot });
    fs.mkdirSync(stateDirectory);
    fs.chmodSync(stateDirectory, groupReadableDirectoryMode);
    const { status, fatal } = await failedStart({ stateRoot });
    expect(status.code).toBe(failureExitCode);
    expect(fatal.code).toBe(UnsafeDirectoryError.name);
    expect(modeOf({ target: stateDirectory })).toBe(groupReadableDirectoryMode);
  });

  it("uses a different epoch on every start", async () => {
    const first = await startedDaemon();
    await first.stop();
    const second = launchDaemon({
      args: configArguments({ configPath: first.configPath }),
      stateRoot: first.stateRoot,
    });
    daemons.push(second);
    const { epoch } = await second.ready();
    expect(epoch).not.toBe(first.epoch);
    const third = await startedDaemon();
    expect(third.epoch).not.toBe(first.epoch);
    expect(third.epoch).not.toBe(epoch);
  });

  it("refuses a relative config path", async () => {
    const stateRoot = temporaryStateRoot();
    const daemon = launchDaemon({
      args: configArguments({ configPath: guardLayoutNames.daemonConfig }),
      stateRoot,
    });
    daemons.push(daemon);
    expect((await daemon.exit).code).toBe(failureExitCode);
    expect(daemon.fatalEvent().code).toBe(RelativeDaemonConfigPathError.name);
  });

  it.each([
    { label: "no arguments", args: [] },
    { label: `${configFlag} without a path`, args: [configFlag] },
    {
      label: "an extra argument",
      args: [configFlag, "/daemon.json", "--verbose"],
    },
  ])("refuses $label", async ({ args }) => {
    const daemon = launchDaemon({
      args,
      stateRoot: temporaryStateRoot(),
    });
    daemons.push(daemon);
    expect((await daemon.exit).code).toBe(failureExitCode);
    expect(daemon.fatalEvent().code).toBe(DaemonUsageError.name);
  });
});
