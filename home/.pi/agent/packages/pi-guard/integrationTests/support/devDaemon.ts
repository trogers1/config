import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished } from "vitest";
import { configFlag } from "../../daemon/arguments";
import { readAuditLog } from "../../daemon/auditLog";
import { type DaemonConfig } from "../../daemon/config";
import { openGuardStore } from "../../daemon/guardStore";
import { defaultLimits } from "../../daemon/limits";
import {
  fatalEventSchema,
  lifecycleEventSchema,
  readyEventSchema,
  type FatalEvent,
  type LifecycleEvent,
  type ReadyEvent,
} from "../../daemon/log";
import { guardLayoutFor } from "../../modules/guardLayout";
import { guardExecBinaryPath } from "../../modules/nativeArtifacts";
import { piRuntimeInputs } from "../../modules/piRuntimeInputs";
import { parseOrThrow } from "../../modules/policyHelpers";
import { builtinPolicyConfig } from "../../modules/profiles.lib";
import { protocolMethods, type ProtocolRole } from "../../modules/protocol.lib";
import {
  approverSnapshot,
  handshake,
  nextMessage,
  request,
  type DaemonClient,
} from "./daemonClient";
import { eventually } from "./eventually";
import { requestMessage } from "./protocolSamples";
import { importInto } from "./storeReplacement";

// A disposable dev daemon (D17, D33): the real `daemon/main.ts` in a real
// process, serving a temporary state root in `dev` mode. Its environment is an
// allowlist: no posture, no profile-config variables, and a HOME that is the
// temporary directory, so it cannot read or write the user's Guard files.

const packageRoot = path.resolve(import.meta.dirname, "../..");
const daemonEntry = path.join(packageRoot, "daemon/main.ts");
/**
 * Short, because a socket path must fit `sun_path` (104 bytes on macOS) and
 * `os.tmpdir()` is already about 50 characters there.
 */
const stateRootPrefix = "pg-";

type ExitStatus = {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
};

/** A daemon process that has been started and may not be ready. */
export type LaunchedDaemon = {
  /** The daemon's pid; throws if it was never spawned. */
  readonly pid: () => number;
  /** Resolves with the daemon's `ready` event; rejects if it exits first. */
  readonly ready: () => Promise<ReadyEvent>;
  readonly exit: Promise<ExitStatus>;
  /** The `fatal` event the daemon wrote to stderr; throws if it wrote none. */
  readonly fatalEvent: () => FatalEvent;
  /** The lifecycle lines the daemon has written to stderr so far. */
  readonly lifecycleEvents: () => readonly LifecycleEvent[];
  /** `work`, which fails with the daemon's stderr if the daemon exits first. */
  readonly whileUp: <Result>(options: {
    readonly work: Promise<Result>;
  }) => Promise<Result>;
  /** Ask the daemon to stop (SIGTERM) and wait for it to exit. */
  readonly stop: () => Promise<ExitStatus>;
  /** SIGKILL the daemon, leaving its sockets behind. */
  readonly kill: () => Promise<ExitStatus>;
};

/** A temporary state root: private (0700), real path, short. */
export function makeStateRoot(): string {
  return fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), stateRootPrefix)),
  );
}

type ConfigOverrides = Partial<Omit<DaemonConfig, "limits">> & {
  readonly limits?: Partial<DaemonConfig["limits"]>;
};

/**
 * Write a dev-mode `daemon.json` for the state root and return its path. The
 * default `home` is the temporary state root, which is also the daemon's
 * HOME, so a dev daemon never resolves anything under the real home.
 */
export function writeDaemonConfig({
  stateRoot,
  overrides,
}: {
  readonly stateRoot: string;
  readonly overrides?: ConfigOverrides;
}): string {
  const configPath = guardLayoutFor({ stateRoot }).daemonConfig;
  const config = {
    version: 1,
    mode: "dev",
    stateRoot,
    home: stateRoot,
    approvers: [],
    guardExecPath: guardExecBinaryPath,
    ...overrides,
  } satisfies ConfigOverrides;
  fs.writeFileSync(configPath, JSON.stringify(config));
  return configPath;
}

/** The profile `teamPolicySource` adds. */
export const teamProfile = "team";

