import { builtinPolicyConfig } from "../profiles.lib";
import {
  createProfileStore,
  isUsableProfileStoreState,
  refreshProfileStore,
} from "../profileStore";
import type { parseSubagentPermissibleRules } from "../subagentScopes";
import type { WorkerProfileBinding } from "../workerProfileAuthority";
import type { RuntimeInputs } from "../core.lib/index";
import { explainRequest, type ExplainRequest } from "./explain";
import {
  emptyPathPolicyState,
  hasOwnProtoKey,
  loadStartupDirectory,
} from "../core.lib/index";
import { evaluateToolCall } from "./call";
import { gateBlockReasons } from "./constants";
import { markPermissionBlock } from "./gates";
import {
  createCallDispatch,
  type CallAdapter,
  type CallVerdict,
} from "./dispatch";
import { createProfileAdoption, createProfileRefresh } from "./profiles";
import { createSessionPosture } from "./posture";
import { createPromptSection } from "./prompt";
import { createRuleSaving } from "./ruleSaving";
import { createSandboxSession } from "./sandbox";
import { createSessionStart } from "./start";
import { currentSuggestion, type RecordedSuggestion } from "./suggestions";
import type { PreparedSandboxSummary, SandboxPort } from "./sandbox";
import type { StartupProfileRequest } from "./startupProfile";
import {
  createSessionView,
  isUserOwnedProfile,
  type SessionState,
  type UserOwnedProfileRequest,
} from "./state";
import type {
  Approver,
  GuardOperationObserver,
  PromptFileFailurePolicy,
  ReadPromptFile,
  RecordGateDecision,
  SessionHost,
  SessionSurface,
  SourceChangePolicy,
} from "./types";

/** Everything the adapter supplies; the engine reads no process state itself. */
export type SessionEngineOptions<TPrepared extends PreparedSandboxSummary> = {
  readonly runtime: RuntimeInputs;
  readonly profileConfigPath: string | undefined;
  /** Where the profile store reads its source; the file when absent (Pi). */
  readonly readProfileSource?: Parameters<
    typeof createProfileStore
  >[0]["readSource"];
  /**
   * Reads the prompt file a user's profile declares; the file at that path
   * when absent (Pi). The daemon reads the copy its store keeps, so the path
   * is only a name to it. A prompt file shipped with the package is never
   * asked for here.
   */
  readonly readPromptFile?: ReadPromptFile | undefined;
  readonly subagentProfile: string | undefined;
  /**
   * A profile a refresh re-selects before directory globs, persisted
   * choices and the default: the daemon pins a child session to the profile
   * its parent was under when the child registered (D30), and keeps it. A
   * refresh that finds it gone leaves the session in a failed
   * configuration. Absent in Pi.
   */
  readonly pinnedProfile?: string;
  /**
   * Pi keeps the active profile, so an edit or a rebase never reverts the
   * user's choice; a daemon root session has no such choice and re-selects,
   * following the store.
   */
  readonly onSourceChange: SourceChangePolicy;
  readonly workerBinding: WorkerProfileBinding | undefined;
  readonly subagentPermissibleRules: ReturnType<
    typeof parseSubagentPermissibleRules
  >;
  /** The launch posture value, parsed (and any error kept) by the engine. */
  readonly initialPosture: string | undefined;
  readonly readStartupProfileRequest: () => StartupProfileRequest;
  /** The package directory the profile prompt files resolve against. */
  readonly packageRoot: string;
  /**
   * Pi fails the section, and shows the error to its own user; the daemon
   * says the file is unavailable, because a failed request would end the
   * session, and keeps the error out of the answer.
   */
  readonly onPromptFileFailure: PromptFileFailurePolicy;
  readonly host: SessionHost;
  readonly sandbox: SandboxPort<TPrepared>;
  /**
   * Test-only ordering seam. Each member is read when it fires, never
   * captured, so the adapter may swap its listener at any time.
   */
  readonly observer?: GuardOperationObserver;
};

/**
 * One session's engine: the factories over a single `SessionState`, built in
 * the order the load-time sequence needs. The sequence runs here, once, and
 * must not be reordered: store refresh, adopt, launch-profile check,
 * startup-profile init, active profile.
 */
