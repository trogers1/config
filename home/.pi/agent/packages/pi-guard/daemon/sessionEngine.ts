import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  translateSessionSandbox,
  type RuntimeInputs,
} from "../modules/core.lib";
import {
  createSessionEngine,
  type PromptFileFailurePolicy,
  type SandboxPort,
  type SandboxResolution,
  type SessionEngine,
  type SessionHost,
  type SessionSurface,
} from "../modules/engine.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { type EventData } from "../modules/protocol.lib";
import { type GuardStore } from "./guardStore";
import { logLifecycle } from "./log";

type SessionState = EventData<"session.changed">;

// One session engine per daemon session (Q-1): the same engine Pi runs, over
// the session's own runtime inputs and path policies, reading the daemon's
// profile store. The daemon builds sandbox specs only (Q-2): it never
// prepares a sandbox runtime, because guard-exec applies the spec it redeems.

/** What the engine reads of a prepared sandbox: the daemon prepares none. */
type SpecOnlySandbox = { readonly backend: "guard-exec" };

/** The package directory the prompt files shipped with it resolve against. */
const packageRoot = path.resolve(import.meta.dirname, "..");

/** The scratch directories' name prefix, under the OS temp directory. */
const scratchPrefix = "pi-guard-session-";

/** The lifecycle code logged when a scratch directory cannot be removed. */
const scratchCleanupFailedCode = "scratch_cleanup_failed";

/** The lifecycle code logged when a profile's prompt file cannot be read. */
export const promptFileUnavailableCode = "prompt_file_unavailable";

/**
 * A prompt file is guidance, never enforcement, so one that cannot be read
 * does not fail the request, which would end the session. The adapter is
 * told only that it is unavailable; why is logged here.
 */
const onPromptFileFailure: PromptFileFailurePolicy = {
  kind: "say-unavailable",
  report: ({ error }) =>
    logLifecycle({ code: promptFileUnavailableCode, detail: String(error) }),
};

/** A session's engine, what it is evaluated against, and its cleanup. */
export type DaemonSessionEngine = {
  readonly engine: SessionEngine<SpecOnlySandbox>;
  /** The harness surface the engine sees: the session's root, no UI. */
  readonly surface: SessionSurface;
  /** The profile a child session keeps (D30); `undefined` for a root. */
  readonly pinnedProfile: string | undefined;
  /** The session's scratch directory (a run's `TMPDIR`), made on first use. */
  readonly scratchDirectory: () => string;
  /** Remove the session's scratch directory; later resolves fail closed. */
  readonly dispose: () => void;
};

/**
 * The sandbox port: a spec from the core's translation, never a prepared
 * runtime. The scratch directory is the session's own, made on first use.
 * The OS user-temp exception is not granted (fail closed): finding it spawns
 * a process, and sandbox.lib's resolver is Pi's process state.
 */
function specOnlySandbox({
  isDisposed,
  scratchDirectory,
}: {
  readonly isDisposed: () => boolean;
  readonly scratchDirectory: () => string;
}): SandboxPort<SpecOnlySandbox> {
  const resolve = ({
    configurationError,
    ...inputs
  }: Parameters<
    SandboxPort<SpecOnlySandbox>["resolve"]
  >[0]): SandboxResolution<SpecOnlySandbox> => {
    if (isDisposed())
      return {
        kind: "unavailable",
        reason: "The session has ended",
        onUnavailable: "block",
      };
    if (configurationError !== undefined)
      return {
        kind: "unavailable",
        reason: configurationError,
        onUnavailable: "block",
      };
    const session = translateSessionSandbox({
      ...inputs,
      resolveScratchDirectory: scratchDirectory,
      resolveUserTemporaryDirectory: () => undefined,
    });
    if (session.kind === "none") return session;
    const { translation, onUnavailable } = session;
    if (translation.kind === "unavailable")
      return {
        kind: "unavailable",
        reason: translation.reason,
        onUnavailable,
        report: translation.report,
      };
    return {
      kind: "active",
      spec: translation.spec,
      report: translation.report,
      prepared: { backend: "guard-exec" },
    };
  };
  return {
    resolve: (inputs) => Promise.resolve().then(() => resolve(inputs)),
    clearCaches: () => Promise.resolve(),
  };
}