/**
 * A profile file that adds `teamProfile`, extending the catalog's default;
 * selected for `directory`, and declaring `promptFile`, when one is given.
 */
export function teamPolicySource({
  directory,
  promptFile,
}: {
  readonly directory?: string;
  readonly promptFile?: string;
} = {}): string {
  const { defaultProfile } = builtinPolicyConfig({
    runtime: piRuntimeInputs({}),
  });
  return JSON.stringify({
    defaultProfile,
    profiles: {
      [teamProfile]: {
        description: "The team's profile",
        extends: [defaultProfile],
        ...(directory === undefined ? {} : { directoryGlobs: [directory] }),
        ...(promptFile === undefined ? {} : { promptFile }),
      },
    },
  });
}

/**
 * Change the policy of the store under `stateRoot` the legitimate way, by
 * the store's own reviewed import of `source`: verified, so a running daemon
 * serves it.
 */
export function importSource({
  stateRoot,
  source,
  prompts,
}: Pick<Parameters<typeof importInto>[0], "source" | "prompts"> & {
  readonly stateRoot: string;
}): void {
  const store = openGuardStore({ stateRoot, limits: defaultLimits });
  importInto({ store, source, prompts });
}

/** Import `teamPolicySource` into the store under `stateRoot`. */
export function importTeamPolicy({
  stateRoot,
}: {
  readonly stateRoot: string;
}): void {
  importSource({ stateRoot, source: teamPolicySource() });
}

/** The arguments that point the daemon at a `daemon.json`. */
export function configArguments({
  configPath,
}: {
  readonly configPath: string;
}): readonly string[] {
  return [configFlag, configPath];
}

/** Lowers the soft and hard descriptor limits, then becomes its arguments. */
const limitedDescriptorsScript = 'ulimit -n "$1" && shift && exec "$@"';