export function createSessionEngine<TPrepared extends PreparedSandboxSummary>({
  runtime,
  profileConfigPath,
  readProfileSource,
  readPromptFile,
  subagentProfile,
  pinnedProfile,
  onSourceChange,
  workerBinding,
  subagentPermissibleRules,
  initialPosture,
  readStartupProfileRequest,
  packageRoot,
  onPromptFileFailure,
  host,
  sandbox,
  observer = {},
}: SessionEngineOptions<TPrepared>) {
  const builtinCatalog = builtinPolicyConfig({ runtime });
  // policyConfig, subagentProfileErrorReason and activeProfile start as
  // placeholders and are assigned by the sequence below before the factory
  // returns, so nothing outside reads them first. Keep that order: if a
  // reader moved above the assignment, the undefined
  // subagentProfileErrorReason would fail open for an invalid subagent
  // profile.
  const state: SessionState = {
    rawProfileConfig: undefined,
    profileConfigRevision: undefined,
    directoryGlobDeclarations: [],
    adoptedPolicy: undefined,
    pathPolicyState: emptyPathPolicyState(),
    policyConfig: builtinCatalog,
    profileConfigErrorReason: undefined,
    humanWorkerProfile: undefined,
    subagentProfileErrorReason: undefined,
    startupProfile: undefined,
    startupProfileErrorReason: undefined,
    activeProfile: builtinCatalog.defaultProfile,
    sandboxOverride: "inherit",
    profileActivationQueue: Promise.resolve(),
    profileRefreshQueue: Promise.resolve(),
    profileRefreshesInFlight: 0,
    pendingSandboxTransition: undefined,
  };
  const posture = createSessionPosture({ initial: initialPosture, host });
  const configurationErrorReason = () =>
    state.startupProfileErrorReason ??
    state.profileConfigErrorReason ??
    state.subagentProfileErrorReason;
  const sandboxSession = createSandboxSession({
    state,
    runtime,
    host,
    subagentScopes: subagentPermissibleRules,
    configurationErrorReason,
    sandbox,
  });
  const { refreshSandboxStatus } = sandboxSession;
  const adoption = createProfileAdoption({
    state,
    runtime,
    host,
    posture,
    builtinCatalog,
    permissibleRules: subagentPermissibleRules,
    subagentProfile,
    workerBinding,
    readStartupProfileRequest,
    sandbox: {
      clearCaches: () => sandbox.clearCaches(),
      refreshStatus: refreshSandboxStatus,
    },
    configurationErrorReason,
  });

  state.policyConfig = adoption.adoptPolicyConfig({
    config: builtinCatalog,
  }).floored;
  const profileStore = createProfileStore({
    runtimeInputs: runtime,
    configPath: profileConfigPath,
    readSource: readProfileSource,
  });
  const initialProfileStoreState = refreshProfileStore({ store: profileStore });
  adoption.adoptProfileSnapshot({ state: initialProfileStoreState });
  if (!isUsableProfileStoreState({ state: initialProfileStoreState })) {
    state.profileConfigErrorReason = adoption.profileStoreFailureReason({
      state: initialProfileStoreState,
    });
  }
  const refresh = createProfileRefresh({
    state,
    runtime,
    host,
    posture,
    store: profileStore,
    subagentProfile,
    pinnedProfile,
    onSourceChange,
    workerBinding,
    sandbox: {
      clearCaches: () => sandbox.clearCaches(),
      refreshStatus: refreshSandboxStatus,
    },
    observer,
    adoption,
  });
  const ruleSaving = createRuleSaving({
    state,
    runtime,
    profileConfigPath,
    refresh,
  });

  // Establish the immutable subagent launch profile before lifecycle callbacks
  // run, so startup stays fail-closed even if the harness can begin processing an
  // initial prompt before the asynchronous session_start listener completes.
  state.subagentProfileErrorReason =
    subagentProfile && !adoption.isProfileName({ value: subagentProfile })
      ? adoption.formatInvalidSubagentProfileReason({
          profile: subagentProfile,
        })
      : undefined;
  adoption.initializeStartupProfile({});
  state.activeProfile =
    subagentProfile && adoption.isProfileName({ value: subagentProfile })
      ? subagentProfile
      : (state.startupProfile ?? state.policyConfig.defaultProfile);

  const start = createSessionStart({
    state,
    adoption,
    refresh,
    sandbox: sandboxSession,
    configurationErrorReason,
  });
  const { promptSection, isPromptFileUnavailable } = createPromptSection({
    state,
    adoption,
    refresh,
    sandbox: sandboxSession,
    sessionRoot: runtime.sessionRoot,
    packageRoot,
    readPromptFile,
    onPromptFileFailure,
    home: runtime.home,
  });

  const decideFor = createCallDispatch({
    state,
    runtime,
    posture,
    adoption,
    refresh,
    sandbox: sandboxSession,
    configurationErrorReason,
    subagentPermissibleRules,
  });

  /**
   * One tool call through the attempts loop: each attempt refreshes the
   * configuration, then decides the call. Not async, so the caller awaits
   * the loop's own promise and no hop is added.
   */
  function evaluateCall<TInput>({
    toolName,
    callId,
    surface,
    approver,
    input,
    resetInput,
    adapter,
    recordDecision,
  }: {
    readonly toolName: string;
    readonly callId: string;
    readonly surface: SessionSurface;
    readonly approver: Approver;
    /** The live input the harness will execute. */
    readonly input: TInput;
    /** Resets the executed input in place before a restarted attempt. */
    readonly resetInput: (options: { readonly snapshot: TInput }) => void;
    readonly adapter: CallAdapter;
    /** Told how each ASK was resolved, for a host that keeps a decision log. */
    readonly recordDecision: RecordGateDecision;
  }): Promise<CallVerdict> {
    let snapshot: TInput;
    // A host calling evaluateCall(...).catch() must see every failure as a
    // rejection, so neither check below may throw synchronously.
    try {
      // An own "__proto__" key survives a harness's argument validation.
      // Copying it onto the executed args would change their prototype, so a
      // tool could read a value the guard never evaluated. No legitimate tool
      // input needs one.
      if (hasOwnProtoKey({ value: input }))
        return Promise.resolve(
          markPermissionBlock({
            block: true as const,
            reason: gateBlockReasons.protoKeyInInput,
          }),
        );
      // Never re-evaluate a rewritten input. Each stale result restarts the
      // complete boundary from this immutable snapshot, including scope and
      // protected-search rewriting.
      snapshot = structuredClone(input);
    } catch (error) {
      return Promise.reject(
        error instanceof Error
          ? error
          : new Error(`Could not check the '${toolName}' input`, {
              cause: error,
            }),
      );
    }
    return evaluateToolCall({
      toolName,
      openOperation: () => approver.openOperation({ toolName, callId }),
      resetInput: () => resetInput({ snapshot }),
      refresh: () => refresh.refreshOrPreserveConfiguration({ surface }),
      configurationErrorReason,
      observer,
      decide: decideFor({
        toolName,
        surface,
        snapshot,
        adapter,
        recordDecision,
      }),
    });
  }

  /** Clears what the session showed, then the sandbox it prepared. */
  async function shutdown({
    surface,
  }: {
    readonly surface: SessionSurface;
  }): Promise<void> {
    surface.setStatus({ slot: "sandbox", text: undefined });
    surface.setStatus({ slot: "permissions", text: undefined });
    await sandbox.clearCaches();
  }

  // The host API, member by member: the functions that write the session
  // state (adoption, snapshot commits, startup init) stay engine-internal.
  return {
    view: createSessionView({ state }),
    posture,
    configurationErrorReason,
    evaluateCall,
    /**
     * Resolves the session's working directory into its path policies,
     * before any request it roots, as the policy's own paths were.
     */
    loadStartupDirectory: ({ startupCwd }: { readonly startupCwd: string }) =>
      loadStartupDirectory({ pathState: state.pathPolicyState, startupCwd }),
    start,
    shutdown,
    effectiveSandboxProfile: sandboxSession.effectiveSandboxProfile,
    resolveActiveSandbox: sandboxSession.resolveActiveSandbox,
    formatSandboxReport: sandboxSession.formatSandboxReport,
    setSandboxOverride: sandboxSession.setSandboxOverride,
    profileNames: adoption.profileNames,
    isProfileName: adoption.isProfileName,
    activePolicy: adoption.activePolicy,
    formatProfileStatus: adoption.formatProfileStatus,
    activateProfile: adoption.activateProfile,
    isUserOwnedProfile: (request: UserOwnedProfileRequest) =>
      isUserOwnedProfile({ ...request, state }),
    refreshOrPreserveConfiguration: refresh.refreshOrPreserveConfiguration,
    refreshAfterPolicyUi: refresh.refreshAfterPolicyUi,
    ruleSaving,
    explain: (request: ExplainRequest) =>
      explainRequest({
        ...request,
        state,
        adoption,
        posture,
        startupCwd: runtime.sessionRoot,
        subagentPermissibleRules,
      }),
    /** See `currentSuggestion`. */
    currentSuggestion: (request: RecordedSuggestion) =>
      currentSuggestion({
        ...request,
        state,
        startupCwd: runtime.sessionRoot,
      }),
    promptSection,
    isPromptFileUnavailable,
  };
}

/** One session's engine, as `createSessionEngine` returns it. */
export type SessionEngine<TPrepared extends PreparedSandboxSummary> =
  ReturnType<typeof createSessionEngine<TPrepared>>;