/**
 * The daemon as the engine's host. The session's profile and posture live in
 * the daemon's registry, so nothing is published to a process environment.
 * The shell executor is Guard's own: an allowed shell call runs only through
 * `call.begin`'s exec ticket and guard-exec.
 */
const daemonHost: SessionHost = {
  publishActiveProfile: () => undefined,
  publishPosture: () => undefined,
  isShellExecutorOwned: () => true,
};

/**
 * What the engine sees of the harness: the session root as the working
 * directory (an operation carries no cwd), no UI and no history. ASKs go to
 * the approver the call supplies, not to this surface.
 */
function daemonSurface({
  sessionRoot,
}: {
  readonly sessionRoot: string;
}): SessionSurface {
  return {
    cwd: sessionRoot,
    interactive: false,
    signal: undefined,
    notify: () => undefined,
    setStatus: () => undefined,
    history: { entries: () => [], append: () => undefined },
  };
}

/**
 * Start a session's engine on the daemon's profile store. The session's
 * profile is the engine's startup profile, as `--guard-profile` would make
 * it, so the engine decides under the profile the daemon chose (D30); its
 * posture is the session's. Synchronous: the engine loads the store here.
 * The engine reads only the source the store verified, on every refresh: an
 * edit made outside the store fails the store, so the session's calls are
 * blocked rather than decided under the edited policy.
 *
 * A root session follows the store: a refresh after a store change
 * re-selects its profile by its root's directory globs, then the default.
 * A child session inherits the profile its parent is under when the child
 * registers, and keeps it (D30): every refresh keeps it rather than
 * re-selecting by the child's own root, and a store that no longer defines
 * it blocks the session's calls.
 */
export function startSessionEngine({
  runtimeInputs,
  profile,
  posture,
  pinnedProfile,
  stateRoot,
  store,
}: Pick<SessionState, "profile" | "posture"> & {
  /**
   * The profile a child session inherited from its parent, which every
   * refresh keeps; its `profile` too. Absent for a root session.
   */
  readonly pinnedProfile?: string | undefined;
  readonly runtimeInputs: RuntimeInputs;
  readonly stateRoot: string;
  readonly store: Pick<GuardStore, "verifiedSource" | "readPrompt">;
}): DaemonSessionEngine {
  let disposed = false;
  let scratch: string | undefined;
  const scratchDirectory = () => {
    scratch ??= fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), scratchPrefix),
    );
    return scratch;
  };
  const engine = createSessionEngine({
    runtime: runtimeInputs,
    profileConfigPath: guardLayoutFor({ stateRoot }).profilesFile,
    readProfileSource: () => store.verifiedSource().source,
    // The copy reviewed with the source that declares it: the declared path
    // is only a name, and is never opened.
    readPromptFile: store.readPrompt,
    subagentProfile: undefined,
    ...(pinnedProfile !== undefined && { pinnedProfile }),
    onSourceChange: "re-select",
    workerBinding: undefined,
    subagentPermissibleRules: undefined,
    initialPosture: posture ?? undefined,
    readStartupProfileRequest: () => profile,
    packageRoot,
    onPromptFileFailure,
    host: daemonHost,
    sandbox: specOnlySandbox({ isDisposed: () => disposed, scratchDirectory }),
  });
  return {
    engine,
    surface: daemonSurface({ sessionRoot: runtimeInputs.sessionRoot }),
    pinnedProfile,
    scratchDirectory,
    dispose: () => {
      disposed = true;
      if (scratch === undefined) return;
      // The session is already gone: a failed removal is logged, because a
      // throw here would crash the daemon.
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch (error) {
        logLifecycle({ code: scratchCleanupFailedCode, detail: String(error) });
      }
    },
  };
}