/** Spawn `daemon/main.ts` with the given arguments and the sanitized env. */
export function launchDaemon({
  args,
  stateRoot,
  maxOpenFiles,
}: {
  readonly args: readonly string[];
  /** Becomes the daemon's HOME, so it never sees the real one. */
  readonly stateRoot: string;
  /** The most descriptors the daemon can hold; the host's limit if absent. */
  readonly maxOpenFiles?: number;
}): LaunchedDaemon {
  const nodeArguments = ["--import", "tsx", daemonEntry, ...args];
  const [command, commandArguments] =
    maxOpenFiles === undefined
      ? [process.execPath, nodeArguments]
      : [
          "/bin/sh",
          [
            "-c",
            limitedDescriptorsScript,
            "limited-daemon",
            String(maxOpenFiles),
            process.execPath,
            ...nodeArguments,
          ],
        ];
  const child: ChildProcess = spawn(command, commandArguments, {
    cwd: packageRoot,
    env: { PATH: process.env.PATH, HOME: stateRoot },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (data: string) => {
    stdout += data;
  });
  child.stderr?.setEncoding("utf8").on("data", (data: string) => {
    stderr += data;
  });
  const exit = new Promise<ExitStatus>((resolve, reject) => {
    child.once("error", reject);
    // `close`, not `exit`: wait until stdout and stderr are fully read.
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  const ready = () =>
    new Promise<ReadyEvent>((resolve, reject) => {
      const check = () => {
        const line = stdout.split("\n")[0];
        if (!stdout.includes("\n") || line === undefined) return;
        resolve(
          parseOrThrow({
            unverifiedData: JSON.parse(line),
            schema: readyEventSchema,
            message: "daemon ready event",
          }),
        );
      };
      child.stdout?.on("data", check);
      void exit.then((status) => {
        reject(
          new Error(
            `The daemon exited (${JSON.stringify(status)}) before it was ready; stderr: ${stderr}`,
          ),
        );
      });
      check();
    });

  const fatalEvent = (): FatalEvent => {
    const line = stderr
      .split("\n")
      .filter((candidate) => candidate.includes('"event":"fatal"'))
      .at(-1);
    if (line === undefined)
      throw new Error(`The daemon wrote no fatal event; stderr: ${stderr}`);
    return parseOrThrow({
      unverifiedData: JSON.parse(line),
      schema: fatalEventSchema,
      message: "daemon fatal event",
    });
  };

  const lifecycleEvents = () =>
    stderr
      .split("\n")
      // The last piece is empty, or a line not yet fully read.
      .slice(0, -1)
      .filter((line) => line.includes('"event":"lifecycle"'))
      .map((line) =>
        parseOrThrow({
          unverifiedData: JSON.parse(line),
          schema: lifecycleEventSchema,
          message: "daemon lifecycle event",
        }),
      );

  const signalAndWait = (signal: NodeJS.Signals) => {
    child.kill(signal);
    return exit;
  };
  return {
    pid: () => {
      if (child.pid === undefined) throw new Error("The daemon has no pid");
      return child.pid;
    },
    ready,
    exit,
    fatalEvent,
    lifecycleEvents,
    whileUp: ({ work }) =>
      Promise.race([
        work,
        exit.then((status) => {
          throw new Error(
            `The daemon exited (${JSON.stringify(status)}); stderr: ${stderr}`,
          );
        }),
      ]),
    stop: () => signalAndWait("SIGTERM"),
    kill: () => signalAndWait("SIGKILL"),
  };
}

/** A dev daemon that is listening, with its temporary state root. */
export type DevDaemon = LaunchedDaemon &
  ReadyEvent & {
    readonly stateRoot: string;
    readonly configPath: string;
    /** Stop the daemon and delete its temporary state root. */
    readonly dispose: () => Promise<void>;
  };

/** What `startDevDaemon` starts, and what it waits for. */
type DevDaemonOptions = {
  readonly overrides?: ConfigOverrides;
  readonly maxOpenFiles?: number;
  /**
   * Wait for the first self-check's result as well as `ready`, so its record
   * and `sandbox.changed` come before anything a test does. Default true;
   * the check itself always runs.
   */
  readonly awaitSandboxCheck?: boolean;
};

/** Every record of a self-check's result under `stateRoot`, oldest first. */
export function sandboxCheckRecords({
  stateRoot,
}: {
  readonly stateRoot: string;
}) {
  const { records } = readAuditLog({
    directory: guardLayoutFor({ stateRoot }).auditDirectory,
  });
  return records.filter(
    ({ kind }) =>
      kind === "sandbox.check_passed" || kind === "sandbox.check_failed",
  );
}

/** Wait until the daemon under `stateRoot` has recorded `count` results. */
export function eventuallyChecked({
  stateRoot,
  count,
}: {
  readonly stateRoot: string;
  readonly count: number;
}) {
  return eventually({
    description: `${count} recorded self-checks`,
    probe: () => {
      const records = sandboxCheckRecords({ stateRoot });
      return Promise.resolve(records.length >= count ? records : undefined);
    },
  });
}

/** Start a dev daemon in a fresh temporary state root and wait for it. */
export async function startDevDaemon({
  overrides,
  maxOpenFiles,
  awaitSandboxCheck = true,
}: DevDaemonOptions = {}): Promise<DevDaemon> {
  const stateRoot = makeStateRoot();
  const configPath = writeDaemonConfig({ stateRoot, overrides });
  const launched = launchDaemon({
    args: configArguments({ configPath }),
    stateRoot,
    maxOpenFiles,
  });
  let event: ReadyEvent;
  try {
    event = await launched.ready();
    if (awaitSandboxCheck) await eventuallyChecked({ stateRoot, count: 1 });
  } catch (error) {
    await launched.kill();
    fs.rmSync(stateRoot, { recursive: true, force: true });
    throw error;
  }
  return {
    ...launched,
    ...event,
    stateRoot,
    configPath,
    dispose: async () => {
      await launched.stop();
      fs.rmSync(stateRoot, { recursive: true, force: true });
    },
  };
}

/**
 * A dev daemon disposed when the test finishes. `onTestFinished` hooks run
 * as a stack, so the connections `connect` opens afterwards close before the
 * daemon stops. Call it inside a test.
 */
export async function startTestDaemon(
  options: DevDaemonOptions = {},
): Promise<DevDaemon> {
  const daemon = await startDevDaemon(options);
  onTestFinished(() => daemon.dispose());
  return daemon;
}

/**
 * A test daemon (`startTestDaemon`) that accepts this test process as an
 * approver. Call it inside a test. A `pendingAsksPerSession` sets the
 * lineage and total caps too, so a session's share is the whole ASK view
 * budget: a smaller
 * share than one maximal view is refused at startup. A `home` apart from the
 * state root is for what `~` names outside Guard's own paths. A
 * `guardExecPath` is a guard-exec the test installed.
 */
export function startApprovingDaemon({
  pendingAsksPerSession,
  home,
  guardExecPath,
  limits,
  maxOpenFiles,
  awaitSandboxCheck,
}: Partial<
  Pick<DaemonConfig["limits"], "pendingAsksPerSession"> &
    Pick<DaemonConfig, "home" | "guardExecPath">
> &
  Pick<ConfigOverrides, "limits"> &
  Pick<
    DevDaemonOptions,
    "awaitSandboxCheck" | "maxOpenFiles"
  > = {}): Promise<DevDaemon> {
  return startTestDaemon({
    awaitSandboxCheck,
    maxOpenFiles,
    overrides: {
      approvers: [{ executablePath: fs.realpathSync(process.execPath) }],
      ...(home === undefined ? {} : { home }),
      ...(guardExecPath === undefined ? {} : { guardExecPath }),
      limits: {
        ...limits,
        ...(pendingAsksPerSession === undefined
          ? {}
          : {
              pendingAsksPerSession,
              pendingAsksPerLineage: pendingAsksPerSession,
              pendingAsksTotal: pendingAsksPerSession,
            }),
      },
    },
  });
}

/**
 * A connection to `target` as `role` (an approver's on the admin socket)
 * that the daemon welcomed, closed when the test finishes. Call it inside a
 * test.
 */
export async function connect({
  target,
  role,
}: {
  readonly target: Pick<DevDaemon, "adminSocket" | "requestSocket">;
  readonly role: ProtocolRole;
}): Promise<DaemonClient> {
  const { client, reply } = await handshake({
    socketPath: role === "approver" ? target.adminSocket : target.requestSocket,
    role,
  });
  onTestFinished(() => client.destroy());
  expect(reply.type).toBe("welcome");
  return client;
}

/**
 * An approver on `target` that has read its snapshot. Call it inside a test.
 */
export async function approverOn({
  target,
}: {
  readonly target: DevDaemon;
}): Promise<DaemonClient> {
  const approver = await connect({ target, role: "approver" });
  await approverSnapshot({ approver });
  return approver;
}

/** The next `count` sessions `approver` is told of, and nothing else. */
export async function addedSessions({
  approver,
  count,
}: {
  readonly approver: DaemonClient;
  readonly count: number;
}) {
  const sessions = [];
  while (sessions.length < count) {
    const added = await nextMessage({ client: approver, role: "approver" });
    if (added.type !== "event" || added.event !== "session.added")
      throw new Error(`Not session.added: ${JSON.stringify(added)}`);
    sessions.push(added.data.session);
  }
  return sessions;
}

/**
 * An adapter connection on which this process registered its session, at
 * `target`'s state root. Call it inside a test.
 */
export async function registeredAdapter({
  target,
}: {
  readonly target: DevDaemon;
}) {
  const adapter = await connect({ target, role: "adapter" });
  const registration = requestMessage({
    method: "session.register",
    requestId: 0,
  });
  const registered = await request({
    client: adapter,
    role: "adapter",
    message: {
      ...registration,
      params: { ...registration.params, startupCwd: target.stateRoot },
    },
  });
  if (registered.type !== "response" || !registered.ok)
    throw new Error(`Registration failed: ${JSON.stringify(registered)}`);
  const { sessionId } = parseOrThrow({
    unverifiedData: registered.result,
    schema: protocolMethods["session.register"].result,
    message: "a session.register result",
  });
  return { adapter, sessionId };
}

/**
 * An approver that has read its snapshot, and an adapter connection on which
 * this process registered its session, which the approver has seen added.
 * Call it inside a test.
 */
export async function registeredWithApprover({
  target,
}: {
  readonly target: DevDaemon;
}) {
  const approver = await connect({ target, role: "approver" });
  expect(await approver.nextFrame()).toMatchObject({
    event: "approver.snapshot",
  });
  const { adapter, sessionId } = await registeredAdapter({ target });
  expect(await approver.nextFrame()).toMatchObject({
    event: "session.added",
    data: { session: { sessionId } },
  });
  return { approver, adapter, sessionId };
}
