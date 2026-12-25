import path from "node:path";
import { Value } from "typebox/value";
import { setPromptSection } from "../modules/promptSections";
import { collectSandboxDenialHints } from "../modules/sandboxDenialHints";
import { sandboxDenialHintsFor } from "../modules/ruleSets.lib/index";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { askPermissionChoices } from "../modules/profileUpdate";
import { withPermissionInteraction } from "../modules/permissionUi";
import {
  parentSessionEnvironmentVariable,
  subagentSessionEnvironmentVariable,
} from "../modules/sessionLineage";
import {
  appendDecisionRecord,
  customToolSuggestion,
  auditDecisions,
  decisionLogRetentionDays,
  dismissDecisionGroup,
  postureAuditDefaultDays,
  findRepoRoot,
  pruneDecisionLog,
  readDecisionLog,
  readDismissedGroups,
  type DecisionGroup,
  type DecisionSignal,
  type DecisionOutcome,
  type DecisionRecordInput,
  type DecisionSuggestion,
  type PermissionRequestKind,
} from "../modules/decisionLog";
import {
  parsePosture,
  postureChoiceNames,
  postureChoices,
  postureEnvironmentVariable,
  postureOff,
  type Posture,
  type PostureReader,
} from "../modules/posture";
import {
  createBashToolDefinition,
  isToolCallEventType,
  type ExtensionAPI,
  type ExtensionContext,
  type AgentToolResult,
  type ExtensionHandler,
  type BeforeAgentStartEvent,
  type BeforeAgentStartEventResult,
  type SessionShutdownEvent,
  type SessionStartEvent,
  type ToolCallEvent,
  type ToolCallEventResult,
  type ToolResultEvent,
  type ToolResultEventResult,
  type UserBashEvent,
  type UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import { Key, Text, truncateToWidth } from "@earendil-works/pi-tui";
import {
  createProfileAuthoringFlow,
  isProfileAuthoringAbort,
} from "../modules/profileAuthoringFlow";
import {
  ProfilePicker,
  type ProfilePickerItem,
} from "../modules/profilePicker.lib";
import {
  parsePolicyConfig,
  parseProfilePolicy,
  definePolicyConfig,
  extendProfile,
  composeSandboxDeclarations,
  collectPolicyRuleConflicts,
  withProtectedPathRules,
  type AskRuleCandidate,
  type CustomToolRule,
  type Decision,
  type PathContext,
  type PathRule,
  type ProfileColor,
  type PolicyConfig,
  type ProfilePolicy,
  type ResolvedProfile,
  profileTransformNames,
  type ProfilePolicyOverride,
  type ProfileTransformName,
  type ImplicitAskDecision,
  type SandboxConfigOverride,
  type ReadPathContext,
  type Rule,
  type ToolPolicy,
  type WritePathContext,
  hasReadPathContext,
} from "../modules/policyHelpers";
import {
  validateCustomProfileName,
  ProfileAuthoringValidationError,
  ProfileConfigConflictError,
  resolveProfileConfigPath,
  ProfileConfigLockTimeoutError,
  forceRemoveProfileConfigLock,
  type RawProfileConfig,
  type ProfileMutationTarget,
} from "../modules/profileConfig";
import { policyConfig as genericPolicyConfig } from "../modules/policy";
import {
  createProfileStore,
  isUsableProfileStoreState,
  profileStoreSnapshot,
  profileStoreStatus,
  refreshProfileStore,
  type ProfileStore,
  type ProfileStoreState,
} from "../modules/profileStore";
import { formatProfileColor } from "../modules/profileColors";
import {
  editProfileRuleRows,
  editRules,
  type EditableRule,
  type EditableRuleRow,
} from "../modules/profileRuleEditor";
import {
  metadataConfirmationTitle,
  metadataSectionPresentation,
  postSaveActivationFailureMessage,
} from "../modules/profileAuthoringPresentation";
import {
  isConservativelyBroadDirectoryActivation,
  summarizeSandboxSecurityExpansion,
} from "../modules/profileMetadataEditor";
import type { EffectiveSandboxAuthoring } from "../modules/profileAuthoring";
import { runProfileAuthoringWizard } from "../modules/profileAuthoringWizard";
import type { OrderedSelectionOption } from "../modules/profileOrderedSelectionEditor";
import {
  matchDirectoryGlobs,
  type DirectoryGlobDeclaration,
} from "../modules/directoryGlobs";
import { ruleSetNames, type RuleSetName } from "../modules/ruleSets.lib";
import {
  explainPiPermission,
  explainPiSubagentScope,
  piToolOperation,
} from "../modules/piToolOperations";
import { parseSubagentPermissibleRules } from "../modules/subagentScopes";
import { readRuntimePromptFile } from "../modules/profilePromptFile";
import {
  resolveStartupProfile,
  startupProfileFlag,
} from "../modules/startupProfile";
import {
  readWorkerProfileAuthority,
  writeWorkerProfileAuthority,
  type WorkerProfileBinding,
} from "../modules/workerProfileAuthority";
import {
  clearSandboxCaches,
  resolveSandbox,
  type SandboxResolution,
} from "../modules/sandbox.lib";
import {
  ansi,
  appendPolicySteering,
  decideBashCommand,
  decideCustomToolCall,
  denialReasons,
  formatBashAskMessage,
  formatCustomToolAskMessage,
  formatExplanation,
  formatSearchExclusionDenial,
  reachedPathHeading,
  readProperty,
  readStringProperty,
  decideBash,
  decideBashScope,
  decideEveryPath,
  decidePath,
  decidePathScope,
  operationPathContext,
  customToolInputCandidates,
  encodeCustomRuleGroups,
  unconstrainedPathWarning,
  createProfileAuthoringDraft,
  createProfileEditDraft,
  validateProfileAuthoringCommit,
  applyProfileAuthoringCommit,
  applyProfileRuleChanges,
  appendCustomToolRules,
  extractShellCommands,
  splitShellCommands,
  displayPath,
  loadPathPolicies,
  loadStartupDirectory,
  matchesGlobPattern,
  resolveToolPaths,
  type BashPathReferenceTrace,
  injectGrepProtectedPathGlob,
  injectRipgrepProtectedPathGlobs,
  terminalSafeText,
} from "../modules/core.lib";

export {
  parsePolicyConfig,
  parseProfilePolicy,
  definePolicyConfig,
  extendProfile,
  withProtectedPathRules,
};
export type {
  CustomToolRule,
  Decision,
  PathContext,
  PathRule,
  ProfileColor,
  PolicyConfig,
  ProfilePolicy,
  ProfilePolicyOverride,
  ReadPathContext,
  Rule,
  ToolPolicy,
  WritePathContext,
};

// ─── Types ────────────────────────────────────────────────────────────

/** Test-only observation seam for ordering assertions at the guarded boundary. */
export type GuardOperationObserver = {
  readonly onRefreshRequested?: ({
    toolName,
  }: {
    readonly toolName: string;
  }) => void;
  readonly onRefreshStarted?: ({
    toolName,
  }: {
    readonly toolName: string;
  }) => void;
  readonly onEvaluationStarted?: ({
    toolName,
  }: {
    readonly toolName: string;
  }) => void;
};

let guardOperationObserver: GuardOperationObserver | undefined;

export function setGuardOperationObserverForTesting({
  observer,
}: {
  readonly observer: GuardOperationObserver | undefined;
}): void {
  guardOperationObserver = observer;
}

type ApprovalBase = {
  approved: boolean;
  guidance?: string;
  /** The session's deny posture refused this ASK without a prompt. */
  postureDenied?: boolean;
  /** Return from the change editor to the permission choice without discarding. */
  back?: boolean;
  /** A profile-update deny already supplied its own inline steering. */
  handledRejection?: boolean;
  /** A policy refresh after a UI await invalidated this prompt's answer. */
  stale?: boolean;
  refreshFailed?: boolean;
};

type Approval =
  | (ApprovalBase & { profileUpdated?: false })
  | (ApprovalBase & {
      /** Profile rules were persisted; the caller must re-evaluate the request. */
      profileUpdated: true;
      /** Deny when any saved rule denies, otherwise allow. */
      savedDecision: "allow" | "deny";
    });

type RememberDecision = ({
  patterns,
  pathTraces,
}: {
  readonly patterns?: readonly string[];
  readonly pathTraces?: readonly BashPathReferenceTrace[];
  readonly ctx?: ExtensionContext;
}) => Promise<Approval>;
/** A rule-editor callback that can also report the rows it would open with. */
type RuleRemember = RememberDecision & {
  readonly candidates: (request: {
    readonly patterns?: readonly string[];
    readonly pathTraces?: readonly BashPathReferenceTrace[];
  }) => AskRuleCandidate[];
};
type RefreshAfterUiAwait = () => Promise<"unchanged" | "changed" | "failed">;

/** Records one gate decision; the extension binds it to the tool call. */
type RecordGateDecision = (
  decision: Pick<
    DecisionRecordInput,
    | "kind"
    | "request"
    | "suggestion"
    | "askRuleGuidance"
    | "posture"
    | "source"
    | "outcome"
  >,
) => void;

/** What the gate records about the ASK it resolves. */
type GateAudit = {
  readonly request: string;
  readonly suggestion: DecisionSuggestion;
  readonly askRuleGuidance: readonly string[];
  readonly record: RecordGateDecision;
};

/** Guidance of the ASK rules involved, once each, for the decision log. */
function askRuleGuidance({
  rules,
}: {
  readonly rules: ReadonlyArray<Pick<Rule, "guidance"> | undefined>;
}): string[] {
  return [...new Set(rules.flatMap((rule) => rule?.guidance ?? []))];
}

export { extractShellCommands, matchesGlobPattern, splitShellCommands };

const moduleDir = typeof __dirname === "string" ? __dirname : process.cwd();
const profileEntryType = "pi-guard-profile";
const sandboxEntryType = "pi-guard-sandbox";
const profileConflictReminderEntryType = "pi-guard-profile-conflict-reminder";
/** Exposes the active parent policy to subagent launchers in this Pi process. */
const activeProfileEnvKey = "PI_GUARD_ACTIVE_PROFILE";

function typedKeys(value: object): string[] {
  return Object.keys(value);
}

type SandboxOverride = "inherit" | "enabled" | "disabled";

function isSandboxOverride(value: string): value is SandboxOverride {
  return value === "inherit" || value === "enabled" || value === "disabled";
}

/** Marks every block reason pi-guard returns. */
export const PERMISSION_BLOCK_PREFIX = "[⛔️ by pi-guard] " as const;

/** The lines of Guard's system-prompt section. */
export const guardPromptLines = {
  activeProfile: ({ profile }: { readonly profile: string }) =>
    `# Active profile: ${profile}`,
  sandboxDisabled: "Bash sandboxing is disabled for this session.",
  sandboxActive: ({
    backend,
    network,
  }: {
    readonly backend: string;
    readonly network: string;
  }) =>
    `Bash commands run in a kernel sandbox (${backend}). Network is ${network}.`,
  sandboxUnavailableFallback:
    "Bash sandboxing is unavailable; this profile explicitly permits a visible unsandboxed fallback.",
  sandboxUnavailableBlocked:
    "Bash sandboxing is unavailable, so Bash commands are blocked.",
} as const;
/** Titles shown for Bash approval prompts. */
export const explicitBashPermissionTitle = "Bash permission request" as const;
export const parseErrorBashPermissionTitle =
  "Allow Bash command with parse errors?" as const;
/** A changing policy must not create an unbounded chain of stale prompts. */
const maxOperationEvaluationAttempts = 4;
type RestartOperation = {
  readonly restart: true;
  readonly block?: false;
  readonly reason?: undefined;
};
function restartOperation(): RestartOperation {
  return { restart: true };
}
function isRestartOperation(value: unknown): value is RestartOperation {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "restart") === true
  );
}

/** Mark every tool-call denial with a machine-readable, stable prefix. */
function markPermissionBlock<
  T extends { block?: boolean; reason?: string } | undefined,
>(result: T): T {
  if (
    result?.block &&
    result.reason &&
    !result.reason.startsWith(PERMISSION_BLOCK_PREFIX)
  ) {
    return {
      ...result,
      reason: `${PERMISSION_BLOCK_PREFIX}${result.reason}`,
    };
  }
  return result;
}

type GuardExtensionAPI = Omit<
  Pick<
    ExtensionAPI,
    | "registerCommand"
    | "registerShortcut"
    | "registerTool"
    | "appendEntry"
    | "getActiveTools"
    | "setActiveTools"
    | "sendUserMessage"
    | "registerFlag"
    | "getFlag"
    | "registerMessageRenderer"
    | "registerEntryRenderer"
    | "sendMessage"
  >,
  never
> & {
  on(
    event: "session_start",
    handler: ExtensionHandler<SessionStartEvent>,
  ): void;
  on(
    event: "session_shutdown",
    handler: ExtensionHandler<SessionShutdownEvent>,
  ): void;
  on(
    event: "before_agent_start",
    handler: ExtensionHandler<
      BeforeAgentStartEvent,
      BeforeAgentStartEventResult
    >,
  ): void;
  on(
    event: "user_bash",
    handler: ExtensionHandler<UserBashEvent, UserBashEventResult>,
  ): void;
  on(
    event: "tool_call",
    handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>,
  ): void;
  on(
    event: "tool_result",
    handler: ExtensionHandler<ToolResultEvent, ToolResultEventResult>,
  ): void;
  getAllTools(): Array<{ name: string; description?: string }>;
};

export default function (pi: GuardExtensionAPI) {
  pi.registerFlag(startupProfileFlag.name, startupProfileFlag.options);
  const profileConfigPath =
    process.env.PI_GUARD_PROFILE_CONFIG?.trim() || undefined;

  let rawProfileConfig: RawProfileConfig | undefined;
  let profileConfigRevision: string | undefined;
  /** Only a profile in the user's file can take saved rules. */
  const isUserOwnedProfile = ({
    profile,
  }: {
    readonly profile: string;
  }): boolean => Object.hasOwn(rawProfileConfig?.profiles ?? {}, profile);
  let directoryGlobDeclarations: readonly DirectoryGlobDeclaration[] = [];
  /**
   * Every policy takes effect through this, so its rule paths are resolved
   * through links before any request it governs (see loadPathPolicies).
   * Re-adopting the configuration already in effect (an unchanged file on
   * refresh) keeps its load-time resolutions; only a new configuration,
   * such as an edited file or a saved rule, resolves them again.
   */
  let adoptedPolicyConfig: PolicyConfig | undefined;
  const subagentPermissibleRules = parseSubagentPermissibleRules({
    value: process.env.PI_SUBAGENT_PERMISSIBLE_GLOBS,
  });
  function adoptPolicyConfig({
    config,
  }: {
    readonly config: PolicyConfig;
  }): PolicyConfig {
    if (config === adoptedPolicyConfig) return config;
    loadPathPolicies({
      policies: Object.values(config.profiles).map(({ policy }) => policy),
      scopeRules: subagentPermissibleRules ?? [],
      startupCwd: path.resolve(process.cwd()),
    });
    // Adopted only once loaded, so a load that throws is retried (and
    // throws again) on every later refresh instead of being skipped.
    adoptedPolicyConfig = config;
    return config;
  }

  let policyConfig: PolicyConfig = adoptPolicyConfig({
    config: genericPolicyConfig,
  });
  let profileConfigErrorReason: string | undefined;
  const profileStore: ProfileStore = createProfileStore({
    fallback: genericPolicyConfig,
    configPath: profileConfigPath,
  });

  function adoptProfileSnapshot({
    state,
  }: {
    readonly state: ProfileStoreState;
  }): void {
    const snapshot = profileStoreSnapshot({ state });
    if (!snapshot) return;
    // Policy, raw declarations, revision, and directory metadata are adopted
    // together from the store's single complete file snapshot.
    policyConfig = adoptPolicyConfig({ config: snapshot.config });
    rawProfileConfig = snapshot.raw;
    profileConfigRevision = snapshot.sourceRevision;
    directoryGlobDeclarations = snapshot.directoryGlobDeclarations;
    profileConfigErrorReason = undefined;
  }

  function profileStoreFailureReason({
    state,
  }: {
    readonly state: ProfileStoreState;
  }): string {
    if (state.status === profileStoreStatus.missing)
      return "pi-guard profile configuration is missing; permissions fail closed until it is restored.";
    if (state.status === profileStoreStatus.invalid)
      return `pi-guard profile configuration is invalid; permissions fail closed until it is fixed. ${state.error?.message ?? ""}`.trim();
    return "pi-guard profile configuration is unavailable; permissions fail closed.";
  }

  const initialProfileStoreState = refreshProfileStore({ store: profileStore });
  adoptProfileSnapshot({ state: initialProfileStoreState });
  if (!isUsableProfileStoreState({ state: initialProfileStoreState })) {
    profileConfigErrorReason = profileStoreFailureReason({
      state: initialProfileStoreState,
    });
  }

  type ProfileName = string;

  const profileNames = () => typedKeys(policyConfig.profiles);

  function profileForDirectory(cwd: string): ProfileName | undefined {
    return matchDirectoryGlobs(cwd, directoryGlobDeclarations)?.profile;
  }

  function isProfileName(value: string): boolean {
    return Object.hasOwn(policyConfig.profiles, value);
  }

  function activePolicy(profile: ProfileName): ProfilePolicy {
    return policyConfig.profiles[profile].policy;
  }

  // An invalid launch posture must not stop pi-guard from loading (that would
  // leave tools unguarded); currentPosture() rethrows it on every tool call.
  let postureState:
    { readonly posture: Posture | undefined } | { readonly error: Error } =
    (() => {
      try {
        return {
          posture: parsePosture({
            value: process.env[postureEnvironmentVariable],
          }),
        };
      } catch (error) {
        return {
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
    })();

  /** Bumped by every /posture change; prompts compare it to detect stale answers. */
  let postureRevision = 0;

  /** The one place an evaluation learns the session posture. */
  function currentPosture(): Posture | undefined {
    if ("error" in postureState) throw postureState.error;
    return postureState.posture;
  }

  async function showProfilePicker({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    const selected = await showPicker({
      ctx,
      title: "Select permissions profile",
      items: profileNames().map((name) => {
        const profile = activePolicy(name);
        return {
          name,
          emoji: profile.emoji,
          color: profile.color,
          description: `${name === activeProfile ? "Active. " : ""}${profile.description}`,
        };
      }),
    });

    if (selected) {
      if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
      if (!isProfileName(selected)) {
        ctx.ui.notify(`Profile '${selected}' no longer exists.`, "error");
        return;
      }
      await activateProfile({
        profile: selected,
        ctx,
        message: `Switched to profile: ${selected}`,
        humanSelection: true,
      });
    }
  }

  /** Open the shared fuzzy-search picker; resolves null when cancelled. */
  async function showPicker({
    ctx,
    title,
    items,
  }: {
    readonly ctx: ExtensionContext;
    readonly title: string;
    readonly items: readonly ProfilePickerItem[];
  }): Promise<string | null> {
    return await ctx.ui.custom<string | null>(
      (tui, theme, _keybindings, done) => {
        const picker = new ProfilePicker({
          items,
          theme,
          title,
          onSelect: done,
          onCancel: () => done(null),
        });
        return {
          get focused() {
            return picker.focused;
          },
          set focused(value: boolean) {
            picker.focused = value;
          },
          render: (width) => picker.render(width),
          invalidate: () => picker.invalidate(),
          handleInput: (data) => {
            picker.handleInput(data);
            tui.requestRender();
          },
        };
      },
    );
  }

  function formatProfileStatus(profileName: ProfileName): string {
    const profile = activePolicy(profileName);
    const color = profile.color ?? "blue";
    const emoji = profile.emoji ? `${profile.emoji} ` : "";
    return `profile: ${emoji}${formatProfileColor(color, ansi.bold(profileName))}${formatPostureStatus()}`;
  }

  function formatPostureStatus(): string {
    if ("error" in postureState) return ` · ${ansi.red("posture: invalid")}`;
    if (postureState.posture === "deny")
      return ` · ${ansi.green("posture: deny")}`;
    if (postureState.posture === "allow")
      return ` · ${ansi.red("posture: allow")}`;
    return "";
  }

  function appendProfileConflictReminder({
    ctx,
    profile,
    reason,
  }: {
    readonly ctx: ExtensionContext;
    readonly profile: ProfileName;
    readonly reason:
      "activated" | "saved" | "configuration-changed" | "session-start";
  }): void {
    if (!ctx.hasUI) return;
    const conflicts = collectPolicyRuleConflicts({ policyConfig }).filter(
      (conflict) => conflict.profileName === profile,
    );
    if (conflicts.length === 0) return;

    const revision = profileConfigRevision ?? "builtin";
    const alreadyReminded = ctx.sessionManager.getEntries().some((entry) => {
      if (
        entry.type !== "custom" ||
        entry.customType !== profileConflictReminderEntryType
      )
        return false;
      return (
        readStringProperty(entry.data, "profile") === profile &&
        readStringProperty(entry.data, "revision") === revision
      );
    });
    if (alreadyReminded) return;

    pi.appendEntry(profileConflictReminderEntryType, {
      profile,
      revision,
      reason,
      conflictCount: conflicts.length,
      timestamp: Date.now(),
    });
  }

  pi.registerEntryRenderer(
    profileConflictReminderEntryType,
    (entry, _options, theme) => {
      const profile = readStringProperty(entry.data, "profile") ?? "active";
      return new Text(
        `${theme.bold("Profile rule precedence review")}: '${profile}' has intentional-or-not rule conflicts. Run /profile-warnings to review.`,
      );
    },
  );

  function formatSandboxStatus(policy: ProfilePolicy): string | undefined {
    const sandbox = policy.sandbox;
    if (typeof sandbox !== "object") return undefined;
    return `sandbox: ${sandbox.onUnavailable === "warn" ? "unavailable" : "blocked"} 🔐`;
  }

  function formatSandboxReport(
    resolution: Extract<SandboxResolution, { kind: "active" }>,
  ): string {
    const filesystem = resolution.spec.filesystem;
    const report = resolution.report;
    const scopes = filesystem.scopeRoots.length
      ? filesystem.scopeRoots.join(", ")
      : "none";
    const coverage = [
      `uncovered=${report.uncoveredRestrictions.length}`,
      `waived=${report.waivedRestrictions.length}`,
      `untranslated-allows=${report.untranslatedAllows.length}`,
      `no-kernel-meaning=${report.noKernelMeaning.length}`,
    ].join(", ");
    const provenance = isBashToolOwned()
      ? "pi-guard bash override"
      : "bash tool ownership is not current";
    return [
      `Sandbox active for ${activeProfile}: ${resolution.prepared.backend} 🔒`,
      `network=${resolution.spec.network}`,
      `writable-roots=${filesystem.writeAllowRoots.join(", ") || "none"}`,
      `subagent-scope=${scopes}`,
      `tool=${provenance}`,
      `coverage: ${coverage}`,
    ].join("; ");
  }

  const startupCwd = path.resolve(process.cwd());
  // Capture Pi's standard local Bash implementation once; the registered
  // override delegates to it whenever sandboxing is disabled or explicitly
  // configured to fall back with a warning.
  const packageBashTool = createBashToolDefinition(startupCwd);
  const sandboxApprovals = new Map<
    ToolCallEvent["toolCallId"],
    {
      command: string;
      cwd: string;
      revision: typeof profileConfigRevision;
    } & (
      | {
          sandbox: "on";
          spec: Extract<SandboxResolution, { kind: "active" }>["spec"];
        }
      // A sandbox "off" rule decided the command (see gateBash).
      | { sandbox: "off" }
    )
  >();
  // Tool source metadata may change when Pi rebuilds its tool registry. This
  // marker survives those rebuilds and identifies this registered wrapper.
  const packageBashOwnershipMarker = "\n[pi-guard sandbox wrapper]";
  const subagentProfile = process.env.PI_SUBAGENT_PROFILE?.trim() || undefined;
  const workerId = process.env[subagentSessionEnvironmentVariable] || undefined;
  const workerBinding: WorkerProfileBinding | undefined =
    subagentProfile && workerId
      ? {
          workerId,
          launchProfile: subagentProfile,
          scope: process.env.PI_SUBAGENT_PERMISSIBLE_GLOBS ?? null,
          startupCwd,
        }
      : undefined;
  let humanWorkerProfile: ProfileName | undefined;

  // Establish the immutable subagent launch profile before lifecycle callbacks run.
  // This keeps startup fail-closed even if Pi can begin processing an initial
  // prompt before the asynchronous session_start listener has completed.
  let subagentProfileErrorReason =
    subagentProfile && !isProfileName(subagentProfile)
      ? formatInvalidSubagentProfileReason(subagentProfile)
      : undefined;
  // Never throw from the factory: Pi drops failed extensions, which would
  // remove the permission gate. Keep an immutable launch error in that gate.
  let startupProfile: ProfileName | undefined;
  let startupProfileErrorReason: string | undefined;
  function initializeStartupProfile({}: Record<never, never>): void {
    try {
      startupProfile = resolveStartupProfile({
        profile: pi.getFlag(startupProfileFlag.name),
        config: policyConfig,
        subagentProfile,
      });
      if (startupProfile && profileConfigErrorReason)
        throw new Error(profileConfigErrorReason);
    } catch (error) {
      startupProfileErrorReason =
        error instanceof Error ? error.message : String(error);
    }
  }
  initializeStartupProfile({});
  let activeProfile: ProfileName =
    subagentProfile && isProfileName(subagentProfile)
      ? subagentProfile
      : (startupProfile ?? policyConfig.defaultProfile);
  let sandboxOverride: SandboxOverride = "inherit";
  // A refresh publishes a coherent policy/profile pair before it awaits
  // sandbox lifecycle work. Serialize refreshes so another guarded operation
  // cannot evaluate while that lifecycle transition is in progress.
  let profileActivationQueue: Promise<void> = Promise.resolve();
  let profileRefreshQueue: Promise<void> = Promise.resolve();
  let profileRefreshesInFlight = 0;
  // A failed lifecycle disposal can leave the process-level sandbox manager
  // indeterminate. Keep this explicit rather than treating an unchanged
  // source revision as safe to reuse.
  let pendingSandboxTransition:
    { readonly revision: string; readonly profile: ProfileName } | undefined;
  const configurationErrorReason = () =>
    startupProfileErrorReason ??
    profileConfigErrorReason ??
    subagentProfileErrorReason;

  function effectiveSandboxProfile({
    profile,
  }: {
    readonly profile: ProfileName;
  }): ResolvedProfile {
    const resolvedProfile = policyConfig.profiles[profile];
    if (
      sandboxOverride !== "enabled" ||
      typeof resolvedProfile.policy.sandbox === "object"
    ) {
      return resolvedProfile;
    }
    // Forced sandboxing retains the resolved runtime metadata and supplies the
    // narrowest network posture when the ordinary policy opted out entirely.
    return {
      ...resolvedProfile,
      policy: {
        ...resolvedProfile.policy,
        sandbox: { network: "deny" },
      },
    };
  }

  async function resolveActiveSandbox(cwd: string): Promise<SandboxResolution> {
    if (sandboxOverride === "disabled") return { kind: "none" };
    return await resolveSandbox({
      profile: activeProfile,
      resolvedProfile: effectiveSandboxProfile({ profile: activeProfile }),
      startupCwd: cwd,
      subagentScopes: subagentPermissibleRules,
      configurationError: configurationErrorReason(),
    });
  }

  async function refreshSandboxStatus(ctx: ExtensionContext): Promise<void> {
    const resolution = await resolveActiveSandbox(ctx.cwd ?? startupCwd);

    if (resolution.kind === "none") {
      ctx.ui.setStatus("sandbox", "sandbox: ❌ off");
      return;
    }

    if (resolution.kind === "unavailable") {
      ctx.ui.setStatus(
        "sandbox",
        formatSandboxStatus(
          effectiveSandboxProfile({ profile: activeProfile }).policy,
        ),
      );
      if (ctx.hasUI) {
        ctx.ui.notify(
          resolution.reason,
          resolution.onUnavailable === "warn" ? "warning" : "error",
        );
      }
      return;
    }

    ctx.ui.setStatus("sandbox", `sandbox: ${resolution.prepared.backend} 🔐`);
  }

  function sandboxUnavailableResult(reason: string) {
    const result = {
      content: [
        { type: "text" as const, text: `Bash sandbox unavailable: ${reason}` },
      ],
      isError: true,
      structuredContent: {
        output: `Bash sandbox unavailable: ${reason}`,
        truncated: false,
        exit_code: 126,
        wall_time_seconds: 0,
      },
      details: {
        truncation: undefined,
        exitCode: 126,
        durationMs: 0,
        output: `Bash sandbox unavailable: ${reason}`,
      },
    };
    if (!isBashToolResult(result))
      throw new Error("Invalid sandbox-unavailable Bash result");
    return result;
  }

  type BashToolResult = AgentToolResult<Record<string, unknown>> & {
    structuredContent: { exit_code: number };
  };
  type BashExecutionResult = AgentToolResult<
    NonNullable<
      Awaited<ReturnType<typeof packageBashTool.execute>>["details"]
    > & { exitCode: number }
  >;

  function isBashToolResult(value: unknown): value is BashToolResult {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return false;
    const content = readProperty(value, "content");
    const details = readProperty(value, "details");
    const structured = readProperty(value, "structuredContent");
    return (
      typeof structured === "object" &&
      structured !== null &&
      packageBashTool.outputSchema !== undefined &&
      Value.Check(
        packageBashTool.outputSchema,
        readProperty(value, "structuredContent"),
      ) &&
      typeof readProperty(structured, "exit_code") === "number" &&
      Array.isArray(content) &&
      content.every(
        (item: unknown) =>
          typeof item === "object" &&
          item !== null &&
          readProperty(item, "type") === "text" &&
          typeof readProperty(item, "text") === "string",
      ) &&
      (details === undefined ||
        (typeof details === "object" &&
          details !== null &&
          !Array.isArray(details)))
    );
  }

  async function executeBashWithExitCode({
    execute,
  }: {
    readonly execute: () => Promise<unknown>;
  }): Promise<BashExecutionResult> {
    const startedAt = performance.now();
    try {
      const result = await execute();
      if (!isBashToolResult(result))
        throw new Error("Bash tool returned an invalid execution result");
      const details = result.details ?? {};
      return {
        ...result,
        details: {
          ...details,
          exitCode: result.structuredContent.exit_code,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const exitCode = /timed out|aborted/i.test(message) ? 124 : undefined;
      if (exitCode === undefined) throw error;
      const result = {
        content: [{ type: "text", text: message }],
        details: { exitCode },
        isError: true,
        structuredContent: {
          output: message,
          truncated: false,
          exit_code: exitCode,
          wall_time_seconds: (performance.now() - startedAt) / 1000,
        },
      };
      if (!isBashToolResult(result))
        throw new Error("Invalid interrupted Bash result");
      return result;
    }
  }

  /** Append advisory hints to a failed sandboxed result; never changes its outcome. */
  function withSandboxDenialHints({
    result,
    denialSignatures,
    ruleSets,
  }: {
    readonly result: BashExecutionResult;
    readonly denialSignatures: readonly RegExp[];
    readonly ruleSets: ResolvedProfile["runtime"]["ruleSets"];
  }): BashExecutionResult {
    if (result.details.exitCode === 0) return result;
    const output = result.content
      .map((item) => (item.type === "text" ? item.text : ""))
      .join("\n");
    const hints = collectSandboxDenialHints({
      output,
      denialSignatures,
      hints: sandboxDenialHintsFor({ ruleSets, runtime: piRuntimeInputs }),
    });
    if (!hints.length) return result;
    return appendBashOutput({ result, text: hints.join("\n") });
  }

  /** `result` with `text` appended to its output, after a blank line. */
  function appendBashOutput({
    result,
    text,
  }: {
    readonly result: BashExecutionResult;
    readonly text: string;
  }): BashExecutionResult {
    const appendix = `\n\n${text}`;
    const structured = result.structuredContent;
    if (
      typeof structured !== "object" ||
      structured === null ||
      Array.isArray(structured)
    )
      throw new Error("Bash result has no structured output");
    const priorOutput = readProperty(structured, "output");
    if (typeof priorOutput !== "string")
      throw new Error("Bash result has no structured output");
    const appended = {
      ...result,
      content: [...result.content, { type: "text" as const, text: appendix }],
      structuredContent: { ...structured, output: `${priorOutput}${appendix}` },
    };
    if (!isBashToolResult(appended))
      throw new Error("Invalid Bash result after appending output");
    return appended;
  }

  function isBashToolOwned(): boolean {
    const bashTool = pi.getAllTools().find((tool) => tool.name === "bash");
    return bashTool?.description?.endsWith(packageBashOwnershipMarker) ?? false;
  }

  function ensureBashToolOwnership(): void {
    if (!isBashToolOwned()) {
      throw new Error(
        "pi-guard' bash override no longer owns the effective bash tool; sandboxed execution is blocked",
      );
    }
  }

  function activateProfile({
    profile,
    ctx,
    message,
    humanSelection = false,
  }: {
    readonly profile: ProfileName;
    readonly ctx: ExtensionContext;
    readonly message?: string;
    readonly humanSelection?: boolean;
  }): Promise<void> {
    if (subagentProfile && profile !== subagentProfile && !humanSelection)
      return Promise.reject(
        new Error(
          `Cannot switch to '${profile}': PI_SUBAGENT_PROFILE '${subagentProfile}' is authoritative.`,
        ),
      );
    const activation = profileActivationQueue.then(async () => {
      if (subagentProfile && humanSelection) {
        const errorReason = configurationErrorReason();
        if (errorReason) throw new Error(errorReason);
        if (!ctx.hasUI)
          throw new Error(
            "Worker profile selection requires a human UI command or picker.",
          );
        if (!workerBinding)
          throw new Error(
            `Worker profile selection requires ${subagentSessionEnvironmentVariable}.`,
          );
        writeWorkerProfileAuthority({ binding: workerBinding, profile });
        humanWorkerProfile = profile;
      }
      activeProfile = profile;
      // Subagent launchers inherit this process environment; update it with
      // the committed profile before rebuilding its sandbox state.
      process.env[activeProfileEnvKey] = activeProfile;
      await clearSandboxCaches();
      pi.appendEntry(profileEntryType, { profile, timestamp: Date.now() });
      await refreshSandboxStatus(ctx);
      ctx.ui.setStatus("permissions", formatProfileStatus(activeProfile));
      appendProfileConflictReminder({
        ctx,
        profile: activeProfile,
        reason: "activated",
      });
      if (message) ctx.ui.notify(message, "info");
    });
    profileActivationQueue = activation.catch(() => undefined);
    return activation;
  }

  function formatInvalidSubagentProfileReason(profile: string): string {
    return `Invalid PI_SUBAGENT_PROFILE '${profile}'. Available: ${profileNames().join(", ")}

The permissions gate remains loaded and will fail closed until the profile is corrected.`;
  }

  function persistedSessionProfile({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): ProfileName | undefined {
    let persisted: ProfileName | undefined;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== profileEntryType)
        continue;
      const profile = readStringProperty(entry.data, "profile");
      if (profile) persisted = profile;
    }
    return persisted;
  }

  function restoreActiveProfile(ctx: ExtensionContext): void {
    activeProfile = policyConfig.defaultProfile;
    sandboxOverride = "inherit";
    subagentProfileErrorReason = undefined;

    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom") continue;

      if (entry.customType === profileEntryType) {
        const profile = readStringProperty(entry.data, "profile");
        if (profile && isProfileName(profile)) {
          activeProfile = profile;
        }
      }

      if (entry.customType === sandboxEntryType) {
        const override = readStringProperty(entry.data, "override");
        if (override && isSandboxOverride(override)) {
          sandboxOverride = override;
        }
      }
    }

    // Directory selections are intentionally stronger than the persisted
    // session choice: opening or resuming a session in a configured directory
    // must get that directory's policy.
    const directoryProfile = profileForDirectory(startupCwd);
    if (directoryProfile) activeProfile = directoryProfile;

    // Ordinary session history cannot override a worker launch. A separately
    // validated human worker choice is restored by the configuration refresh.
    if (subagentProfile) {
      if (!isProfileName(subagentProfile)) {
        subagentProfileErrorReason =
          formatInvalidSubagentProfileReason(subagentProfile);
        return;
      }
      activeProfile = humanWorkerProfile ?? subagentProfile;
    }
  }

  function enterFailedConfiguration({
    ctx,
    reason,
    pendingTransition,
    notify = true,
  }: {
    readonly ctx: ExtensionContext;
    readonly reason: string;
    readonly pendingTransition?: {
      readonly revision: string;
      readonly profile: ProfileName;
    };
    readonly notify?: boolean;
  }): void {
    // Publish fail-closed state before adopting the generic policy or any
    // best-effort cleanup can await or reject: adopting loads its path rules,
    // which throws for a home `~` cannot expand under. No guarded caller may
    // observe a newly adopted policy paired with a lifecycle whose
    // disposal/initialization did not complete.
    profileConfigErrorReason = reason;
    pendingSandboxTransition = pendingTransition;
    ctx.ui.setStatus("sandbox", "sandbox: blocked (invalid permissions)");
    ctx.ui.setStatus("permissions", "invalid-permissions");
    policyConfig = adoptPolicyConfig({ config: genericPolicyConfig });
    rawProfileConfig = undefined;
    profileConfigRevision = undefined;
    directoryGlobDeclarations = [];
    activeProfile = genericPolicyConfig.defaultProfile;
    delete process.env[activeProfileEnvKey];
    if (notify && ctx.hasUI) ctx.ui.notify(reason, "error");
  }

  async function adoptFailedConfiguration({
    ctx,
    state,
  }: {
    readonly ctx: ExtensionContext;
    readonly state: ProfileStoreState;
  }): Promise<void> {
    enterFailedConfiguration({
      ctx,
      reason: profileStoreFailureReason({ state }),
    });
    // Validation failures must not turn the typed fail-closed result into a
    // rejected handler merely because stale sandbox cleanup also failed.
    try {
      await clearSandboxCaches();
    } catch {
      // The configuration state above is already fail closed.
    }
  }

  type RefreshSelectionIntent =
    | { readonly kind: "preserve-current" }
    | { readonly kind: "startup"; readonly intended: ProfileName }
    | {
        readonly kind: "post-save";
        readonly intended: ProfileName;
        readonly message: (profile: ProfileName) => string;
      };
  type RefreshProfileResult =
    | {
        readonly kind: "adopted";
        readonly profile: ProfileName;
        readonly changed: boolean;
      }
    | { readonly kind: "failed" };

  /**
   * Queue a refresh so adoption and its sandbox-cache transition are one
   * coherent operation from the perspective of guarded callers.
   */
  function refreshProfileIfChanged({
    ctx,
    selectionIntent,
  }: {
    readonly ctx: ExtensionContext;
    readonly selectionIntent: RefreshSelectionIntent;
  }): Promise<RefreshProfileResult> {
    // Calls that were already waiting behind a failed transition fail with it;
    // only an operation that begins after that queue drains may attempt the
    // explicit recovery transition.
    const allowPendingRecovery = profileRefreshesInFlight === 0;
    profileRefreshesInFlight++;
    const refresh = profileRefreshQueue.then(
      () =>
        refreshProfileIfChangedLocked({
          ctx,
          selectionIntent,
          allowPendingRecovery,
        }),
      () =>
        refreshProfileIfChangedLocked({
          ctx,
          selectionIntent,
          allowPendingRecovery,
        }),
    );
    profileRefreshQueue = refresh.then(
      () => undefined,
      () => undefined,
    );
    void refresh.then(
      () => {
        profileRefreshesInFlight--;
      },
      () => {
        profileRefreshesInFlight--;
      },
    );
    return refresh;
  }

  /** Refresh and atomically adopt one complete persisted policy snapshot. */
  async function refreshProfileIfChangedLocked({
    ctx,
    selectionIntent,
    allowPendingRecovery,
  }: {
    readonly ctx: ExtensionContext;
    readonly selectionIntent: RefreshSelectionIntent;
    readonly allowPendingRecovery: boolean;
  }): Promise<RefreshProfileResult> {
    guardOperationObserver?.onRefreshStarted?.({ toolName: "profile-refresh" });
    if (pendingSandboxTransition && !allowPendingRecovery)
      return { kind: "failed" };
    const previousRevision = profileConfigRevision;
    const previousProfile = activeProfile;
    const state = refreshProfileStore({ store: profileStore });
    const snapshot = profileStoreSnapshot({ state });
    if (!snapshot) {
      await adoptFailedConfiguration({ ctx, state });
      return { kind: "failed" };
    }

    // Resolve and validate authority using exactly this snapshot. No second
    // load occurs between selection and adoption, so revision N's selection
    // can never be combined with revision N+1's policy or declarations.
    if (
      subagentProfile &&
      !Object.hasOwn(snapshot.config.profiles, subagentProfile)
    ) {
      subagentProfileErrorReason =
        formatInvalidSubagentProfileReason(subagentProfile);
      await adoptFailedConfiguration({
        ctx,
        state: {
          status: profileStoreStatus.invalid,
          error: new Error(subagentProfileErrorReason),
        },
      });
      return { kind: "failed" };
    }
    try {
      humanWorkerProfile = workerBinding
        ? readWorkerProfileAuthority({ binding: workerBinding })
        : undefined;
    } catch (error) {
      await adoptFailedConfiguration({
        ctx,
        state: {
          status: profileStoreStatus.invalid,
          error: error instanceof Error ? error : new Error(String(error)),
        },
      });
      return { kind: "failed" };
    }
    // Only a validated human choice for this exact worker can supersede its
    // launch selection. Ordinary session entries never carry that authority.
    const selected =
      humanWorkerProfile ??
      (selectionIntent.kind === "post-save" ||
      selectionIntent.kind === "startup"
        ? (subagentProfile ?? selectionIntent.intended)
        : pendingSandboxTransition?.revision === snapshot.sourceRevision &&
            Object.hasOwn(
              snapshot.config.profiles,
              pendingSandboxTransition.profile,
            )
          ? pendingSandboxTransition.profile
          : state.status === profileStoreStatus.unchanged
            ? activeProfile
            : (subagentProfile ??
              // An edited source (including a rebase or another instance's
              // save) must not silently revert an adopted selection to the
              // directory profile; re-resolve only when it was removed.
              (previousRevision !== undefined &&
              Object.hasOwn(snapshot.config.profiles, activeProfile)
                ? activeProfile
                : undefined) ??
              matchDirectoryGlobs(
                startupCwd,
                snapshot.directoryGlobDeclarations,
              )?.profile ??
              persistedSessionProfile({ ctx }) ??
              snapshot.config.defaultProfile));
    if (!Object.hasOwn(snapshot.config.profiles, selected)) {
      await adoptFailedConfiguration({
        ctx,
        state: {
          status: profileStoreStatus.invalid,
          error: new Error(
            `Selected pi-guard profile '${selected}' no longer exists.`,
          ),
        },
      });
      return { kind: "failed" };
    }

    // Commit all configuration-derived state from the same snapshot before
    // publishing the selected profile to child-process environment.
    policyConfig = adoptPolicyConfig({ config: snapshot.config });
    rawProfileConfig = snapshot.raw;
    profileConfigRevision = snapshot.sourceRevision;
    directoryGlobDeclarations = snapshot.directoryGlobDeclarations;
    activeProfile = selected;
    process.env[activeProfileEnvKey] = activeProfile;
    profileConfigErrorReason = undefined;
    subagentProfileErrorReason = undefined;

    const changed =
      previousProfile !== activeProfile ||
      previousRevision !== profileConfigRevision;
    const needsLifecycleTransition =
      changed || pendingSandboxTransition !== undefined;
    try {
      if (needsLifecycleTransition) {
        await clearSandboxCaches();
        await refreshSandboxStatus(ctx);
        ctx.ui.setStatus("permissions", formatProfileStatus(activeProfile));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      enterFailedConfiguration({
        ctx,
        reason: message,
        pendingTransition: {
          revision: snapshot.sourceRevision,
          profile: selected,
        },
        notify: false,
      });
      return { kind: "failed" };
    }
    pendingSandboxTransition = undefined;
    if (selectionIntent.kind === "post-save") {
      pi.appendEntry(profileEntryType, {
        profile: activeProfile,
        timestamp: Date.now(),
      });
      appendProfileConflictReminder({
        ctx,
        profile: activeProfile,
        reason: "saved",
      });
      ctx.ui.notify(selectionIntent.message(activeProfile), "info");
    }
    return { kind: "adopted", profile: activeProfile, changed };
  }

  async function refreshOrPreserveConfiguration({
    ctx,
    selectionIntent,
  }: {
    readonly ctx: ExtensionContext;
    readonly selectionIntent?: RefreshSelectionIntent;
  }): Promise<boolean> {
    const intent: RefreshSelectionIntent = selectionIntent ?? {
      kind: "preserve-current",
    };
    const previousRevision = profileConfigRevision;
    const result = await refreshProfileIfChanged({
      ctx,
      selectionIntent: intent,
    });
    if (
      result.kind === "adopted" &&
      intent.kind === "preserve-current" &&
      previousRevision !== undefined &&
      result.changed
    ) {
      appendProfileConflictReminder({
        ctx,
        profile: result.profile,
        reason: "configuration-changed",
      });
    }
    return result.kind === "adopted";
  }

  async function refreshAfterPolicyUi({
    ctx,
    revision,
    profile,
    evaluatedPostureRevision,
  }: {
    readonly ctx: ExtensionContext;
    readonly revision: string | undefined;
    readonly profile: ProfileName;
    /** postureRevision when the evaluation or editor began. */
    readonly evaluatedPostureRevision: number;
  }): Promise<"unchanged" | "changed" | "failed"> {
    if (
      (
        await refreshProfileIfChanged({
          ctx,
          selectionIntent: { kind: "preserve-current" },
        })
      ).kind === "failed"
    )
      return "failed";
    return revision === profileConfigRevision &&
      profile === activeProfile &&
      evaluatedPostureRevision === postureRevision
      ? "unchanged"
      : "changed";
  }

  pi.on("session_start", async (event, ctx) => {
    // The session's working directory roots the Bash gate's relative rules;
    // resolve it before any request, as the policy's own paths were.
    loadStartupDirectory({ startupCwd: ctx.cwd ?? startupCwd });
    reportedDecisionLogFailures.clear();
    withDecisionLog({
      ctx,
      action: "prune",
      run: () => pruneDecisionLog({ now: new Date() }),
    });
    // The CLI may publish parsed flag values only after extension factories
    // finish. Read again at its awaited, pre-prompt lifecycle boundary.
    if (event.reason === "startup") initializeStartupProfile({});
    restoreActiveProfile(ctx);
    // A CLI override belongs only to this process's initial startup, including
    // an explicitly resumed session. Reload/new/resume/fork lifecycle events
    // retain normal directory/session selection and must not re-pin the flag.
    const initialSelection =
      event.reason === "startup" && !configurationErrorReason()
        ? startupProfile
        : undefined;
    if (initialSelection) activeProfile = initialSelection;
    if (startupProfileErrorReason) {
      ctx.ui.setStatus("permissions", "invalid-permissions");
      throw new Error(startupProfileErrorReason);
    }
    if (
      !(await refreshOrPreserveConfiguration({
        ctx,
        selectionIntent: initialSelection
          ? { kind: "startup", intended: initialSelection }
          : undefined,
      }))
    )
      return;
    if (initialSelection) {
      pi.appendEntry(profileEntryType, {
        profile: activeProfile,
        timestamp: Date.now(),
      });
    }

    const errorReason = configurationErrorReason();
    if (errorReason) {
      ctx.ui.setStatus("permissions", "invalid-permissions");
      if (ctx.hasUI) {
        ctx.ui.notify(errorReason, "error");
      }
      return;
    }

    await refreshSandboxStatus(ctx);
    ctx.ui.setStatus("permissions", formatProfileStatus(activeProfile));
    if (
      event.reason === "new" ||
      (event.reason === "startup" &&
        ctx.sessionManager.getEntries().length === 0)
    ) {
      appendProfileConflictReminder({
        ctx,
        profile: activeProfile,
        reason: "session-start",
      });
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    ctx.ui.setStatus("sandbox", undefined);
    ctx.ui.setStatus("permissions", undefined);
    await clearSandboxCaches();
  });

  const shippedRuleSetDescriptions: Readonly<Record<RuleSetName, string>> = {
    "ruleset:shell": "Standard shell command policy.",
    "ruleset:git": "Git inspection and mutation policy.",
    "ruleset:packageManagers": "Package manager command policy.",
    "ruleset:deps-mutations-guard": "Deny dependency mutations.",
    "ruleset:deps-mutations-allow": "Allow dependency mutations.",
    "ruleset:shell-guards": "Guard destructive shell operations.",
    "ruleset:path-guards": "Default read, write, and protected-path policy.",
    "ruleset:harness-config-ask":
      "Ask before writes to workspace harness configuration.",
    "ruleset:read-only-shell": "Read-only shell commands.",
    "ruleset:read-only-path": "Read-only filesystem paths.",
    "ruleset:git-commit": "Permit Git commits.",
    "ruleset:git-refs": "Permit Git reference changes.",
    "ruleset:go-runtime-commands":
      "Permit Go test/build commands and Go toolchain runtime state.",
    "ruleset:typescript-node-test":
      "Permit TypeScript and Node package-script test commands.",
    "ruleset:rust-test": "Permit Rust build and test commands.",
    "ruleset:rust-dep-management":
      "Permit Rust toolchain mutations and tool installation runtime state.",
    "ruleset:xcode-development":
      "Permit Xcode build/test and common simulator commands with scoped runtime state and CoreSimulator IPC.",
    "ruleset:maestro-deps":
      "Permit sandbox writes to Maestro's dependency cache and macOS logs without preapproving commands.",
    "ruleset:vitest":
      "Permit exact Vitest commands and its scoped Vite runtime directory.",
    "ruleset:docs-write": "Permit documentation writes.",
    "ruleset:test-write-protection": "Protect test files from writes.",
    "ruleset:codemode":
      "Allow the outer codemode call; each tool it runs is authorized separately.",
    "ruleset:subagents":
      "Allow subagent launch, messaging, and questions between agents.",
    "ruleset:subagents-off": "Deny subagent tools to disable subagents.",
  };

  const transformDescriptions = {
    "transform:deny-asks": "Turn every ask decision into deny.",
    "transform:allow-asks": "Turn every ask decision into allow.",
    "transform:ask-all": "Turn every allow decision into ask.",
    "transform:deny-all": "Turn every allow and ask decision into deny.",
  } as const satisfies Record<ProfileTransformName, string>;

  function compositionOptions({
    editingProfile,
  }: {
    readonly editingProfile?: string;
  }): readonly OrderedSelectionOption<string>[] {
    const profiles = profileNames()
      .filter((name) => name !== editingProfile)
      .map((name) => {
        const profile = activePolicy(name);
        return {
          value: name,
          description: profile.description ?? "Permissions profile.",
          emoji: profile.emoji ?? "🧩",
        };
      });
    const shipped = ruleSetNames().map((name) => ({
      value: name,
      description: shippedRuleSetDescriptions[name],
      emoji: "🧩",
    }));
    const custom = Object.keys(rawProfileConfig?.rulesets ?? {}).map(
      (name) => ({
        value: `customruleset:${name}`,
        description: `Custom rule set: ${name}`,
        emoji: "🧩",
      }),
    );
    return [...profiles, ...shipped, ...custom];
  }

  function transformOptions(): readonly OrderedSelectionOption<ProfileTransformName>[] {
    return profileTransformNames.map((value) => ({
      value,
      description: transformDescriptions[value],
      emoji: "🔀",
    }));
  }

  function compositionSandboxBaseline({
    composition,
  }: {
    readonly composition: readonly string[];
  }): EffectiveSandboxAuthoring | SandboxConfigOverride {
    let sandbox: SandboxConfigOverride | false | undefined;
    for (const name of composition) {
      const candidate = isProfileName(name)
        ? activePolicy(name).sandbox
        : undefined;
      sandbox = composeSandboxDeclarations(sandbox, candidate);
    }
    return sandbox;
  }

  async function runProfileAuthoringCommand({
    mode,
    ctx,
  }: {
    readonly mode: "create" | "edit";
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
    if (!ctx.hasUI) {
      ctx.ui.notify(
        `/profile-${mode === "create" ? "add" : "edit"} requires an interactive UI`,
        "error",
      );
      return;
    }
    const editableDefinition =
      mode === "edit" ? rawProfileConfig?.profiles[activeProfile] : undefined;
    if (mode === "edit" && editableDefinition === undefined) {
      ctx.ui.notify(
        `/profile-edit can only edit the active user-owned profile ('${activeProfile}' is not editable).`,
        "error",
      );
      return;
    }
    const initial =
      mode === "edit" && editableDefinition !== undefined
        ? createProfileEditDraft({
            name: activeProfile,
            definition: editableDefinition,
          })
        : createProfileAuthoringDraft({
            activeProfile,
            startupCwd,
            existingNames: new Set(
              Object.keys(rawProfileConfig?.profiles ?? {}),
            ),
          });
    const existingDirectories = editableDefinition?.directoryGlobs ?? [];
    // This revision is advanced after a conflict. The next explicit submit
    // therefore validates and commits the retained draft against the snapshot
    // the user is reviewing, rather than being permanently doomed by the
    // revision that opened the wizard.
    let authoringRevision = profileConfigRevision;
    const flow = createProfileAuthoringFlow({ ctx });
    try {
      await runProfileAuthoringWizard({
        ctx,
        flow,
        initial,
        startupCwd,
        compositionOptions: compositionOptions({
          editingProfile: mode === "edit" ? activeProfile : undefined,
        }),
        transformOptions: transformOptions(),
        resolvedParentSandbox: compositionSandboxBaseline,
        validateName: ({ name }) => {
          try {
            validateCustomProfileName({
              name,
              existingNames: new Set(
                Object.keys(rawProfileConfig?.profiles ?? {}),
              ),
              currentName: mode === "edit" ? activeProfile : undefined,
            });
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
          return undefined;
        },
        submit: async ({ draft }) => {
          if (
            draft.mode === "edit" &&
            (subagentProfile === draft.originalName ||
              humanWorkerProfile === draft.originalName) &&
            draft.name !== draft.originalName
          )
            return {
              status: "invalid",
              issues: [
                {
                  section: "general",
                  code: "invalid-name",
                  message:
                    humanWorkerProfile === draft.originalName
                      ? `Cannot rename '${draft.originalName}': saved human worker profile selection still selects it. Select another worker profile before renaming.`
                      : `Cannot rename '${draft.originalName}': authoritative PI_SUBAGENT_PROFILE still selects it. Update the parent or launcher and restart first.`,
                },
              ],
            };
          try {
            const prepared = validateProfileAuthoringCommit({
              fallback: genericPolicyConfig,
              configPath: profileConfigPath,
              expectedRevision: authoringRevision,
              draft,
            });
            const candidate =
              prepared.resolvedConfig.profiles[prepared.profile];
            if (!candidate)
              throw new Error(
                `Profile '${prepared.profile}' was prepared but could not be resolved.`,
              );
            const security = summarizeSandboxSecurityExpansion({
              current: activePolicy(activeProfile).sandbox,
              candidate: candidate.policy.sandbox,
            });
            if (security.unsafe) {
              const confirmed = await flow.confirm({
                title: metadataConfirmationTitle({ kind: "sandbox" }),
                message: security.warnings.join("\n"),
              });
              if (isProfileAuthoringAbort(confirmed))
                return { status: "retry" };
              if (!confirmed) return { status: "retry" };
            }
            const candidateDirectories = draft.definition.directoryGlobs ?? [];
            const broad =
              draft.mode === "create"
                ? candidateDirectories.length > 0
                : isConservativelyBroadDirectoryActivation({
                    candidate: candidateDirectories,
                    existing: existingDirectories,
                  });
            if (broad) {
              const confirmed = await flow.confirm({
                title: metadataConfirmationTitle({
                  kind: "directoryGlobs",
                }),
                message:
                  draft.mode === "create"
                    ? `This profile can activate automatically for the configured ${metadataSectionPresentation.directoryGlobs.label}.`
                    : `${metadataSectionPresentation.directoryGlobs.label} activation is broader than its existing declaration.`,
              });
              if (isProfileAuthoringAbort(confirmed))
                return { status: "retry" };
              if (!confirmed) return { status: "retry" };
            }
            if (flow.signal.aborted) return { status: "retry" };
            try {
              applyProfileAuthoringCommit({
                fallback: genericPolicyConfig,
                configPath: profileConfigPath,
                expectedRevision: authoringRevision,
                draft,
              });
            } catch (error) {
              if (!(error instanceof ProfileConfigLockTimeoutError))
                throw error;
              const confirmed = await flow.confirm({
                title: "Force write profile?",
                message: `The profile save is blocked by ${error.lockPath}. Force write compares the timed-out lock first, but a concurrent release and replacement can still cause it to delete a successor lock. A live save may still commit after this action and may later release a successor lock. Force write is an emergency destructive action, not safe serialization. The save will reload and revalidate the revision you reviewed, so it will not overwrite a revision conflict.`,
              });
              if (isProfileAuthoringAbort(confirmed) || !confirmed)
                return { status: "retry" };
              const result = forceRemoveProfileConfigLock({
                configPath: error.configPath,
                observedLockIdentity: error.observedLockIdentity,
              });
              if (result !== "removed") {
                ctx.ui.notify(
                  result === "already-released"
                    ? "The blocking lock was already released; retry the save normally."
                    : "The blocking lock changed; it was not removed. Retry normally.",
                  "info",
                );
                return { status: "retry" };
              }
              // Reacquire normally and prepare from a fresh source. In particular,
              // retain the reviewed revision rather than bypassing conflict checks.
              applyProfileAuthoringCommit({
                fallback: genericPolicyConfig,
                configPath: profileConfigPath,
                expectedRevision: authoringRevision,
                draft,
              });
            }
            try {
              if (
                !(await refreshOrPreserveConfiguration({
                  ctx,
                  selectionIntent: {
                    kind: "post-save",
                    intended: draft.name,
                    message: (profile) =>
                      `${draft.mode === "create" ? "Created and activated" : "Updated"} profile: ${profile}`,
                  },
                }))
              )
                throw new Error(configurationErrorReason());
            } catch (error) {
              ctx.ui.notify(
                postSaveActivationFailureMessage({
                  profile: draft.name,
                  error,
                }),
                "error",
              );
            }
            return { status: "saved" };
          } catch (error) {
            if (error instanceof ProfileConfigConflictError) {
              if (await refreshOrPreserveConfiguration({ ctx })) {
                // Keep the user's draft, but make the next overview/submit a
                // review of the newly adopted source generation.
                authoringRevision = profileConfigRevision;
              }
              return { status: "retry" };
            }
            if (error instanceof ProfileAuthoringValidationError)
              return { status: "invalid", issues: error.issues };
            throw error;
          }
        },
      });
    } finally {
      flow.dispose();
    }
  }

  type PendingRuleChangeDraft =
    | {
        kind: "bash";
        pattern: string;
        replacePattern?: string;
        requestedValue?: string;
        matchedRule?: string;
        matchedPattern?: string;
      }
    | {
        kind: "read" | "write";
        pathMatch?: Extract<
          AskRuleCandidate,
          { kind: "read" | "write" }
        >["pathMatch"];
        pattern: string;
        contexts?: readonly PathContext[];
        replacePattern?: string;
        requestedValue?: string;
        source?: string;
        matchedRule?: string;
        matchedPattern?: string;
      };

  async function rememberDecisions({
    drafts,
    ctx,
  }: {
    readonly drafts: ReadonlyArray<{
      readonly draft: PendingRuleChangeDraft;
      readonly decision: "allow" | "deny";
      readonly guidance?: string;
    }>;
    readonly ctx: ExtensionContext;
  }): Promise<boolean> {
    const profile = activeProfile;
    try {
      // Persistent decisions may change only the active user-owned source
      // profile. Authoritative built-ins and composed profiles cannot create
      // ineffective children which would immediately lose profile selection.
      const userOwned = isUserOwnedProfile({ profile });
      if (!userOwned) {
        ctx.ui.notify(
          `Cannot save a permission decision: active profile '${profile}' is not user-owned. Switch to or edit a user-owned profile first.`,
          "error",
        );
        return false;
      }
      const target: ProfileMutationTarget = { mode: "update", profile };

      // The active user-owned profile and its rules are one mutation, so a
      // failed write cannot leave a partial durable permission update behind.
      applyProfileRuleChanges({
        fallback: genericPolicyConfig,
        configPath: profileConfigPath,
        expectedRevision: profileConfigRevision,
        target,
        changes: drafts.map(({ draft, decision, guidance }) => {
          const common = {
            pattern: draft.pattern,
            replacePattern: draft.replacePattern,
            decision,
            guidance,
          };
          if (draft.kind === "bash") return { ...common, kind: draft.kind };
          if (draft.kind === "read")
            return {
              ...common,
              kind: draft.kind,
              contexts: draft.contexts,
              pathMatch: draft.pathMatch,
            };
          if (draft.pathMatch !== undefined)
            throw new Error(
              "Write permission changes cannot specify a read-path match mode.",
            );
          return { ...common, kind: draft.kind, contexts: draft.contexts };
        }),
      });
      const effectCounts = new Map<string, number>();
      for (const { draft, decision } of drafts) {
        const layer =
          draft.kind === "bash"
            ? "Bash"
            : draft.kind === "read"
              ? "read-path"
              : "write-path";
        const effect = `${layer} ${decision}`;
        effectCounts.set(effect, (effectCounts.get(effect) ?? 0) + 1);
      }
      const effects = [...effectCounts]
        .map(([effect, count]) => `${count} ${effect}`)
        .join(", ");
      if (
        !(await refreshOrPreserveConfiguration({
          ctx,
          selectionIntent: {
            kind: "post-save",
            intended: profile,
            message: (selectedProfile) =>
              `Saved ${effects} to ${selectedProfile}.`,
          },
        }))
      )
        return false;
      return true;
    } catch (error) {
      if (error instanceof ProfileConfigConflictError)
        await refreshOrPreserveConfiguration({ ctx });
      ctx.ui.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
      return false;
    }
  }

  /** Decision-log failures already shown in this session, by message. */
  const reportedDecisionLogFailures = new Set<string>();

  /**
   * The log only feeds `/posture-audit`; it never decides a request. A failure
   * to record or prune skips that work (nothing is written to an unsafe
   * location) and warns once per distinct problem, instead of blocking.
   */
  function withDecisionLog({
    ctx,
    action,
    run,
  }: {
    readonly ctx: ExtensionContext;
    /** What was skipped, for the warning. */
    readonly action: keyof typeof decisionLogActions;
    readonly run: () => void;
  }): void {
    try {
      run();
    } catch (error) {
      const message = `${decisionLogMessages.skipped({ action })} ${error instanceof Error ? error.message : String(error)}`;
      if (reportedDecisionLogFailures.has(message)) return;
      reportedDecisionLogFailures.add(message);
      ctx.ui.notify(
        terminalSafeText({
          text: `${message}\nPermission decisions still apply; /posture-audit will miss them until this is fixed.`,
        }),
        "warning",
      );
    }
  }

  /** Bind decision-log records to one tool call in this session. */
  function gateDecisionRecorder({
    ctx,
    toolCallId,
    toolName,
  }: {
    readonly ctx: ExtensionContext;
    readonly toolCallId: string;
    readonly toolName: string;
  }): RecordGateDecision {
    return (decision) =>
      withDecisionLog({
        ctx,
        action: "record",
        run: () => {
          const cwd = ctx.cwd ?? startupCwd;
          appendDecisionRecord({
            record: {
              ...decision,
              sessionId: ctx.sessionManager.getSessionId(),
              sessionFile: ctx.sessionManager.getSessionFile() ?? null,
              entryId: ctx.sessionManager.getLeafId(),
              toolCallId,
              parentSessionId:
                process.env[parentSessionEnvironmentVariable] || null,
              cwd,
              startupCwd,
              repoRoot: findRepoRoot({ cwd }),
              profile: activeProfile,
              toolName,
            },
          });
        },
      });
  }

  /** The rule rows an ASK prompt opens with, before the user edits them. */
  function askRuleCandidates({
    draft,
    patterns,
    pathTraces: traces,
  }: {
    readonly draft: PendingRuleChangeDraft;
    readonly patterns: readonly string[] | undefined;
    readonly pathTraces: readonly BashPathReferenceTrace[];
  }): AskRuleCandidate[] {
    const candidates: AskRuleCandidate[] = [];
    const seen = new Set<string>();
    // Enforcement evaluates ordinary path policy before command policy, so
    // retain that same stable ordering in the combined change set.
    for (const trace of traces) {
      if (trace.decision !== "ask") continue;
      const identity = `${trace.kind}\0${trace.context}\0${trace.path}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      candidates.push({
        kind: trace.kind,
        context: trace.context,
        requestedValue: trace.path,
        initialPattern: displayPath(trace.path, startupCwd),
        currentDecision: "ask",
        ...matchedPathRuleFields({ rule: trace.pathMatches[0]?.item }),
        source: { tool: "bash", role: `${trace.context} path reference` },
      });
    }
    for (const pattern of patterns ??
      (draft.kind === "bash" ? [draft.pattern] : [])) {
      const identity = `bash\0${pattern}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      candidates.push({
        kind: "bash",
        requestedValue: pattern,
        initialPattern: pattern,
        currentDecision: "ask",
      });
    }
    if (candidates.length === 0) {
      const kind = draft.kind;
      candidates.push(
        kind === "bash"
          ? {
              kind,
              requestedValue: draft.requestedValue ?? draft.pattern,
              initialPattern: draft.pattern,
              currentDecision: "ask",
              matchedRule: draft.matchedRule,
              matchedPattern: draft.matchedPattern,
            }
          : {
              kind,
              pathMatch: draft.pathMatch,
              context:
                draft.contexts?.[0] ?? (kind === "read" ? "read" : "write"),
              requestedValue: draft.requestedValue ?? draft.pattern,
              initialPattern: draft.pattern,
              currentDecision: "ask",
              matchedRule: draft.matchedRule,
              matchedPattern: draft.matchedPattern,
              source: { tool: draft.source ?? kind },
            },
      );
    }
    return candidates;
  }

  function rememberRule({
    draft,
    ctx,
    pathTraces = [],
  }: {
    readonly draft: PendingRuleChangeDraft;
    readonly ctx: ExtensionContext;
    readonly pathTraces?: readonly BashPathReferenceTrace[];
  }): RuleRemember {
    const candidates: RuleRemember["candidates"] = ({
      patterns,
      pathTraces: suppliedPathTraces,
    }) =>
      askRuleCandidates({
        draft,
        patterns,
        pathTraces: suppliedPathTraces ?? pathTraces,
      });
    return Object.assign(
      rememberAskCandidates({ ctx, candidates, initialDecision: "allow" }),
      { candidates },
    );
  }

  /** Open the ASK rule editor for candidates and save what the user keeps. */
  function rememberAskCandidates({
    ctx: originalContext,
    candidates: candidatesFor,
    initialDecision,
  }: {
    readonly ctx: ExtensionContext;
    readonly candidates: RuleRemember["candidates"];
    /** The decision each request row opens with. */
    readonly initialDecision: "allow" | "deny";
  }): RememberDecision {
    let retainedRows: EditableRuleRow[] | undefined;
    let pruneRetainedOnNextInvocation = false;
    return async ({ patterns, pathTraces, ctx = originalContext }) => {
      const candidates = candidatesFor({ patterns, pathTraces });
      const candidateIdentity = (candidate: AskRuleCandidate): string =>
        `${candidate.kind}\0${candidate.kind === "bash" ? "" : candidate.context}\0${candidate.requestedValue}\0${candidate.kind === "bash" ? "" : (candidate.pathMatch ?? "glob")}`;
      const rows: EditableRuleRow[] = candidates.map((candidate, index) => ({
        id: `ask-rule-${index}`,
        kind: candidate.kind,
        pattern: candidate.initialPattern,
        pathMatch: candidate.kind === "bash" ? undefined : candidate.pathMatch,
        decision: initialDecision,
        contexts: candidate.kind === "bash" ? undefined : [candidate.context],
        request: candidate,
        origin: "request",
      }));
      if (retainedRows && pruneRetainedOnNextInvocation) {
        retainedRows = rows.map((row) => {
          const retained = retainedRows?.find(
            (prior) =>
              prior.request &&
              row.request &&
              candidateIdentity(prior.request) ===
                candidateIdentity(row.request),
          );
          return retained ? { ...retained, request: row.request } : row;
        });
        pruneRetainedOnNextInvocation = false;
      }
      const session = await runPolicyEditorSession({
        ctx,
        edit: () =>
          editProfileRuleRows({
            ctx,
            options: {
              mode: "ask",
              title: `Resolve ASK · ${rows.length} profile change${rows.length === 1 ? "" : "s"}`,
              rows: retainedRows ?? rows,
              allowAddRemove: true,
              defaultKind: rows[0]?.kind,
              defaultDecision: "deny",
            },
          }),
      });
      if (session.status === "stale") {
        // This callback can survive the outer operation restart. Do not let
        // an edit derived from the old revision reappear if the replacement
        // policy also evaluates this operation to ASK.
        retainedRows = undefined;
        pruneRetainedOnNextInvocation = false;
      }
      if (session.status !== "edited") return session.approval;
      const edited = session.edited;
      retainedRows = edited.rows;
      if (edited.action === "back") return { approved: false, back: true };
      const selected = edited.rows.filter(
        (row) =>
          row.kind !== "protected" &&
          row.decision !== "skip" &&
          (row.pathMatch === undefined ? row.pattern.trim() : row.pattern)
            .length > 0,
      );
      if (selected.length === 0) return { approved: false, back: true };
      const saved = await rememberDecisions({
        drafts: selected.map((row) => ({
          draft: pendingDraftFromEditableRow({ row }),
          decision: row.decision === "deny" ? "deny" : "allow",
          guidance: row.guidance,
        })),
        ctx,
      });
      if (!saved)
        return {
          approved: false,
          stale: true,
          // A failed post-save activation must block this request, not restart
          // it and implicitly recover before queued work observes the failure.
          refreshFailed: configurationErrorReason() !== undefined,
        };
      // A post-save re-check must rebuild from enforcement's remaining ASK
      // candidates. Preserve edits only for request rows explicitly skipped;
      // resolved and additional rows must not leak into the next prompt.
      retainedRows = edited.rows.filter(
        (row) => row.request && row.decision === "skip",
      );
      pruneRetainedOnNextInvocation = true;
      return {
        approved: selected.every((row) => row.decision === "allow"),
        profileUpdated: true,
        handledRejection: selected.some((row) => row.decision === "deny"),
        savedDecision: selected.some((row) => row.decision === "deny")
          ? "deny"
          : "allow",
      };
    };
  }

  function pendingDraftFromEditableRow({
    row,
  }: {
    readonly row: EditableRuleRow;
  }): PendingRuleChangeDraft {
    const replacePattern =
      row.origin === "request"
        ? (row.request?.matchedPattern ?? row.request?.initialPattern)
        : undefined;
    if (row.kind === "bash")
      return { kind: "bash", pattern: row.pattern, replacePattern };
    if (row.kind === "read" || row.kind === "write") {
      return {
        kind: row.kind,
        pattern: row.pattern,
        contexts: row.contexts,
        pathMatch: row.pathMatch,
        replacePattern,
      };
    }
    throw new Error("A protected path rule cannot be persisted from an ASK.");
  }

  /**
   * Save rule(s) for a custom-tool ASK through the shared rule editor. Saving
   * appends to the active user-owned profile and is never approval: the
   * caller re-evaluates the captured request against the saved policy.
   */
  function rememberCustomToolRules({
    toolName,
    input,
    ctx: originalContext,
    initialDecision,
  }: {
    readonly toolName: string;
    /** The immutable tool input captured at the tool-call boundary. */
    readonly input: unknown;
    readonly ctx: ExtensionContext;
    /** The decision the prefilled request row opens with. */
    readonly initialDecision: "allow" | "deny";
  }): RememberDecision {
    // Request rows the author skipped survive one committed save, so the
    // re-evaluated prompt reopens with them instead of re-deriving them.
    let retainedRows: readonly EditableRule[] | undefined;
    return async ({ ctx = originalContext }) => {
      const { candidates, unconstrainedPaths } = customToolInputCandidates({
        input,
      });
      const session = await runPolicyEditorSession({
        ctx,
        edit: () =>
          editRules({
            ctx,
            options: {
              mode: "ask",
              title: `Resolve ASK · ${toolName}`,
              lockedToolName: toolName,
              requestWarnings: [
                ...candidates.flatMap(
                  (candidate) => candidate.rawGlobWarning ?? [],
                ),
                ...unconstrainedPaths.map((inputPath) =>
                  unconstrainedPathWarning({ inputPath }),
                ),
              ],
              // An opaque request prefills nothing; a catch-all is authored only
              // deliberately, and then needs the separate confirmation below.
              rows:
                retainedRows ??
                (candidates.length === 0
                  ? []
                  : [
                      {
                        id: "request-custom",
                        origin: "request",
                        rule: {
                          toolName,
                          inputs: candidates.map((candidate) => ({
                            inputPath: candidate.inputPath,
                            matcher: {
                              kind: "glob",
                              pattern: candidate.initialPattern,
                            },
                          })),
                          decision: initialDecision,
                        },
                      },
                    ]),
            },
          }),
      });
      if (session.approval?.stale) retainedRows = undefined;
      if (session.status !== "edited") return session.approval;
      const { edited, revision, profile } = session;
      if (edited.action !== "save") return { approved: false, back: true };
      const serialized = encodeCustomRuleGroups({ rows: edited.rows });
      const serializedTools = Object.keys(serialized);
      // The editor locks the tool name, so every durable row serializes under it.
      if (serializedTools.some((name) => name !== toolName))
        throw new Error(
          `The ${toolName} rule editor returned rules for ${serializedTools.join(", ")}`,
        );
      const rules = serialized[toolName] ?? [];
      if (rules.length === 0) return { approved: false, back: true };
      if (rules.some((rule) => rule.match === undefined)) {
        const confirmed = await ctx.ui.confirm(
          "Save broad custom-tool rule?",
          `This creates a catch-all rule for ${terminalSafeText({ text: toolName })} with no input clauses. It can apply to every ${terminalSafeText({ text: toolName })} request. Save it only if that broad effect is deliberate.`,
        );
        const afterConfirm = await refreshAfterPolicyUi({
          ctx,
          revision,
          profile,
          evaluatedPostureRevision: session.postureRevision,
        });
        if (afterConfirm !== "unchanged") {
          retainedRows = undefined;
          return {
            approved: false,
            stale: true,
            refreshFailed: afterConfirm === "failed",
          };
        }
        if (!confirmed) {
          retainedRows = edited.rows;
          return { approved: false, back: true };
        }
      }
      const outcome = appendCustomToolRules({
        fallback: genericPolicyConfig,
        configPath: resolveProfileConfigPath({ configPath: profileConfigPath }),
        expectedRevision: revision,
        profile,
        toolName,
        rules,
      });
      if (outcome.status === "stale") {
        retainedRows = undefined;
        await refreshOrPreserveConfiguration({ ctx });
        ctx.ui.notify(
          "Profile changed before the custom-tool rules were saved; nothing was written.",
          "warning",
        );
        return { approved: false, stale: true };
      }
      if (outcome.status !== "committed") {
        // Nothing was written; return to the picker so Allow once and Reject
        // remain available for this request.
        ctx.ui.notify(
          `Custom-tool rules were not saved: ${outcome.status === "rejected" ? outcome.reason : outcome.error.message}`,
          "error",
        );
        return { approved: false, back: true };
      }
      const skipped = edited.rows.filter(
        (row) => row.origin === "request" && row.rule.decision === "skip",
      );
      retainedRows = skipped.length > 0 ? skipped : undefined;
      const saved = await refreshOrPreserveConfiguration({
        ctx,
        selectionIntent: {
          kind: "post-save",
          intended: profile,
          message: (selectedProfile) =>
            `Saved ${rules.length} ${toolName} rule${rules.length === 1 ? "" : "s"} to ${selectedProfile}.`,
        },
      });
      if (!saved) return { approved: false, stale: true, refreshFailed: true };
      return {
        approved: false,
        profileUpdated: true,
        savedDecision: rules.some((rule) => rule.decision === "deny")
          ? "deny"
          : "allow",
      };
    };
  }

  /**
   * Bracket an ASK rule editor with the checks every save from it needs: the
   * policy is unchanged before and after the editor, and the active profile is
   * user-owned with a revision to write against. Callers keep their own save
   * step, because a Bash/path save approves while a custom save re-evaluates.
   */
  async function runPolicyEditorSession<Edited>({
    ctx,
    edit,
  }: {
    readonly ctx: ExtensionContext;
    readonly edit: () => Promise<Edited>;
  }): Promise<
    | {
        readonly status: "edited";
        readonly edited: Edited;
        readonly revision: string;
        readonly profile: ProfileName;
        readonly postureRevision: number;
        readonly approval?: never;
      }
    | {
        /** Stale before the editor opened, or the profile is not writable. */
        readonly status: "unavailable";
        readonly approval: Approval;
      }
    | { readonly status: "stale"; readonly approval: Approval }
  > {
    const revision = profileConfigRevision;
    const profile = activeProfile;
    const editorPostureRevision = postureRevision;
    const refresh = () =>
      refreshAfterPolicyUi({
        ctx,
        revision,
        profile,
        evaluatedPostureRevision: editorPostureRevision,
      });
    const beforeEditor = await refresh();
    if (beforeEditor !== "unchanged")
      return {
        status: "unavailable",
        approval: {
          approved: false,
          stale: true,
          refreshFailed: beforeEditor === "failed",
        },
      };
    if (!isUserOwnedProfile({ profile })) {
      ctx.ui.notify(
        `Cannot save a permission decision: active profile '${profile}' is not user-owned. Switch to a user-owned profile first.`,
        "error",
      );
      return {
        status: "unavailable",
        approval: { approved: false, handledRejection: true },
      };
    }
    // A user-owned profile was read from a file, so it has a revision.
    if (revision === undefined)
      throw new Error("A user-owned profile has no configuration revision");
    const edited = await edit();
    const afterEditor = await refresh();
    if (afterEditor !== "unchanged") {
      ctx.ui.notify(
        "Profile was updated while the rule editor was open; stale edits were discarded.",
        "warning",
      );
      return {
        status: "stale",
        approval: {
          approved: false,
          stale: true,
          refreshFailed: afterEditor === "failed",
        },
      };
    }
    return {
      status: "edited",
      edited,
      revision,
      profile,
      postureRevision: editorPostureRevision,
    };
  }

  pi.registerCommand("profile-warnings", {
    description: "Show detailed profile rule conflicts",
    handler: async (_args, ctx) => {
      if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
      const conflicts = collectPolicyRuleConflicts({ policyConfig });
      if (conflicts.length === 0) {
        ctx.ui.notify("No profile rule conflicts found.", "info");
        return;
      }
      ctx.ui.notify(
        conflicts.map((conflict) => `• ${conflict.message}`).join("\n"),
        "warning",
      );
    },
  });

  async function createProfile({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    await runProfileAuthoringCommand({ mode: "create", ctx });
  }

  pi.registerCommand("profile-add", {
    description: "Create and activate a custom permissions profile",
    handler: async (_args, ctx) => await createProfile({ ctx }),
  });
  pi.registerCommand("profile-edit", {
    description: "Edit raw declarations on the active custom profile",
    handler: async (_args, ctx) =>
      await runProfileAuthoringCommand({ mode: "edit", ctx }),
  });

  pi.registerCommand("profile-select", {
    description: "Show or switch the active permissions profile",
    getArgumentCompletions: (prefix) =>
      profileNames()
        .filter((profile) => profile.startsWith(prefix))
        .map((profile) => ({
          value: profile,
          label: profile,
          description: profile === activeProfile ? "active" : undefined,
        })),
    handler: async (args, ctx) => {
      if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
      const requested = args.trim();

      if (!requested) {
        await showProfilePicker({ ctx });
        return;
      }

      if (!isProfileName(requested)) {
        ctx.ui.notify(
          `Unknown profile '${requested}'. Available: ${profileNames().join(", ")}`,
          "error",
        );
        return;
      }

      await activateProfile({
        profile: requested,
        ctx,
        message: `Switched to profile: ${requested}`,
        humanSelection: true,
      });
    },
  });

  // Ctrl+G opens Pi's external editor, Ctrl+Shift+G navigates fullscreen
  // transcript search results, and Ctrl+Shift+P cycles models. Alt+G remains
  // available where the terminal reports Option as Meta; Ctrl+Shift+I is the
  // macOS-safe fallback that leaves Pi's defaults intact.
  const showProfiles = async (ctx: ExtensionContext): Promise<void> => {
    if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
    await showProfilePicker({ ctx });
  };
  for (const shortcut of [Key.alt("g"), "ctrl+shift+i"] as const) {
    pi.registerShortcut(shortcut, {
      description: "Search and switch permissions profiles",
      handler: showProfiles,
    });
  }

  pi.registerShortcut("ctrl+shift+a", {
    description: "Create and activate a custom permissions profile",
    handler: async (ctx) => await createProfile({ ctx }),
  });

  const readOnlyProfileName = "builtin:read-only";
  async function enableReadOnly({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
    if (!policyConfig.profiles[readOnlyProfileName]) {
      ctx.ui.notify("No 'builtin:read-only' profile is configured", "error");
      return;
    }
    await activateProfile({
      profile: readOnlyProfileName,
      ctx,
      message: "Read-only profile enabled",
    });
  }

  pi.registerCommand("read-only", {
    description: "Switch to the read-only permissions profile",
    handler: async (_args, ctx) => await enableReadOnly({ ctx }),
  });

  async function setSandboxOverride({
    override,
    ctx,
    message,
  }: {
    readonly override: SandboxOverride;
    readonly ctx: ExtensionContext;
    readonly message: string;
  }): Promise<void> {
    sandboxOverride = override;
    pi.appendEntry(sandboxEntryType, { override, timestamp: Date.now() });
    await clearSandboxCaches();
    await refreshSandboxStatus(ctx);
    ctx.ui.notify(message, "info");
  }

  async function changeSandboxOverride({
    ctx,
    override,
  }: {
    readonly ctx: ExtensionContext;
    readonly override: SandboxOverride;
  }): Promise<void> {
    if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
    await setSandboxOverride({
      override,
      ctx,
      message: sandboxOverrideOperations[override].message,
    });
  }

  async function showSandboxStatus({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
    const resolution = await resolveActiveSandbox(ctx.cwd ?? startupCwd);

    if (resolution.kind === "none") {
      ctx.ui.notify(`Sandbox: off for ${activeProfile}.`, "info");
      return;
    }

    if (resolution.kind === "unavailable") {
      ctx.ui.notify(
        `Sandbox unavailable for ${activeProfile}: ${resolution.reason}`,
        resolution.onUnavailable === "warn" ? "warning" : "error",
      );
      return;
    }

    ctx.ui.notify(formatSandboxReport(resolution), "info");
  }

  const sandboxOverrideOperations = {
    inherit: {
      description: "Use the active profile's Bash sandbox configuration",
      message: "Bash sandboxing now follows the active profile 🔐",
    },
    disabled: {
      description: "Disable Bash sandboxing for this session",
      message: "Bash sandboxing disabled ❌",
    },
    enabled: {
      description: "Force a no-network Bash sandbox for this session",
      message: "Bash sandboxing forced on with network denied 🔐",
    },
  } as const satisfies Record<
    SandboxOverride,
    { readonly description: string; readonly message: string }
  >;

  pi.registerCommand("sandbox-on", {
    description: sandboxOverrideOperations.inherit.description,
    handler: async (_args, ctx) =>
      await changeSandboxOverride({ ctx, override: "inherit" }),
  });
  pi.registerCommand("sandbox-off", {
    description: sandboxOverrideOperations.disabled.description,
    handler: async (_args, ctx) =>
      await changeSandboxOverride({ ctx, override: "disabled" }),
  });
  pi.registerCommand("sandbox-on-force", {
    description: sandboxOverrideOperations.enabled.description,
    handler: async (_args, ctx) =>
      await changeSandboxOverride({ ctx, override: "enabled" }),
  });
  /** Apply a posture spelling; returns false after reporting an invalid one. */
  function setPosture({
    value,
    ctx,
  }: {
    readonly value: string;
    readonly ctx: ExtensionContext;
  }): boolean {
    try {
      const posture = parsePosture({ value });
      postureState = { posture };
      postureRevision += 1;
      // Subagent launchers forward this variable to child sessions.
      if (posture === undefined) delete process.env[postureEnvironmentVariable];
      else process.env[postureEnvironmentVariable] = posture;
    } catch (error) {
      ctx.ui.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
      return false;
    }
    ctx.ui.setStatus("permissions", formatProfileStatus(activeProfile));
    return true;
  }

  function notifyPostureStatus({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): void {
    ctx.ui.notify(
      "error" in postureState
        ? postureState.error.message
        : postureState.posture === undefined
          ? "No posture: permission requests left after profile composition prompt."
          : `Posture: ${postureState.posture}. Permission requests left after profile composition resolve to ${postureState.posture} without prompting.`,
      "info",
    );
  }

  /** The same fuzzy picker as /profile-select, listing every posture choice. */
  async function showPosturePicker({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    if (!ctx.hasUI) {
      notifyPostureStatus({ ctx });
      return;
    }
    const active =
      "error" in postureState
        ? undefined
        : (postureState.posture ?? postureOff);
    const selected = await showPicker({
      ctx,
      title: "Select session posture",
      items: postureChoiceNames.map((name) => ({
        name,
        ...postureChoices[name],
        description: `${name === active ? "Active. " : ""}${postureChoices[name].description}`,
      })),
    });
    if (selected && setPosture({ value: selected, ctx }))
      notifyPostureStatus({ ctx });
  }

  pi.registerCommand("posture", {
    description: `Show or set how remaining permission requests resolve: ${postureChoiceNames.join(", ")}`,
    getArgumentCompletions: (prefix: string) =>
      postureChoiceNames
        .filter((name) => name.startsWith(prefix.trim()))
        .map((name) => ({
          value: name,
          label: name,
          description: postureChoices[name].description,
        })),
    handler: async (args, ctx) => {
      const requested = args.trim();
      if (requested === "") {
        await showPosturePicker({ ctx });
        return;
      }
      if (setPosture({ value: requested, ctx })) notifyPostureStatus({ ctx });
    },
  });
  pi.registerShortcut("ctrl+shift+o", {
    description: "Search and switch the session posture",
    handler: async (ctx) => await showPosturePicker({ ctx }),
  });

  /** One line naming what a decision group would save. */
  function decisionGroupSummary({
    group,
  }: {
    readonly group: DecisionGroup;
  }): string {
    const { suggestion } = group;
    const rule =
      suggestion.kind === "custom"
        ? `${suggestion.toolName} ${JSON.stringify(suggestion.input) ?? ""}`
        : suggestion.candidates
            .map(
              (candidate) =>
                `${candidate.kind === "bash" ? "bash" : `${candidate.kind}/${candidate.context}`} ${candidate.initialPattern}`,
            )
            .join(" · ");
    return terminalSafeText({ text: rule });
  }

  const decisionSignalEmoji = {
    reviewed: "✅",
    unreviewed: "❔",
    conflicting: "⚠️",
  } as const satisfies Record<DecisionSignal, string>;

  function decisionGroupDescription({
    group,
  }: {
    readonly group: DecisionGroup;
  }): string {
    const outcomes = Object.entries(group.outcomes)
      .map(([outcome, count]) => `${count} ${outcome}`)
      .join(", ");
    return terminalSafeText({
      text: `${group.signal} · ${group.records.length}× (${outcomes}) · ${group.sessions} session${group.sessions === 1 ? "" : "s"} · profile ${group.profile} · last ${group.records[0]?.time.slice(0, 10) ?? ""}`,
    });
  }

  /**
   * A group's suggestion rebuilt against the policy of the profile it was
   * recorded under, as this session would enforce it: rows that no longer
   * ask are dropped, and matched rules come only from the current policy,
   * never from the record. Undefined when nothing in the group still asks.
   */
  function currentSuggestion({
    group,
  }: {
    readonly group: DecisionGroup;
  }): DecisionGroup["suggestion"] | undefined {
    const { suggestion } = group;
    if (!isProfileName(group.profile)) {
      // The profile is gone, so saving is blocked; show the recorded rows
      // without their stale matched rules.
      return suggestion.kind === "custom"
        ? suggestion
        : {
            kind: "rules",
            candidates: suggestion.candidates.map((candidate) =>
              withoutMatchedRule({ candidate }),
            ),
          };
    }
    const policy = activePolicy(group.profile);
    // Where the newest request ran; directory-scoped rules depend on it.
    const { cwd } = group.records[0];
    if (suggestion.kind === "custom") {
      const decided = decideCustomToolCall({
        toolName: suggestion.toolName,
        input: suggestion.input,
        policy,
        // Only rules count: the runtime fallback is not something to save.
        implicitAskDecision: "ask",
        cwd,
        startupCwd,
      });
      return decided.kind === "ask" && decided.askPaths.length === 0
        ? suggestion
        : undefined;
    }
    const candidates = suggestion.candidates.flatMap(
      (candidate): AskRuleCandidate[] => {
        if (candidate.kind === "bash")
          return decideBashCommand({
            command: candidate.requestedValue,
            policy,
            location: { cwd, startupCwd },
          }) === "ask"
            ? // A live Bash row's pattern is its request; never trust a
              // recorded pattern that differs from what was re-checked.
              [
                {
                  ...withoutMatchedRule({ candidate }),
                  initialPattern: candidate.requestedValue,
                },
              ]
            : [];
        const decision = decidePath({
          policy,
          context: candidate.context,
          path: candidate.requestedValue,
          startupCwd,
        });
        if (decision.decision !== "ask") return [];
        return [
          {
            ...candidate,
            requestedValue: decision.decidedPath,
            initialPattern: displayPath(decision.decidedPath, startupCwd),
            ...matchedPathRuleFields({
              rule: decision.trace?.pathMatches[0]?.item,
            }),
          },
        ];
      },
    );
    return candidates.length === 0 ? undefined : { kind: "rules", candidates };
  }

  /** Open the rule editor for a group; true when a rule was saved. */
  async function saveFromDecisionGroup({
    ctx,
    group,
  }: {
    readonly ctx: ExtensionContext;
    readonly group: DecisionGroup;
  }): Promise<boolean> {
    const { suggestion } = group;
    // The requests came from the agent; allow is the default only when the
    // user approved every one of them at a prompt.
    const initialDecision =
      group.signal === "reviewed" && group.denied === 0 ? "allow" : "deny";
    const remember =
      suggestion.kind === "custom"
        ? rememberCustomToolRules({
            toolName: suggestion.toolName,
            input: suggestion.input,
            ctx,
            initialDecision,
          })
        : rememberAskCandidates({
            ctx,
            candidates: () => suggestion.candidates,
            initialDecision,
          });
    const approval = await remember({ ctx });
    if (approval.stale)
      ctx.ui.notify(
        "The profile changed while the editor was open; nothing was saved. Open the suggestion again.",
        "warning",
      );
    return approval.profileUpdated === true;
  }

  /** Review one decision group: save a rule, show requests, or dismiss it. */
  async function reviewDecisionGroup({
    ctx,
    group,
  }: {
    readonly ctx: ExtensionContext;
    readonly group: DecisionGroup;
  }): Promise<void> {
    // The active profile can change while a picker is open.
    const saveBlocker = (): string | undefined =>
      group.profile !== activeProfile
        ? postureAuditMessages.recordedUnderOtherProfile({
            profile: group.profile,
          })
        : !isUserOwnedProfile({ profile: activeProfile })
          ? postureAuditMessages.notUserOwned({ profile: activeProfile })
          : undefined;
    for (;;) {
      const action = await showPicker({
        ctx,
        title: `${decisionSignalEmoji[group.signal]} ${decisionGroupSummary({ group })}`,
        items: [
          {
            name: "save rule",
            description:
              saveBlocker() ??
              "Open the rule editor with this suggestion. Choose allow or deny, add guidance, and save.",
          },
          {
            name: "show requests",
            description: `List the ${Math.min(group.records.length, 5)} most recent requests.`,
          },
          {
            name: "dismiss",
            description: "Hide this suggestion from future audits.",
          },
        ],
      });
      if (action === null) return;
      if (action === "show requests") {
        ctx.ui.notify(
          group.records
            .slice(0, 5)
            .map((record) =>
              terminalSafeText({
                text: [
                  `${record.time} ${record.source}→${record.outcome} · ${record.toolName} · profile ${record.profile}`,
                  `  session ${record.sessionId}${record.parentSessionId === null ? "" : ` (subagent of ${record.parentSessionId})`}`,
                  `  in ${record.cwd}${record.repoRoot === null ? "" : ` (repository ${record.repoRoot})`}`,
                  `  ${record.request}`,
                  ...(record.askRuleGuidance.length > 0
                    ? [`  guidance: ${record.askRuleGuidance.join(" | ")}`]
                    : []),
                ].join("\n"),
              }),
            )
            .join("\n"),
          "info",
        );
        continue;
      }
      if (action === "dismiss") {
        dismissDecisionGroup({ key: group.key });
        return;
      }
      const blocker = saveBlocker();
      if (blocker) {
        ctx.ui.notify(blocker, "warning");
        continue;
      }
      // The audit re-checks every group against the saved policy, so a
      // group the save resolved disappears and a partial save keeps the rest.
      if (await saveFromDecisionGroup({ ctx, group })) return;
    }
  }

  async function runPostureAudit({
    ctx,
    days,
  }: {
    readonly ctx: ExtensionContext;
    readonly days: number;
  }): Promise<void> {
    const now = new Date();
    pruneDecisionLog({ now });
    const log = readDecisionLog({ now, days });
    if (log.problems.length > 0)
      ctx.ui.notify(
        terminalSafeText({
          text: postureAuditMessages.unreadable({ problems: log.problems }),
        }),
        "warning",
      );
    if (log.truncatedFiles.length > 0)
      ctx.ui.notify(
        postureAuditMessages.truncated({ files: log.truncatedFiles.length }),
        "warning",
      );
    for (;;) {
      const audit = auditDecisions({
        records: log.records,
        dismissed: readDismissedGroups(),
      });
      const groups = audit.groups.flatMap((group) => {
        const suggestion = currentSuggestion({ group });
        return suggestion === undefined ? [] : [{ ...group, suggestion }];
      });
      const footer = postureAuditMessages.footer({
        unsuggestable: audit.unsuggestable.length,
        resolved: audit.groups.length - groups.length,
        dismissed: audit.dismissedCount,
      });
      if (groups.length === 0) {
        ctx.ui.notify(
          postureAuditMessages.nothingToReview({ days, footer }),
          "info",
        );
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify(
          [
            ...groups.map(
              (group) =>
                `${decisionSignalEmoji[group.signal]} ${decisionGroupSummary({ group })} — ${decisionGroupDescription({ group })}`,
            ),
            footer,
          ].join("\n"),
          "info",
        );
        return;
      }
      const names = groups.map(
        (group, index) => `${index + 1}. ${decisionGroupSummary({ group })}`,
      );
      const selected = await showPicker({
        ctx,
        title: `Posture audit · last ${days} day${days === 1 ? "" : "s"} · ${footer}`,
        items: groups.map((group, index) => ({
          name: names[index],
          emoji: decisionSignalEmoji[group.signal],
          description: decisionGroupDescription({ group }),
        })),
      });
      if (selected === null) return;
      const group = groups[names.indexOf(selected)];
      if (!group) throw new Error(`Unknown posture audit item: ${selected}`);
      await reviewDecisionGroup({ ctx, group });
    }
  }

  pi.registerCommand("posture-audit", {
    description: `Review recorded permission decisions and save rules from them: /posture-audit [days, default ${postureAuditDefaultDays}]`,
    handler: async (args, ctx) => {
      const requested = args.trim();
      const days =
        requested === "" ? postureAuditDefaultDays : Number(requested);
      if (
        !Number.isInteger(days) ||
        days < 1 ||
        days > decisionLogRetentionDays
      ) {
        ctx.ui.notify(
          `Days must be a whole number from 1 to ${decisionLogRetentionDays}: ${terminalSafeText({ text: requested })}`,
          "error",
        );
        return;
      }
      await runPostureAudit({ ctx, days });
    },
  });

  pi.registerCommand("sandbox", {
    description: "Show the active sandbox posture",
    handler: async (_args, ctx) => await showSandboxStatus({ ctx }),
  });

  pi.registerTool({
    ...packageBashTool,
    description: `${packageBashTool.description}${packageBashOwnershipMarker}`,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const approval = sandboxApprovals.get(toolCallId);
      sandboxApprovals.delete(toolCallId);
      if (!(await refreshOrPreserveConfiguration({ ctx }))) {
        return sandboxUnavailableResult(
          configurationErrorReason() ?? "Invalid permissions",
        );
      }
      if (approval?.sandbox === "off") {
        if (
          approval.command !== params.command ||
          approval.cwd !== (ctx.cwd ?? startupCwd) ||
          approval.revision !== profileConfigRevision
        )
          return sandboxUnavailableResult(
            "Unsandboxed Bash approval changed before execution. Re-evaluate the request.",
          );
        return appendBashOutput({
          result: await executeBashWithExitCode({
            execute: () =>
              createBashToolDefinition(approval.cwd).execute(
                toolCallId,
                params,
                signal,
                onUpdate,
                ctx,
              ),
          }),
          text: unsandboxedBashNotice,
        });
      }
      const { ruleSets } = effectiveSandboxProfile({
        profile: activeProfile,
      }).runtime;
      const resolution = await resolveActiveSandbox(ctx.cwd ?? startupCwd);

      if (
        approval &&
        (resolution.kind !== "active" ||
          approval.command !== params.command ||
          approval.cwd !== (ctx.cwd ?? startupCwd) ||
          approval.revision !== profileConfigRevision ||
          JSON.stringify(approval.spec) !== JSON.stringify(resolution.spec))
      ) {
        return sandboxUnavailableResult(
          "Bash sandbox approval changed before execution; local fallback is forbidden. Re-evaluate the request.",
        );
      }

      if (resolution.kind === "none") {
        return await executeBashWithExitCode({
          execute: () =>
            createBashToolDefinition(ctx.cwd ?? startupCwd).execute(
              toolCallId,
              params,
              signal,
              onUpdate,
              ctx,
            ),
        });
      }

      if (resolution.kind === "unavailable") {
        if (resolution.onUnavailable === "warn") {
          if (ctx.hasUI) {
            ctx.ui.notify(resolution.reason, "warning");
          }
          return await executeBashWithExitCode({
            execute: () =>
              createBashToolDefinition(ctx.cwd ?? startupCwd).execute(
                toolCallId,
                params,
                signal,
                onUpdate,
                ctx,
              ),
          });
        }

        return sandboxUnavailableResult(resolution.reason);
      }

      ensureBashToolOwnership();
      const sandboxedBash = createBashToolDefinition(ctx.cwd ?? startupCwd, {
        operations: resolution.prepared.operations,
      });
      return withSandboxDenialHints({
        result: await executeBashWithExitCode({
          execute: () =>
            sandboxedBash.execute(toolCallId, params, signal, onUpdate, ctx),
        }),
        denialSignatures: resolution.prepared.denialSignatures,
        ruleSets,
      });
    },
  });
  pi.on("tool_result", ({ toolCallId }) => {
    sandboxApprovals.delete(toolCallId);
  });
  pi.registerShortcut("ctrl+shift+b", {
    description: "Show the active sandbox posture",
    handler: async (ctx) => await showSandboxStatus({ ctx }),
  });
  pi.registerShortcut("ctrl+shift+n", {
    description: sandboxOverrideOperations.inherit.description,
    handler: async (ctx) =>
      await changeSandboxOverride({ ctx, override: "inherit" }),
  });
  pi.registerShortcut("ctrl+shift+d", {
    description: sandboxOverrideOperations.disabled.description,
    handler: async (ctx) =>
      await changeSandboxOverride({ ctx, override: "disabled" }),
  });
  pi.registerShortcut("ctrl+shift+x", {
    description: sandboxOverrideOperations.enabled.description,
    handler: async (ctx) =>
      await changeSandboxOverride({ ctx, override: "enabled" }),
  });

  pi.registerCommand("permissions", {
    description:
      "Explain which rule decided access: /permissions explain <tool> <input>",
    getArgumentCompletions: (prefix) => {
      const tools = ["bash", "read", "edit", "write", "grep", "find", "ls"];
      const trimmed = prefix.trimStart();
      if (trimmed.startsWith("explain ")) {
        const toolPrefix = trimmed.slice("explain ".length);
        return tools
          .filter((tool) => tool.startsWith(toolPrefix))
          .map((tool) => ({
            value: `explain ${tool}`,
            label: tool,
          }));
      }
      if ("explain".startsWith(trimmed)) {
        return [
          {
            value: "explain",
            label: "explain",
            description: "explain a permission decision",
          },
        ];
      }
      return [];
    },
    handler: async (args, ctx) => {
      if (!(await refreshOrPreserveConfiguration({ ctx }))) return;

      const trimmed = args.trim();
      if (!trimmed.startsWith("explain ")) {
        ctx.ui.notify("Usage: /permissions explain <tool> <input>", "error");
        return;
      }

      const afterExplain = trimmed.slice("explain ".length).trim();
      const firstSpace = afterExplain.search(/\s/);
      if (firstSpace === -1) {
        ctx.ui.notify("Usage: /permissions explain <tool> <input>", "error");
        return;
      }

      const tool = afterExplain.slice(0, firstSpace);
      const input = afterExplain.slice(firstSpace + 1).trim();
      const policy = activePolicy(activeProfile);
      const cwd = ctx.cwd ?? startupCwd;

      const scopeDecision = explainPiSubagentScope({
        profile: activeProfile,
        tool: tool,
        input: input,
        startupCwd: startupCwd,
        cwd: cwd,
        policy: policy,
        subagentPermissibleRules: subagentPermissibleRules,
      });
      if (scopeDecision) {
        ctx.ui.notify(formatExplanation(scopeDecision), "info");
        return;
      }

      const injected =
        tool === "bash"
          ? injectRipgrepProtectedPathGlobs({
              command: input,
              cwd,
              // The Bash gate anchors relative rules at the session cwd.
              startupCwd: cwd,
              protectedPathRules: policy.protectedPathRules ?? [],
            })
          : { command: input };
      if ("reason" in injected) {
        ctx.ui.notify(
          formatSearchExclusionDenial({
            profile: activeProfile,
            tool,
            input,
            reason: injected.reason,
          }),
          "info",
        );
        return;
      }
      const evaluatedInput = injected.command;
      const explanation = explainPiPermission({
        policy,
        profileName: activeProfile,
        tool,
        input: evaluatedInput,
        cwd,
        startupCwd,
        rawConfig: rawProfileConfig,
        implicitAskDecision:
          policyConfig.profiles[activeProfile].runtime.implicitAskDecision,
        scopeRules: subagentPermissibleRules,
        posture: "error" in postureState ? undefined : postureState.posture,
      });
      ctx.ui.notify(
        "error" in postureState
          ? `${formatExplanation(explanation)}\n\n${postureState.error.message} Every tool call is blocked until it is corrected.`
          : formatExplanation(explanation),
        "info",
      );
    },
  });

  pi.registerShortcut("ctrl+shift+e", {
    description: "Start a permission-decision explanation",
    handler: (ctx) => {
      ctx.ui.setEditorText("/permissions explain ");
      ctx.ui.notify(
        "Specify a tool and input, then submit the command.",
        "info",
      );
    },
  });

  async function enableSocrates({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
    if (!policyConfig.profiles.socrates) {
      ctx.ui.notify("No 'socrates' profile is configured", "error");
      return;
    }
    await activateProfile({
      profile: "socrates",
      ctx,
      message: "Socrates profile enabled",
    });
  }

  async function disableSocrates({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    if (!(await refreshOrPreserveConfiguration({ ctx }))) return;
    await activateProfile({
      profile: policyConfig.defaultProfile,
      ctx,
      message: `Socrates profile disabled; active profile: ${policyConfig.defaultProfile}`,
    });
  }

  pi.registerCommand("socrates", {
    description: "Switch to the Socrates coaching profile",
    handler: async (_args, ctx) => await enableSocrates({ ctx }),
  });
  pi.registerCommand("socrates-off", {
    description: "Switch back to the configured default permissions profile",
    handler: async (_args, ctx) => await disableSocrates({ ctx }),
  });

  pi.registerShortcut("ctrl+shift+c", {
    description: "Switch to the Socrates coaching profile",
    handler: async (ctx) => await enableSocrates({ ctx }),
  });
  pi.registerShortcut("ctrl+shift+z", {
    description: "Switch back to the configured default permissions profile",
    handler: async (ctx) => await disableSocrates({ ctx }),
  });
  pi.registerShortcut("ctrl+shift+r", {
    description: "Switch to the read-only permissions profile",
    handler: async (ctx) => await enableReadOnly({ ctx }),
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!(await refreshOrPreserveConfiguration({ ctx }))) return undefined;
    const policy = activePolicy(activeProfile);
    const promptSections = [
      guardPromptLines.activeProfile({ profile: activeProfile }),
    ];
    const resolution = await resolveActiveSandbox(ctx.cwd ?? startupCwd);

    if (resolution.kind === "none") {
      promptSections.push(guardPromptLines.sandboxDisabled);
    } else if (resolution.kind === "active") {
      promptSections.push(
        guardPromptLines.sandboxActive({
          backend: resolution.prepared.backend,
          network: resolution.spec.network,
        }),
      );
    } else if (resolution.kind === "unavailable") {
      promptSections.push(
        resolution.onUnavailable === "warn"
          ? guardPromptLines.sandboxUnavailableFallback
          : guardPromptLines.sandboxUnavailableBlocked,
      );
    }

    if (policy.promptFile) {
      promptSections.push(
        readRuntimePromptFile({
          profile: activeProfile,
          declaredPath: policy.promptFile,
          allowPackageRelative: true,
          packageRoot: path.resolve(moduleDir, ".."),
        }),
      );
    }

    setPromptSection({
      event,
      name: "pi_guard",
      content: promptSections.join("\n\n"),
    });
    return undefined;
  });

  pi.on("user_bash", async (_event, ctx) => {
    if (!(await refreshOrPreserveConfiguration({ ctx }))) {
      const errorReason = configurationErrorReason() ?? "Invalid permissions";
      return {
        result: {
          output: errorReason,
          exitCode: 126,
          cancelled: false,
          truncated: false,
        },
      };
    }
    const errorReason = configurationErrorReason();
    if (errorReason) {
      return {
        result: {
          output: errorReason,
          exitCode: 126,
          cancelled: false,
          truncated: false,
        },
      };
    }

    const resolution = await resolveActiveSandbox(ctx.cwd ?? startupCwd);

    if (resolution.kind === "unavailable") {
      if (resolution.onUnavailable === "warn") {
        if (ctx.hasUI) {
          ctx.ui.notify(resolution.reason, "warning");
        }
        return undefined;
      }

      return {
        result: {
          output: `Bash sandbox unavailable: ${resolution.reason}`,
          exitCode: 126,
          cancelled: false,
          truncated: false,
        },
      };
    }

    if (resolution.kind === "active") {
      return { operations: resolution.prepared.operations };
    }

    return undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    // An own "__proto__" key survives Pi's argument validation. Copying it onto
    // the executed args would change their prototype, so a tool could read a
    // value the guard never evaluated. No legitimate tool input needs one.
    if (hasOwnProtoKey({ value: event.input }))
      return markPermissionBlock({
        block: true,
        reason:
          'Tool input contains a "__proto__" key, which pi-guard cannot safely authorize.',
      });
    // Never re-evaluate a rewritten command. Each stale result restarts the
    // complete boundary from the immutable tool input, including scope and
    // protected-search rewriting.
    const originalInput = structuredClone(event.input);
    const recordDecision = gateDecisionRecorder({
      ctx,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
    });
    // A current local save may intentionally leave another request row as ASK.
    // Preserve only that operation's local callback across its top-level retry;
    // external changes return stale before a callback result is accepted.
    let rememberedBashRule: RuleRemember | undefined;
    let rememberedPathRule: RuleRemember | undefined;
    let rememberedCustomRule: RememberDecision | undefined;
    for (let attempt = 0; attempt < maxOperationEvaluationAttempts; attempt++) {
      // Pi executes the same args object it passes as event.input, so a
      // replacement object would leave this attempt's rewrites (for example,
      // protected search globs) unexecuted. Restarted attempts reset that
      // object in place from the immutable snapshot instead.
      if (attempt > 0)
        restoreToolInput({ target: event.input, snapshot: originalInput });
      const result = await (async () => {
        guardOperationObserver?.onRefreshRequested?.({
          toolName: event.toolName,
        });
        if (!(await refreshOrPreserveConfiguration({ ctx }))) {
          return {
            block: true,
            reason: configurationErrorReason() ?? "Invalid permissions",
          };
        }
        const errorReason = configurationErrorReason();
        if (errorReason) {
          return { block: true, reason: errorReason };
        }

        guardOperationObserver?.onEvaluationStarted?.({
          toolName: event.toolName,
        });
        const policy = activePolicy(activeProfile);
        const implicitAskDecision =
          policyConfig.profiles[activeProfile].runtime.implicitAskDecision;
        if ("error" in postureState)
          return { block: true, reason: postureState.error.message };
        const evaluatedPostureRevision = postureRevision;
        // Until Phase 4 adopts P5, every tool is decided as Guard-owned.
        const operation = piToolOperation({
          toolName: event.toolName,
          input: event.input,
          owner: "guard",
        });

        if (operation.kind === "shell") {
          if (!isToolCallEventType("bash", event))
            throw new Error(
              `Shell operation from non-Bash tool '${event.toolName}'`,
            );
          sandboxApprovals.delete(event.toolCallId);
          const command = operation.command;
          const effectiveCwd = ctx.cwd ?? startupCwd;
          const scopeDecision = decideBashScope({
            command: command,
            startupCwd: startupCwd,
            cwd: effectiveCwd,
            policy: policy,
            subagentPermissibleRules: subagentPermissibleRules,
          });
          if (scopeDecision) return scopeDecision;

          const injected = injectRipgrepProtectedPathGlobs({
            command,
            cwd: effectiveCwd,
            // The Bash gate anchors relative rules at the session cwd.
            startupCwd: effectiveCwd,
            protectedPathRules: policy.protectedPathRules ?? [],
          });
          if ("reason" in injected)
            return { block: true, reason: injected.reason };
          event.input.command = injected.command;
          const sandboxResolution = await resolveActiveSandbox(effectiveCwd);

          if (sandboxResolution.kind === "active" && !isBashToolOwned()) {
            return {
              block: true,
              reason:
                "pi-guard' bash override no longer owns the effective bash tool; sandboxed execution is blocked",
            };
          }

          if (sandboxResolution.kind === "unavailable") {
            if (sandboxResolution.onUnavailable === "warn") {
              if (ctx.hasUI) {
                ctx.ui.notify(sandboxResolution.reason, "warning");
              }
            } else {
              return {
                block: true,
                reason: `Bash sandbox unavailable: ${sandboxResolution.reason}`,
              };
            }
          }

          const evaluatedRevision = profileConfigRevision;
          const evaluatedProfile = activeProfile;
          const gateResult = await gateBash({
            command: event.input.command,
            startupCwd: effectiveCwd,
            ctx,
            activePolicy: policy,
            implicitAskDecision,
            posture: currentPosture,
            recordDecision,
            allowUnsandboxed: subagentPermissibleRules === undefined,
            remember: (rememberedBashRule ??= rememberRule({
              draft: { kind: "bash", pattern: event.input.command },
              ctx,
            })),
            refreshAfterUiAwait: () =>
              refreshAfterPolicyUi({
                ctx,
                revision: evaluatedRevision,
                profile: evaluatedProfile,
                evaluatedPostureRevision,
              }),
          });
          if (isRestartOperation(gateResult)) return gateResult;
          if ("block" in gateResult) return gateResult;

          // A subagent's write scope is kernel-enforced, so its commands
          // always stay sandboxed.
          if (
            gateResult.unsandboxed &&
            subagentPermissibleRules === undefined
          ) {
            sandboxApprovals.set(event.toolCallId, {
              command: event.input.command,
              cwd: effectiveCwd,
              revision: evaluatedRevision,
              sandbox: "off",
            });
          } else if (sandboxResolution.kind === "active") {
            sandboxApprovals.set(event.toolCallId, {
              command: event.input.command,
              cwd: effectiveCwd,
              revision: evaluatedRevision,
              sandbox: "on",
              spec: structuredClone(sandboxResolution.spec),
            });
          }
          return undefined;
        }

        // Resolved once: the exclusions and the decision see the same paths.
        const toolPaths =
          operation.kind === "path" || operation.kind === "search"
            ? resolveToolPaths({
                requestedPath: operation.path,
                cwd: ctx.cwd ?? startupCwd,
                context: operationPathContext({ operation }),
              })
            : [];

        if (operation.kind === "search") {
          if (!isToolCallEventType("grep", event))
            throw new Error(
              `Search operation from non-grep tool '${event.toolName}'`,
            );
          const reason = injectGrepProtectedPathGlob({
            input: event.input,
            roots: toolPaths,
            cwd: ctx.cwd ?? startupCwd,
            // Pi spawns a file search's ripgrep in its own working directory.
            searchCwd: process.cwd(),
            startupCwd,
            protectedPathRules: policy.protectedPathRules ?? [],
          });
          if (reason) return { block: true, reason };
        }

        if (operation.kind === "customTool") {
          // A custom tool without rules is an implicit ASK, never a bypass:
          // the profile's implicit-ASK resolution decides it like any other.
          const evaluatedRevision = profileConfigRevision;
          const evaluatedProfile = activeProfile;
          const userOwned = isUserOwnedProfile({ profile: activeProfile });
          return await gateCustomTool({
            toolName: event.toolName,
            input: originalInput,
            policy,
            implicitAskDecision,
            cwd: ctx.cwd ?? startupCwd,
            startupCwd,
            scopeRules: subagentPermissibleRules,
            posture: currentPosture,
            recordDecision,
            ctx,
            // Durable authoring is offered only for a writable local profile;
            // Allow once and Reject never depend on it.
            remember: userOwned
              ? (rememberedCustomRule ??= rememberCustomToolRules({
                  toolName: event.toolName,
                  input: originalInput,
                  ctx,
                  initialDecision: "allow",
                }))
              : undefined,
            refreshAfterUiAwait: () =>
              refreshAfterPolicyUi({
                ctx,
                revision: evaluatedRevision,
                profile: evaluatedProfile,
                evaluatedPostureRevision,
              }),
          });
        }

        if (operation.kind !== "path" && operation.kind !== "search")
          throw new Error(
            `Pi mapped '${event.toolName}' to an operation it cannot decide: ${operation.kind}`,
          );
        const context = operationPathContext({ operation });
        const readsPath = hasReadPathContext({ context });

        if (!readsPath && subagentPermissibleRules) {
          const scopeRules = subagentPermissibleRules;
          const { path: scopedPath, decision: scopeDecision } = decideEveryPath(
            {
              paths: toolPaths,
              decide: ({ path }) =>
                decidePathScope({
                  policy,
                  context,
                  path,
                  startupCwd,
                  scopeRules,
                }),
            },
          );
          if (scopeDecision.decision !== "allow") {
            return {
              block: true,
              reason: appendPolicySteering({
                reason: denialReasons.outsideSubagentScope({
                  toolName: event.toolName,
                  displayedPath: displayPath(scopedPath, startupCwd),
                }),
                rules: [scopeDecision.rule],
              }),
            };
          }
        }
        const {
          path: absolutePath,
          decision: policyDecision,
          asking,
        } = decideEveryPath({
          paths: toolPaths,
          decide: ({ path }) =>
            decidePath({ policy, context, path, startupCwd }),
        });

        if (policyDecision.decision === "deny") {
          return {
            block: true,
            reason: appendPolicySteering({
              reason: denialReasons.pathPolicy({
                toolName: event.toolName,
                displayedPath: displayPath(absolutePath, startupCwd),
              }),
              rules: [policyDecision.rule],
            }),
          };
        }

        if (policyDecision.decision === "ask") {
          // Keep one editor callback for the complete pending request so Back,
          // failed writes, and partial-save rechecks share the same draft state.
          // One rule cannot answer for several paths, so none is offered then.
          const pathRule =
            asking.length > 1
              ? undefined
              : (rememberedPathRule ??= rememberRule({
                  draft: {
                    kind: readsPath ? "read" : "write",
                    pattern: displayPath(
                      policyDecision.decidedPath,
                      startupCwd,
                    ),
                    contexts: [context],
                    requestedValue: policyDecision.decidedPath,
                    source: `${event.toolName} tool`,
                    ...matchedPathRuleFields({
                      rule: policyDecision.trace?.pathMatches[0]?.item,
                    }),
                  },
                  ctx,
                }));
          const askingRules = asking.map(({ decision }) => decision.rule);
          const evaluatedRevision = profileConfigRevision;
          const evaluatedProfile = activeProfile;
          const refreshPathPrompt = () =>
            refreshAfterPolicyUi({
              ctx,
              revision: evaluatedRevision,
              profile: evaluatedProfile,
              evaluatedPostureRevision,
            });
          const approval = await confirmOrBlock({
            ctx,
            posture: currentPosture,
            audit: {
              request: asking.map(({ path }) => path).join(", "),
              suggestion: pathRule
                ? { kind: "rules", candidates: pathRule.candidates({}) }
                : {
                    kind: "none",
                    reason: "One path rule cannot answer for several paths.",
                  },
              askRuleGuidance: askRuleGuidance({ rules: askingRules }),
              record: recordDecision,
            },
            kind: readsPath ? "read" : "write",
            title: `${readsPath ? "Read" : "Write"} path permission request`,
            message: `${terminalSafeText({ text: event.toolName })} wants to access:\n${asking.map(({ path, decision }) => `${terminalSafeText({ text: path })}${decision.reachedPath === path ? "" : `\n\n${reachedPathHeading}\n${terminalSafeText({ text: decision.reachedPath })}`}\n\nMatched policy path:\n${terminalSafeText({ text: decision.matchPath })}`).join("\n\nPi may open this name instead:\n")}`,
            remember: pathRule,
            refreshAfterUiAwait: refreshPathPrompt,
          });
          if (approval.refreshFailed)
            return {
              block: true,
              reason: configurationErrorReason() ?? "Invalid permissions",
            };
          if (approval.stale) rememberedPathRule = undefined;
          if (approval.profileUpdated || approval.stale)
            return restartOperation();
          if (!approval.approved)
            return {
              block: true,
              reason: notApprovedReason({
                reason: `${event.toolName} was not approved: ${absolutePath}`,
                approval,
                rules: askingRules,
              }),
            };
        }

        return undefined;
      })();
      if (isRestartOperation(result)) continue;
      return markPermissionBlock(result);
    }
    return markPermissionBlock({
      block: true,
      reason:
        "pi-guard policy changed repeatedly while evaluating this operation; permission was not approved.",
    });
  });
}

/** A Bash command the gate let through, and how it runs. */
type BashApproval = {
  /** A sandbox "off" rule decided it (`BashGateEvaluation.unsandboxed`). */
  readonly unsandboxed: boolean;
};

const unsandboxedBashNotice =
  '[pi-guard] Ran outside the kernel sandbox: a sandbox "off" rule decided this command.';

export async function gateBash({
  command,
  startupCwd,
  ctx,
  activePolicy,
  implicitAskDecision,
  posture,
  recordDecision,
  remember,
  refreshAfterUiAwait,
  allowUnsandboxed = true,
}: {
  readonly command: string;
  readonly startupCwd: string;
  readonly allowUnsandboxed?: boolean;
  readonly ctx: ExtensionContext;
  readonly activePolicy: ProfilePolicy;
  /** Runtime decision for ASK states not represented by an authorable rule. */
  readonly implicitAskDecision: ImplicitAskDecision;
  /** Reads the posture that resolves ASKs left after composition. */
  readonly posture: PostureReader;
  readonly recordDecision: RecordGateDecision;
  readonly remember: RuleRemember;
  readonly refreshAfterUiAwait?: RefreshAfterUiAwait;
}) {
  const resolved = decideBash({
    command,
    startupCwd,
    cwd: ctx.cwd ?? startupCwd,
    activePolicy,
    implicitAskDecision,
    allowUnsandboxed,
  });
  if (resolved.evaluation === undefined)
    return { block: true, reason: resolved.resolution.reason };
  const { resolution, evaluation } = resolved;
  if (resolution.kind === "deny")
    return { block: true, reason: resolution.reason };
  const approved: BashApproval = {
    unsandboxed: allowUnsandboxed && evaluation.unsandboxed,
  };
  if (resolution.kind === "allow") return approved;

  const { parseErrors, pathDecision, commands } = evaluation;
  const decisions = evaluation.commandDecisions;
  if (resolution.decidedBy === "parse-error") {
    const details = parseErrors
      .map((error) => `- offset ${error.pos}: ${error.message}`)
      .join("\n");
    const approval = await confirmOrBlock({
      ctx,
      posture,
      audit: {
        request: command,
        suggestion: {
          kind: "none",
          reason: "The command could not be parsed completely.",
        },
        askRuleGuidance: [],
        record: recordDecision,
      },
      kind: "bash",
      title: parseErrorBashPermissionTitle,
      message: formatBashAskMessage({
        command,
        evaluation,
        implicitAskDecision,
      }),
      refreshAfterUiAwait,
    });
    if (approval.refreshFailed)
      return {
        block: true,
        reason:
          "pi-guard profile configuration became invalid while awaiting approval.",
      };
    if (approval.stale) return restartOperation();
    if (approval.approved) return approved;
    return {
      block: true,
      reason: notApprovedReason({
        reason: `Bash command was not approved because it could not be classified completely,\n\n${details}`,
        approval,
      }),
    };
  }

  const { askPaths } = resolution;
  const askRules = [
    ...new Set([
      pathDecision?.rule,
      ...askPaths.map((trace) => trace.pathMatches[0]?.item),
      ...decisions
        .filter(({ decision }) => decision === "ask")
        .map(({ rule }) => rule),
    ]),
  ];
  // Any unresolved opaque/dynamic path is required for this request but
  // cannot be represented truthfully as a durable rule.
  const unsavableReason =
    parseErrors.length > 0
      ? "The command could not be parsed completely."
      : evaluation.nonAuthorableAsks.length > 0
        ? "The command reaches paths that cannot be resolved to a rule."
        : !decisions.some(({ decision }) => decision === "ask") &&
            askPaths.length === 0
          ? "No rule in the profile asked for this command."
          : undefined;
  const rememberRequest = {
    patterns: commands.filter(
      (_item, index) => decisions[index]?.decision === "ask",
    ),
    pathTraces: askPaths,
  };
  const approval = await confirmOrBlock({
    ctx,
    posture,
    audit: {
      request: command,
      suggestion:
        unsavableReason === undefined
          ? {
              kind: "rules",
              candidates: remember.candidates(rememberRequest),
            }
          : { kind: "none", reason: unsavableReason },
      askRuleGuidance: askRuleGuidance({ rules: askRules }),
      record: recordDecision,
    },
    kind: "bash",
    title: explicitBashPermissionTitle,
    message: formatBashAskMessage({
      command,
      evaluation,
      implicitAskDecision,
    }),
    remember:
      unsavableReason === undefined
        ? ({ ctx }) => remember({ ctx, ...rememberRequest })
        : undefined,
    refreshAfterUiAwait,
  });
  if (approval.refreshFailed)
    return {
      block: true,
      reason:
        "pi-guard profile configuration became invalid while awaiting approval.",
    };
  if (approval.profileUpdated || approval.stale) return restartOperation();
  if (approval.approved) return approved;
  return {
    block: true,
    reason: notApprovedReason({
      reason:
        pathDecision?.decision === "ask"
          ? `Bash path reference was not approved: ${pathDecision.path}`
          : `Command was not approved: ${command}`,
      approval,
      rules: askRules,
    }),
  };
}

function pathRuleMatchMode({
  rule,
}: {
  readonly rule: PathRule | undefined;
}): Extract<AskRuleCandidate, { kind: "read" | "write" }>["pathMatch"] {
  return rule && "pathMatch" in rule ? rule.pathMatch : undefined;
}

/**
 * A candidate without the rule it replaces: a save adds or updates its own
 * pattern and never removes a rule recorded earlier.
 */
function withoutMatchedRule<Candidate extends AskRuleCandidate>({
  candidate,
}: {
  readonly candidate: Candidate;
}): Candidate {
  return { ...candidate, matchedRule: undefined, matchedPattern: undefined };
}

/** What an ASK prompt shows and replaces for the path rule that asked. */
function matchedPathRuleFields({
  rule,
}: {
  readonly rule: PathRule | undefined;
}): Pick<
  Extract<AskRuleCandidate, { kind: "read" | "write" }>,
  "pathMatch" | "matchedRule" | "matchedPattern"
> {
  return {
    pathMatch: pathRuleMatchMode({ rule }),
    matchedRule: rule ? `${rule.pattern} → ${rule.decision}` : undefined,
    matchedPattern: rule?.pattern,
  };
}

async function gateCustomTool({
  toolName,
  input,
  policy,
  implicitAskDecision,
  cwd,
  startupCwd,
  scopeRules,
  posture,
  recordDecision,
  ctx,
  remember,
  refreshAfterUiAwait,
}: {
  readonly recordDecision: RecordGateDecision;
  readonly toolName: string;
  readonly input: unknown;
  readonly policy: ProfilePolicy;
  readonly implicitAskDecision: ImplicitAskDecision;
  readonly cwd: string;
  readonly startupCwd: string;
  /** The subagent write scope, when this session has one. */
  readonly scopeRules: readonly Rule[] | undefined;
  /** Reads the posture that resolves ASKs left after composition. */
  readonly posture: PostureReader;
  readonly ctx: ExtensionContext;
  /** Offers "Save rule(s) to profile…"; absent when the profile is not writable. */
  readonly remember?: RememberDecision;
  readonly refreshAfterUiAwait?: RefreshAfterUiAwait;
}) {
  const decided = decideCustomToolCall({
    toolName,
    input,
    policy,
    implicitAskDecision,
    cwd,
    startupCwd,
    scopeRules,
  });
  if (decided.kind === "deny") return { block: true, reason: decided.reason };
  if (decided.kind === "ask") {
    const matchedRule = decided.rule;
    const approval = await confirmOrBlock({
      ctx,
      posture,
      audit: {
        request: JSON.stringify(input) ?? "",
        suggestion:
          decided.askPaths.length === 0
            ? customToolSuggestion({ toolName, input })
            : {
                kind: "none",
                reason: "A custom-tool rule cannot satisfy a path rule's ASK.",
              },
        askRuleGuidance: askRuleGuidance({ rules: [matchedRule] }),
        record: recordDecision,
      },
      kind: "custom",
      title: `Allow ${terminalSafeText({ text: toolName })}?`,
      message: formatCustomToolAskMessage({
        toolName,
        input,
        decision: decided,
      }),
      // A saved custom-tool rule cannot satisfy a path rule's ASK.
      remember: decided.askPaths.length === 0 ? remember : undefined,
      refreshAfterUiAwait,
    });
    if (approval.refreshFailed) {
      return {
        block: true,
        reason:
          "pi-guard profile configuration became invalid while awaiting approval.",
      };
    }
    // A saved rule is not approval: re-evaluate the captured request.
    if (approval.stale || approval.profileUpdated) return restartOperation();
    if (!approval.approved) {
      return {
        block: true,
        reason: notApprovedReason({
          reason: `${toolName} was not approved.`,
          approval,
          rules: [matchedRule],
        }),
      };
    }
  }
  return undefined;
}

export function stripJsonCommentsAndTrailingCommas(input: string): string {
  let output = "";
  let quote: "single" | "double" | undefined;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    const next = input[i + 1];

    if (escaped) {
      output += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote) {
      output += char;
      escaped = true;
      continue;
    }
    if (quote) {
      output += char;
      if (
        (quote === "single" && char === "'") ||
        (quote === "double" && char === '"')
      )
        quote = undefined;
      continue;
    }
    if (char === '"') {
      quote = "double";
      output += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      output += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/"))
        i++;
      i++;
      continue;
    }
    output += char;
  }

  return output.replace(/,\s*([}\]])/g, "$1");
}

/**
 * Reset Pi's executed args object to the reviewed snapshot without replacing
 * its identity, so later in-place rewrites reach the tool that runs.
 */
function restoreToolInput({
  target,
  snapshot,
}: {
  readonly target: ToolCallEvent["input"];
  readonly snapshot: ToolCallEvent["input"];
}): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(snapshot, key) && !Reflect.deleteProperty(target, key))
      throw new Error(
        `Cannot reset tool input property '${key}' for re-evaluation`,
      );
  }
  // Define rather than assign: assignment would run setters such as __proto__.
  for (const [key, value] of Object.entries(structuredClone(snapshot)))
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
}

/**
 * Whether any object in the input has an own "__proto__" property. Iterative,
 * so even pathologically deep input yields a marked block, not a RangeError.
 */
function hasOwnProtoKey({ value }: { readonly value: unknown }): boolean {
  const seen = new Set<object>();
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null || seen.has(current))
      continue;
    seen.add(current);
    if (Object.hasOwn(current, "__proto__")) return true;
    // Push one at a time: spreading a very wide array can overflow the stack.
    const children: unknown[] = Object.values(current);
    for (const child of children) pending.push(child);
  }
  return false;
}

/**
 * The permission gate: the only path to a permission prompt. Everything that
 * reaches it is an ASK left after profile composition, so a session posture
 * resolves it here, before any UI opens.
 */
async function confirmOrBlock({
  posture,
  audit,
  ...options
}: Parameters<typeof showPermissionInteraction>[0] & {
  /** Read at decision time; required so no caller can forget it. */
  readonly posture: PostureReader;
  /** Required so every decision reaches the decision log. */
  readonly audit: GateAudit;
}): Promise<Approval> {
  const current = posture();
  const record = ({
    source,
    outcome,
  }: Pick<DecisionRecordInput, "source" | "outcome">): void =>
    audit.record({
      kind: options.kind,
      request: audit.request,
      suggestion: audit.suggestion,
      askRuleGuidance: [...audit.askRuleGuidance],
      posture: current ?? null,
      source,
      outcome,
    });
  if (current === "allow") {
    record({ source: "posture", outcome: "allow" });
    return { approved: true };
  }
  if (current === "deny") {
    record({ source: "posture", outcome: "deny" });
    return { approved: false, postureDenied: true };
  }
  if (!options.ctx.hasUI) {
    record({ source: "no-ui", outcome: "deny" });
    return { approved: false };
  }
  const approval = await withPermissionInteraction({
    ctx: options.ctx,
    run: ({ ctx }) => showPermissionInteraction({ ...options, ctx }),
  });
  const outcome = userOutcome({ approval });
  if (outcome) record({ source: "user", outcome });
  return approval;
}

/** What the user decided at a prompt; undefined when the answer did not count. */
function userOutcome({
  approval,
}: {
  readonly approval: Approval;
}): DecisionOutcome | undefined {
  if (approval.stale || approval.refreshFailed || approval.back)
    return undefined;
  if (approval.profileUpdated === true)
    return approval.savedDecision === "allow" ? "saved-allow" : "saved-deny";
  return approval.approved ? "allow-once" : "deny";
}

function plural({
  count,
  noun,
}: {
  readonly count: number;
  readonly noun: string;
}): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

const decisionLogActions = {
  prune: "Deleting expired records was",
  record: "Recording this decision was",
} as const;

export const decisionLogMessages = {
  skipped: ({
    action,
  }: {
    readonly action: keyof typeof decisionLogActions;
  }): string => `pi-guard decision log: ${decisionLogActions[action]} skipped.`,
} as const;

export const postureAuditMessages = {
  footer: ({
    unsuggestable,
    resolved,
    dismissed,
  }: {
    readonly unsuggestable: number;
    readonly resolved: number;
    readonly dismissed: number;
  }): string =>
    `${plural({ count: unsuggestable, noun: "request" })} could not become rules; ${plural({ count: resolved, noun: "suggestion" })} already resolved by the profile; ${plural({ count: dismissed, noun: "suggestion" })} dismissed.`,
  nothingToReview: ({
    days,
    footer,
  }: {
    readonly days: number;
    readonly footer: string;
  }): string =>
    `No permission decisions to review from the last ${plural({ count: days, noun: "day" })}. ${footer}`,
  recordedUnderOtherProfile: ({
    profile,
  }: {
    readonly profile: string;
  }): string => `Recorded under profile '${profile}'; switch to it to save.`,
  unreadable: ({
    problems,
  }: {
    readonly problems: readonly string[];
  }): string =>
    `Skipped unreadable decision log entries:\n${problems.join("\n")}`,
  truncated: ({ files }: { readonly files: number }): string =>
    `${plural({ count: files, noun: "session log" })} reached the size limit; later decisions in ${files === 1 ? "it were" : "them were"} not recorded.`,
  notUserOwned: ({ profile }: { readonly profile: string }): string =>
    `Profile '${profile}' is not user-owned, so it cannot be changed.`,
} as const;

export const permissionRequestHeadings = {
  bash: "⚙️ Bash command permission request",
  read: "📖 Read path permission request",
  write: "✏️ Write path permission request",
  custom: "🧩 Custom tool permission request",
} as const satisfies Record<PermissionRequestKind, string>;

const rememberDescriptions = {
  bash: "Save the required Bash and ordinary path rule(s) for this request.",
  read: "Save a read-path rule for this request.",
  write: "Save a write-path rule for this request.",
  custom:
    "Append custom-tool rule(s) to this profile, then check the request again.",
} as const satisfies Record<PermissionRequestKind, string>;

async function showPermissionInteraction({
  ctx,
  kind,
  title,
  message: _message,
  remember,
  refreshAfterUiAwait,
}: {
  readonly ctx: ExtensionContext;
  readonly kind: PermissionRequestKind;
  readonly title: string;
  readonly message: string;
  readonly remember?: RememberDecision;
  readonly refreshAfterUiAwait?: RefreshAfterUiAwait;
}): Promise<Approval> {
  if (!ctx.hasUI) return { approved: false };
  // A refresh immediately before display closes the gap between evaluation and
  // modal creation. The same baseline is checked again after every await.
  const beforeDisplay = refreshAfterUiAwait
    ? await refreshAfterUiAwait()
    : "unchanged";
  if (beforeDisplay === "failed")
    return { approved: false, stale: true, refreshFailed: true };
  if (beforeDisplay === "changed") return { approved: false, stale: true };

  // Permission prompts are shown while the agent is otherwise "working".
  // For large ask messages, the animated Working row can force repeated
  // full-screen redraws under the modal, which looks like flicker. Suspend it
  // while waiting for the user's decision, then restore the normal row.
  const setWorkingVisible = ctx.ui.setWorkingVisible?.bind(ctx.ui);
  setWorkingVisible?.(false);
  try {
    const [noChoice, yesChoice, updateProfileChoice] = askPermissionChoices;
    const askChoices: ProfilePickerItem[] = [
      {
        name: noChoice,
        description: "Reject this request.",
        emoji: "⛔️",
        color: "red",
      },
      {
        name: yesChoice,
        description: "Allow this request once without changing the profile.",
        emoji: "✅",
        color: "green",
      },
      ...(remember
        ? [
            {
              name: updateProfileChoice,
              description: rememberDescriptions[kind],
              emoji: "📝",
              color: "magenta",
            } satisfies ProfilePickerItem,
          ]
        : []),
    ];
    // Unlike a binary confirm, select() has no separate message parameter.
    // Keep the complete request report in the modal title so users can see
    // the raw command plus its parsed allow/deny/ask breakdown before acting.
    const modalTitle = `${title}\n\n${_message}`;
    const choice = await ctx.ui.custom<string | null>(
      (tui, theme, _keys, done) => {
        const picker = new ProfilePicker({
          items: askChoices,
          theme,
          title: undefined,
          onSelect: done,
          onCancel: () => done(null),
        });
        return {
          get focused() {
            return picker.focused;
          },
          set focused(value: boolean) {
            picker.focused = value;
          },
          render: (width) =>
            [
              theme.fg(
                kind === "bash" ? "accent" : "warning",
                theme.bold(permissionRequestHeadings[kind]),
              ),
              ...modalTitle.split("\n").map((line) => theme.fg("dim", line)),
              ...picker.render(width),
            ].map((line) => truncateToWidth(line, width)),
          invalidate: () => picker.invalidate(),
          handleInput: (data) => {
            picker.handleInput(data);
            tui.requestRender();
          },
        };
      },
    );
    ctx.signal?.throwIfAborted();
    const refreshResult = refreshAfterUiAwait
      ? await refreshAfterUiAwait()
      : "unchanged";
    if (refreshResult === "failed")
      return { approved: false, stale: true, refreshFailed: true };
    if (refreshResult === "changed") {
      ctx.ui.notify(
        "Permissions changed while this request was open (profile or posture). Re-evaluating the request.",
        "warning",
      );
      return { approved: false, stale: true };
    }
    if (choice === yesChoice) return { approved: true };
    if (choice === updateProfileChoice && remember) {
      const result = await remember({ ctx });
      if (result.back)
        return await showPermissionInteraction({
          ctx,
          kind,
          title,
          message: _message,
          remember,
          refreshAfterUiAwait,
        });
      if (
        result.approved ||
        result.handledRejection ||
        result.profileUpdated ||
        result.stale
      )
        return result;
      const guidance = await collectDenialGuidance({
        ctx,
        refreshAfterUiAwait,
      });
      if (guidance.stale || guidance.refreshFailed) return guidance;
      return { ...result, guidance: guidance.guidance };
    }

    const guidance = await collectDenialGuidance({
      ctx,
      refreshAfterUiAwait,
    });
    if (guidance.stale || guidance.refreshFailed) return guidance;
    return guidance.guidance
      ? { approved: false, guidance: guidance.guidance }
      : { approved: false };
  } finally {
    setWorkingVisible?.(true);
  }
}

async function collectDenialGuidance({
  ctx,
  refreshAfterUiAwait,
}: {
  readonly ctx: ExtensionContext;
  readonly refreshAfterUiAwait?: RefreshAfterUiAwait;
}): Promise<Approval> {
  return await collectGuidance({
    ctx,
    prompt:
      "Denied permission request — optional steering for the agent. Leave blank or press Esc to skip.",
    refreshAfterUiAwait,
  });
}

async function collectGuidance({
  ctx,
  prompt,
  refreshAfterUiAwait,
}: {
  readonly ctx: ExtensionContext;
  readonly prompt: string;
  readonly refreshAfterUiAwait?: RefreshAfterUiAwait;
}): Promise<Approval> {
  const beforeDisplay = refreshAfterUiAwait
    ? await refreshAfterUiAwait()
    : "unchanged";
  if (beforeDisplay === "failed")
    return { approved: false, stale: true, refreshFailed: true };
  if (beforeDisplay === "changed") return { approved: false, stale: true };
  ctx.signal?.throwIfAborted();
  const input =
    typeof ctx.ui.editor === "function"
      ? await ctx.ui.editor(prompt, "")
      : typeof ctx.ui.input === "function"
        ? await ctx.ui.input(prompt, "", { signal: ctx.signal })
        : undefined;
  ctx.signal?.throwIfAborted();
  const afterInput = refreshAfterUiAwait
    ? await refreshAfterUiAwait()
    : "unchanged";
  if (afterInput === "failed")
    return { approved: false, stale: true, refreshFailed: true };
  if (afterInput === "changed") return { approved: false, stale: true };
  const guidance = input?.trim();
  return guidance ? { approved: false, guidance } : { approved: false };
}

/** Explain a gate result that was not approved, for every gate caller. */
function notApprovedReason({
  reason,
  approval,
  rules = [],
}: {
  readonly reason: string;
  readonly approval: Approval;
  /** The ASK rules involved; their guidance applies to a posture denial. */
  readonly rules?: ReadonlyArray<Pick<Rule, "guidance"> | undefined>;
}): string {
  if (approval.postureDenied)
    return appendPolicySteering({
      reason: `${reason}\n\nThis session's deny posture refuses permission requests without prompting. Use an explicitly allowed command, path, or tool.`,
      rules,
    });
  return approval.guidance
    ? `${reason}\n\nUser steering after denial:\n${approval.guidance}`
    : reason;
}
