import path from "node:path";
import { Value } from "typebox/value";
import { setPromptSection } from "../modules/promptSections";
import {
  extractShellCommands,
  isDateDisplayCommand,
  isXcodeDevelopmentCommand,
  matchesCommandPattern,
  normalizeCommandForDecision,
  splitShellCommands,
} from "../modules/shell/parse";
import { classifyShell } from "../modules/shell/classify";
import {
  analyzeBashPathReferences,
  decideBashPathReferences,
  decideProtectedBashPathReferences,
  displayPath,
  evaluatePathByPattern,
  loadPathPolicies,
  loadStartupDirectory,
  matchesGlobPattern,
  protectedPathGuidance,
  rankedPathRuleSpecificity,
  resolveToolPath,
  type BashPathReferenceTrace,
} from "../modules/shell/pathPolicy";
import {
  injectGrepProtectedPathGlob,
  injectRipgrepProtectedPathGlobs,
} from "../modules/shell/searchPolicy";
import { validateReadCommands } from "../modules/shell/readCommands";
import { collectSandboxDenialHints } from "../modules/sandboxDenialHints";
import { sandboxDenialHintsFor } from "../modules/ruleSets.lib/index";
import { askPermissionChoices } from "../modules/profileUpdate";
import { withPermissionInteraction } from "../modules/permissionUi";
import {
  parsePosture,
  postureEnvironmentVariable,
  postureNames,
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
  isCompositionFragmentName,
  withProtectedPathRules,
  type CustomToolRule,
  type Decision,
  type PathContext,
  type PathRule,
  type ProfileColor,
  type PolicyConfig,
  type ProfilePolicy,
  type ProtectedPathRule,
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
  decisionStrictness,
} from "../modules/policyHelpers";
import {
  chooseMostSpecific,
  commandPatternSpecificity,
  customToolMatchSpecificity,
  rankMatchingRules,
  type RankedItem,
  type Specificity,
} from "../modules/ruleSpecificity";
import {
  applyProfileRuleChanges,
  applyProfileAuthoringCommit,
  validateProfileAuthoringCommit,
  validateCustomProfileName,
  loadRawProfileConfig,
  ProfileAuthoringValidationError,
  ProfileConfigConflictError,
  appendCustomToolRules,
  resolveProfileConfigPath,
  ProfileConfigLockTimeoutError,
  forceRemoveProfileConfigLock,
  type RawProfileConfig,
  type ProfileMutationTarget,
} from "../modules/profileConfig";
import {
  builtinCompositionChain,
  policyConfig as genericPolicyConfig,
} from "../modules/policy";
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
  type AskRuleCandidate,
  type EditableRule,
  type EditableRuleRow,
} from "../modules/profileRuleEditor";
import {
  customToolInputCandidates,
  encodeCustomRuleGroups,
  unconstrainedPathWarning,
} from "../modules/ruleEditorDomain";
import { terminalSafeText } from "../modules/terminalText";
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
import {
  createProfileAuthoringDraft,
  createProfileEditDraft,
} from "../modules/profileAuthoringModel";
import { runProfileAuthoringWizard } from "../modules/profileAuthoringWizard";
import type { OrderedSelectionOption } from "../modules/profileOrderedSelectionEditor";
import {
  matchDirectoryGlobs,
  type DirectoryGlobDeclaration,
} from "../modules/directoryGlobs";
import { ruleSetRegistry, type RuleSetName } from "../modules/ruleSets.lib";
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

type Approval = {
  approved: boolean;
  guidance?: string;
  /** The session's deny posture refused this ASK without a prompt. */
  postureDenied?: boolean;
  /** Return from the change editor to the permission choice without discarding. */
  back?: boolean;
  /** A profile-update deny already supplied its own inline steering. */
  handledRejection?: boolean;
  /** Profile rules were persisted; the caller must re-evaluate the request. */
  profileUpdated?: boolean;
  /** A policy refresh after a UI await invalidated this prompt's answer. */
  stale?: boolean;
  refreshFailed?: boolean;
};

type RememberDecision = ({
  patterns,
  pathTraces,
}: {
  readonly patterns?: readonly string[];
  readonly pathTraces?: readonly BashPathReferenceTrace[];
  readonly ctx?: ExtensionContext;
}) => Promise<Approval>;
type RefreshAfterUiAwait = () => Promise<"unchanged" | "changed" | "failed">;

type PolicyDecision = {
  decision: Decision;
  rule?: Rule;
};

export { extractShellCommands, matchesGlobPattern, splitShellCommands };

const ansi = {
  black: (value: string) => `\x1b[30m${value}\x1b[0m`,
  red: (value: string) => `\x1b[31m${value}\x1b[0m`,
  green: (value: string) => `\x1b[32m${value}\x1b[0m`,
  yellow: (value: string) => `\x1b[33m${value}\x1b[0m`,
  blue: (value: string) => `\x1b[34m${value}\x1b[0m`,
  magenta: (value: string) => `\x1b[35m${value}\x1b[0m`,
  cyan: (value: string) => `\x1b[36m${value}\x1b[0m`,
  white: (value: string) => `\x1b[37m${value}\x1b[0m`,
  bold: (value: string) => `\x1b[1m${value}\x1b[0m`,
  dim: (value: string) => `\x1b[2m${value}\x1b[0m`,
} as const;

const defaultPolicy: ProfilePolicy = {
  tools: {
    bash: [{ pattern: "*", decision: "ask" }],
  },
  readPaths: [{ pattern: "*", decision: "allow" }],
  writePaths: [{ pattern: "*", decision: "allow" }],
};

const moduleDir = typeof __dirname === "string" ? __dirname : process.cwd();
const profileEntryType = "pi-guard-profile";
const sandboxEntryType = "pi-guard-sandbox";
const profileConflictReminderEntryType = "pi-guard-profile-conflict-reminder";
/** Exposes the active parent policy to subagent launchers in this Pi process. */
const activeProfileEnvKey = "PI_GUARD_ACTIVE_PROFILE";
const readToolNames = ["read", "grep", "find", "ls"] as const;
const writeToolNames = ["edit", "write"] as const;
const pathToolNames = [...readToolNames, ...writeToolNames] as const;
const pathToolNameSet: ReadonlySet<string> = new Set(pathToolNames);
const readToolNameSet: ReadonlySet<string> = new Set(readToolNames);
const writeToolNameSet: ReadonlySet<string> = new Set(writeToolNames);

type PathToolName = (typeof pathToolNames)[number];

function typedKeys(value: object): string[] {
  return Object.keys(value);
}

function readProperty(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function readStringProperty(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const property = readProperty(value, key);
  return typeof property === "string" ? property : undefined;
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

/** Reasons Guard gives the agent for a policy denial. */
export const denialReasons = {
  pathPolicy: ({
    toolName,
    displayedPath,
  }: {
    readonly toolName: string;
    readonly displayedPath: string;
  }) => `${toolName} denied by policy for path: ${displayedPath}`,
  explicitCommandRule: "Command denied by explicit rule.",
  customToolPolicy: ({ toolName }: { readonly toolName: string }) =>
    `${toolName} denied by custom tool policy.`,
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

/** Introduces the path a request reaches through links, in ASK prompts. */
export const reachedPathHeading = "Through links, it reaches:";

export default function (pi: GuardExtensionAPI) {
  pi.registerFlag(startupProfileFlag.name, startupProfileFlag.options);
  const profileConfigPath =
    process.env.PI_GUARD_PROFILE_CONFIG?.trim() || undefined;

  let rawProfileConfig: RawProfileConfig | undefined;
  let profileConfigRevision: string | undefined;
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
    const items: ProfilePickerItem[] = profileNames().map((name) => {
      const profile = activePolicy(name);
      return {
        name,
        emoji: profile.emoji,
        color: profile.color,
        description: `${name === activeProfile ? "Active. " : ""}${profile.description}`,
      };
    });
    const selected = await ctx.ui.custom<string | null>(
      (tui, theme, _keybindings, done) => {
        const picker = new ProfilePicker(items, theme, done, () => done(null));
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
      spec: Extract<SandboxResolution, { kind: "active" }>["spec"];
    }
  >();
  // Tool source metadata may change when Pi rebuilds its tool registry. This
  // marker survives those rebuilds and identifies this registered wrapper.
  const packageBashOwnershipMarker = "\n[pi-guard sandbox wrapper]";
  const subagentProfile = process.env.PI_SUBAGENT_PROFILE?.trim() || undefined;
  const workerId = process.env.PI_SUBAGENT_SESSION_ID || undefined;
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
      hints: sandboxDenialHintsFor({ ruleSets }),
    });
    if (!hints.length) return result;
    const appendix = `\n\n${hints.join("\n")}`;
    const structured = result.structuredContent;
    if (
      typeof structured !== "object" ||
      structured === null ||
      Array.isArray(structured)
    )
      throw new Error("Sandboxed Bash result has no structured output");
    const priorOutput = readProperty(structured, "output");
    if (typeof priorOutput !== "string")
      throw new Error("Sandboxed Bash result has no structured output");
    const hinted = {
      ...result,
      content: [...result.content, { type: "text" as const, text: appendix }],
      structuredContent: { ...structured, output: `${priorOutput}${appendix}` },
    };
    if (!isBashToolResult(hinted))
      throw new Error("Invalid Bash result after sandbox denial hints");
    return hinted;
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
            "Worker profile selection requires PI_SUBAGENT_SESSION_ID.",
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
    const shipped = (Object.keys(ruleSetRegistry) as RuleSetName[]).map(
      (name) => ({
        value: name,
        description: shippedRuleSetDescriptions[name],
        emoji: "🧩",
      }),
    );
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
      const userOwned = Object.hasOwn(
        rawProfileConfig?.profiles ?? {},
        profile,
      );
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

  function rememberRule({
    draft,
    ctx: originalContext,
    pathTraces = [],
  }: {
    readonly draft: PendingRuleChangeDraft;
    readonly ctx: ExtensionContext;
    readonly pathTraces?: readonly BashPathReferenceTrace[];
  }): RememberDecision {
    let retainedRows: EditableRuleRow[] | undefined;
    let pruneRetainedOnNextInvocation = false;
    return async ({
      patterns,
      pathTraces: suppliedPathTraces,
      ctx = originalContext,
    }) => {
      const traces = suppliedPathTraces ?? pathTraces;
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
          pathMatch: pathRuleMatchMode({ rule: trace.pathMatches[0]?.item }),
          currentDecision: "ask",
          matchedRule: trace.pathMatches[0]
            ? `${trace.pathMatches[0].item.pattern} → ${trace.pathMatches[0].item.decision}`
            : undefined,
          matchedPattern: trace.pathMatches[0]?.item.pattern,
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
      const candidateIdentity = (candidate: AskRuleCandidate): string =>
        `${candidate.kind}\0${candidate.kind === "bash" ? "" : candidate.context}\0${candidate.requestedValue}\0${candidate.kind === "bash" ? "" : (candidate.pathMatch ?? "glob")}`;
      const rows: EditableRuleRow[] = candidates.map((candidate, index) => ({
        id: `ask-rule-${index}`,
        kind: candidate.kind,
        pattern: candidate.initialPattern,
        pathMatch: candidate.kind === "bash" ? undefined : candidate.pathMatch,
        decision: "allow",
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
  }: {
    readonly toolName: string;
    /** The immutable tool input captured at the tool-call boundary. */
    readonly input: unknown;
    readonly ctx: ExtensionContext;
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
                          decision: "allow",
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
          `This creates a catch-all rule for ${toolName} with no input clauses. It can apply to every ${toolName} request. Save it only if that broad effect is deliberate.`,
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
      return { approved: false, profileUpdated: true };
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
    if (!Object.hasOwn(rawProfileConfig?.profiles ?? {}, profile)) {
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
  pi.registerCommand("posture", {
    description: `Show or set how remaining permission requests resolve: ${[...postureNames, postureOff].join(", ")}`,
    getArgumentCompletions: (prefix: string) =>
      [...postureNames, postureOff]
        .filter((name) => name.startsWith(prefix.trim()))
        .map((name) => ({ value: name, label: name })),
    handler: async (args, ctx) => {
      const requested = args.trim();
      if (requested !== "") {
        try {
          const posture = parsePosture({ value: requested });
          postureState = { posture };
          postureRevision += 1;
          // Subagent launchers forward this variable to child sessions.
          if (posture === undefined)
            delete process.env[postureEnvironmentVariable];
          else process.env[postureEnvironmentVariable] = posture;
        } catch (error) {
          ctx.ui.notify(
            error instanceof Error ? error.message : String(error),
            "error",
          );
          return;
        }
        ctx.ui.setStatus("permissions", formatProfileStatus(activeProfile));
      }
      ctx.ui.notify(
        "error" in postureState
          ? postureState.error.message
          : postureState.posture === undefined
            ? "No posture: permission requests left after profile composition prompt."
            : `Posture: ${postureState.posture}. Permission requests left after profile composition resolve to ${postureState.posture} without prompting.`,
        "info",
      );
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

      const scopeDecision = explainSubagentScope(
        activeProfile,
        tool,
        input,
        startupCwd,
        cwd,
        policy,
        subagentPermissibleRules,
      );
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
      const explanation = explainPermission({
        policy,
        profileName: activeProfile,
        tool,
        input: evaluatedInput,
        cwd,
        startupCwd,
        rawConfig: rawProfileConfig,
        implicitAskDecision:
          policyConfig.profiles[activeProfile].runtime.implicitAskDecision,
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
    // A current local save may intentionally leave another request row as ASK.
    // Preserve only that operation's local callback across its top-level retry;
    // external changes return stale before a callback result is accepted.
    let rememberedBashRule: RememberDecision | undefined;
    let rememberedPathRule: RememberDecision | undefined;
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

        if (isToolCallEventType("bash", event)) {
          sandboxApprovals.delete(event.toolCallId);
          const command = event.input.command ?? "";
          const effectiveCwd = ctx.cwd ?? startupCwd;
          const scopeDecision = decideSubagentBashScope(
            command,
            startupCwd,
            effectiveCwd,
            policy,
            subagentPermissibleRules,
          );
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
          if (gateResult) return gateResult;

          if (sandboxResolution.kind === "active") {
            sandboxApprovals.set(event.toolCallId, {
              command: event.input.command,
              cwd: effectiveCwd,
              revision: evaluatedRevision,
              spec: structuredClone(sandboxResolution.spec),
            });
          }
          return undefined;
        }

        if (isToolCallEventType("grep", event)) {
          const reason = injectGrepProtectedPathGlob({
            input: event.input,
            cwd: ctx.cwd ?? startupCwd,
            // Pi spawns the tool's ripgrep in its own working directory.
            searchCwd: process.cwd(),
            startupCwd,
            protectedPathRules: policy.protectedPathRules ?? [],
          });
          if (reason) return { block: true, reason };
        }

        if (!isPathToolName(event.toolName)) {
          // A custom tool without rules is an implicit ASK, never a bypass:
          // the profile's implicit-ASK resolution decides it like any other.
          const customRules = customToolRules({
            policy,
            toolName: event.toolName,
          });
          const evaluatedRevision = profileConfigRevision;
          const evaluatedProfile = activeProfile;
          const userOwned = Object.hasOwn(
            rawProfileConfig?.profiles ?? {},
            activeProfile,
          );
          return await gateCustomTool({
            toolName: event.toolName,
            input: originalInput,
            rules: customRules,
            implicitAskDecision,
            posture: currentPosture,
            ctx,
            // Durable authoring is offered only for a writable local profile;
            // Allow once and Reject never depend on it.
            remember: userOwned
              ? (rememberedCustomRule ??= rememberCustomToolRules({
                  toolName: event.toolName,
                  input: originalInput,
                  ctx,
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

        const rules = isReadToolName(event.toolName)
          ? policy.readPaths
          : isWriteToolName(event.toolName)
            ? policy.writePaths
            : undefined;
        if (!rules) return undefined;

        const requestedPath = toolPath(event.toolName, event.input);
        const absolutePath = resolveToolPath({
          requestedPath,
          cwd: ctx.cwd ?? startupCwd,
        });
        if (
          (event.toolName === "edit" || event.toolName === "write") &&
          subagentPermissibleRules
        ) {
          const scopeDecision = evaluatePathByPattern(
            absolutePath,
            startupCwd,
            subagentPermissibleRules,
            "deny",
            event.toolName,
            policy.protectedPathRules ?? [],
          );
          if (scopeDecision.decision !== "allow") {
            return {
              block: true,
              reason: appendPolicySteering({
                reason: `${event.toolName} denied: path is outside PI_SUBAGENT_PERMISSIBLE_GLOBS: ${displayPath(absolutePath, startupCwd)}`,
                rules: [scopeDecision.rule],
              }),
            };
          }
        }
        const policyDecision = evaluatePathByPattern(
          absolutePath,
          startupCwd,
          rules,
          "allow",
          event.toolName,
          policy.protectedPathRules ?? [],
        );
        const matchPath = policyDecision.matchPath;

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
          const pathRule = (rememberedPathRule ??= rememberRule({
            draft: {
              kind: isReadToolName(event.toolName) ? "read" : "write",
              pattern: displayPath(policyDecision.decidedPath, startupCwd),
              contexts: [event.toolName],
              pathMatch: pathRuleMatchMode({
                rule: policyDecision.trace?.pathMatches[0]?.item,
              }),
              requestedValue: policyDecision.decidedPath,
              source: `${event.toolName} tool`,
              matchedRule: policyDecision.trace?.pathMatches[0]
                ? `${policyDecision.trace.pathMatches[0].item.pattern} → ${policyDecision.trace.pathMatches[0].item.decision}`
                : undefined,
              matchedPattern:
                policyDecision.trace?.pathMatches[0]?.item.pattern,
            },
            ctx,
          }));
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
            kind: isReadToolName(event.toolName) ? "read" : "write",
            title: `${isReadToolName(event.toolName) ? "Read" : "Write"} path permission request`,
            message: `${event.toolName} wants to access:\n${absolutePath}${policyDecision.reachedPath === absolutePath ? "" : `\n\n${reachedPathHeading}\n${policyDecision.reachedPath}`}\n\nMatched policy path:\n${matchPath}`,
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
                rules: [policyDecision.rule],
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

function isOpaqueInterpreterCommand(command: string): boolean {
  // These flags place program source in an argument. Optional interpreter
  // flags (for example `node --input-type=module -e`) remain part of the
  // invocation rather than becoming shell path operands.
  return /^(?:env\s+)?(?:node(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:-e|--eval|-p|--print)|python(?:3)?(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:-c|--command)|ruby\s+(?:-e|--eval)|perl\s+(?:-e|--eval))\b/.test(
    command.trim(),
  );
}

/** Detect shell composition while ignoring quoted interpreter source. */
function hasShellControlSyntax(command: string): boolean {
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const character of command) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (
      character === ";" ||
      character === "|" ||
      character === "&" ||
      character === "{" ||
      character === "}" ||
      character === "(" ||
      character === ")" ||
      character === "`" ||
      character === "<" ||
      character === ">"
    ) {
      return true;
    }
  }
  return false;
}

function pathAnalysisSegments(command: string): string[] {
  // A plain semicolon list has unconditional, current-shell CWD semantics.
  // Keep structured constructs intact so the AST analyzer can preserve scope
  // and reject uncertain control flow conservatively. Structured constructs
  // also use semicolons, so detect their keywords as well as their operators.
  const structuredShellKeywords =
    /\b(?:if|then|else|elif|fi|case|esac|for|select|while|until|do|done|function|time|coproc)\b/;
  if (
    command.includes(";") &&
    !/[(){}|&$`]/.test(command) &&
    !structuredShellKeywords.test(command)
  ) {
    return splitShellCommands(command);
  }
  return [command];
}

/**
 * Interpreter source is opaque to the shell path parser, but only for that
 * individual command segment. Later shell commands must still be analyzed.
 */
function effectivePathAnalysisSegments(command: string): string[] {
  return pathAnalysisSegments(command).map((segment) =>
    isOpaqueInterpreterCommand(segment) ? "" : segment,
  );
}

function explainSubagentScope(
  profile: string,
  tool: string,
  input: string,
  startupCwd: string,
  cwd: string,
  policy: ProfilePolicy,
  subagentPermissibleRules: Rule[] | undefined,
): PermissionExplanation | undefined {
  if (!subagentPermissibleRules) return undefined;

  let matchedRule: Rule | undefined;
  if (tool === "bash") {
    const scopedPolicy = {
      ...policy,
      readPaths: subagentPermissibleRules,
      writePaths: subagentPermissibleRules,
    };
    const decision = decideBashPathReferences(
      effectivePathAnalysisSegments(input),
      startupCwd,
      cwd,
      scopedPolicy,
      policy.protectedPathRules ?? [],
    );
    if (!decision || decision.decision === "allow") return undefined;
    matchedRule = decision.rule;
  } else if (tool === "edit" || tool === "write") {
    const absolutePath = resolveToolPath({ requestedPath: input, cwd });
    const decision = evaluatePathByPattern(
      absolutePath,
      startupCwd,
      subagentPermissibleRules,
      "deny",
      tool,
      policy.protectedPathRules ?? [],
    );
    if (decision.decision === "allow") return undefined;
    matchedRule = decision.rule;
  } else {
    return undefined;
  }

  const winner = matchedRule
    ? {
        pattern: matchedRule.pattern,
        decision: matchedRule.decision,
        score: rankedPathRuleSpecificity({ rule: matchedRule }),
        index: subagentPermissibleRules.indexOf(matchedRule),
      }
    : undefined;
  return {
    tool,
    input,
    profile,
    compositionChain: [],
    decision: "deny",
    winner,
    matches: winner ? [winner] : [],
    protectedOverride: undefined,
    notes: [
      "PI_SUBAGENT_PERMISSIBLE_GLOBS narrows this subagent to its declared paths and denies this request.",
    ],
    fallback: "deny",
  };
}

function decideSubagentBashScope(
  command: string,
  startupCwd: string,
  cwd: string,
  policy: ProfilePolicy,
  subagentPermissibleRules: Rule[] | undefined,
) {
  if (!subagentPermissibleRules) return undefined;
  // Bash operands are gated by writePaths, while cd targets follow readPaths;
  // replace both so navigation cannot escape the declared scope either.
  const scopedPolicy = {
    ...policy,
    readPaths: subagentPermissibleRules,
    writePaths: subagentPermissibleRules,
  };
  const decision = decideBashPathReferences(
    effectivePathAnalysisSegments(command),
    startupCwd,
    cwd,
    scopedPolicy,
    policy.protectedPathRules ?? [],
  );
  if (!decision || decision.decision === "allow") return undefined;

  return {
    block: true,
    reason: appendPolicySteering({
      reason: `Bash path reference denied: path is outside PI_SUBAGENT_PERMISSIBLE_GLOBS.\n\nPath:\n${decision.path}\n\nMatched policy path:\n${decision.matchPath}`,
      rules: [decision.rule],
    }),
  };
}

type BashGateEvaluation = {
  parseErrors: ReturnType<typeof classifyShell>["errors"];
  commands: string[];
  segments: string[];
  protectedPathDecision: ReturnType<typeof decideProtectedBashPathReferences>;
  readValidationError: string | undefined;
  pathDecision: ReturnType<typeof decideBashPathReferences>;
  pathTrace?: BashPathReferenceTrace;
  pathTraces: readonly BashPathReferenceTrace[];
  nonAuthorableAsks: readonly string[];
  commandDecisions: PolicyDecision[];
};

/**
 * Evaluate every policy stage used by Bash enforcement without interacting
 * with the user. Both `gateBash` and `/permissions explain` consume this
 * result so the displayed first gate cannot drift from the real gate.
 */
function evaluateBashGate(
  command: string,
  startupCwd: string,
  cwd: string,
  activePolicy: ProfilePolicy,
): BashGateEvaluation {
  const parseErrors = classifyShell(command).errors;
  const segments = extractShellCommands(command).filter((segment) =>
    Boolean(normalizeCommandForDecision(segment)),
  );
  const commands = segments.map(normalizeCommandForDecision);
  const pathSegments = effectivePathAnalysisSegments(command);
  const protectedPathDecision = decideProtectedBashPathReferences(
    pathSegments,
    startupCwd,
    cwd,
    activePolicy.protectedPathRules ?? [],
  );
  // Inline interpreter source is not shell syntax and can contain arbitrary
  // filesystem APIs. The kernel sandbox, rather than a brittle source parser,
  // contains it. Mixed shell composition is rejected before this evaluation.
  const readValidationError = isOpaqueInterpreterCommand(command)
    ? undefined
    : validateReadCommands({
        command,
        commandSegments: commands,
        protectedPathRules: activePolicy.protectedPathRules ?? [],
      });
  // A path-level deny must win over an earlier ask.
  const deniedPathAnalysis = analyzeBashPathReferences(
    pathSegments,
    startupCwd,
    cwd,
    activePolicy,
    activePolicy.protectedPathRules ?? [],
    false,
  );
  const pathAnalysis = deniedPathAnalysis.decision
    ? deniedPathAnalysis
    : analyzeBashPathReferences(
        pathSegments,
        startupCwd,
        cwd,
        activePolicy,
        activePolicy.protectedPathRules ?? [],
      );
  const pathDecision = deniedPathAnalysis.decision ?? pathAnalysis.decision;
  const pathTrace = deniedPathAnalysis.decision
    ? deniedPathAnalysis.trace
    : (pathAnalysis.trace ?? deniedPathAnalysis.trace);
  const commandDecisions =
    segments.length > 0
      ? segments.map((segment) => evaluateBash({ segment, activePolicy }))
      : [evaluateBash({ segment: "", activePolicy })];
  // Keep the decision's short-circuit semantics, but collect the complete
  // concrete trace separately for the request-level ASK editor. This avoids
  // re-analyzing (and potentially resolving relative paths differently) in
  // the UI callback.
  const allPathAnalysis = analyzeBashPathReferences(
    pathSegments,
    startupCwd,
    cwd,
    activePolicy,
    activePolicy.protectedPathRules ?? [],
    false,
  );
  const pathTraces = allPathAnalysis.traces;
  const nonAuthorableAsks = [
    ...new Set([
      ...pathAnalysis.nonAuthorableAsks,
      ...allPathAnalysis.nonAuthorableAsks,
    ]),
  ];

  return {
    parseErrors,
    commands,
    segments,
    protectedPathDecision,
    readValidationError,
    pathDecision,
    pathTrace,
    pathTraces,
    nonAuthorableAsks,
    commandDecisions,
  };
}

function formatBashAskMessage({
  command,
  evaluation,
  implicitAskDecision,
}: {
  command: string;
  evaluation: BashGateEvaluation;
  implicitAskDecision: ImplicitAskDecision;
}): string {
  const reasons: string[] = [];
  if (implicitAskDecision !== "allow") {
    reasons.push(
      ...evaluation.parseErrors.map(
        (error) =>
          `- Parse uncertainty at offset ${error.pos}: ${error.message}`,
      ),
      ...evaluation.nonAuthorableAsks.map(
        (reference) => `- Dynamic or opaque filesystem reference: ${reference}`,
      ),
    );
  }
  evaluation.commandDecisions.forEach(({ decision, rule }, index) => {
    if (decision !== "ask") return;
    reasons.push(
      `- Command ${evaluation.commands[index] ?? "(no parsed command)"}: ${
        rule
          ? `matched ASK rule: ${rule.pattern}`
          : "no command rule matched (default ASK)"
      }`,
    );
  });
  reasons.push(
    ...evaluation.pathTraces
      .filter((trace) => trace.decision === "ask")
      .map(
        (trace) =>
          `- ${trace.kind} path · context ${trace.context}: ${trace.path}${trace.reachedPath === undefined ? "" : `\n  ${reachedPathHeading} ${trace.reachedPath}`}\n  Matched: ${trace.matchPath}`,
      ),
  );
  const segments = evaluation.commandDecisions.map(
    ({ decision }, index) =>
      `${index + 1}. [${formatDecision(decision)}] ${evaluation.commands[index] ?? "(no parsed command)"}`,
  );
  return `Overall decision: ASK\n\nReasons approval is required:\n${reasons.join("\n")}\n\nRaw command:\n${command}\n\nCommand-rule decisions only:\n${segments.join("\n") || "(no parsed command segments)"}`;
}

/**
 * The Bash gate's complete decision, before any prompt. Both `gateBash` and
 * `/permissions explain` use it, so the explained decision and its order of
 * checks cannot drift from enforcement.
 */
type BashGateResolution =
  | {
      readonly kind: "deny";
      readonly decidedBy:
        | "opaque-interpreter"
        | "protected-path"
        | "read-validation"
        | "path-rule"
        | "command-rule"
        | "parse-error"
        | "opaque-path";
      /** The complete block reason, including policy steering. */
      readonly reason: string;
    }
  /** Shell parse uncertainty left as an ASK after composition. */
  | { readonly kind: "ask"; readonly decidedBy: "parse-error" }
  /** Path or command ASK rules left after composition. */
  | {
      readonly kind: "ask";
      readonly decidedBy: "path-rule" | "command-rule";
      readonly askPaths: readonly BashPathReferenceTrace[];
    }
  | { readonly kind: "allow" };

/** A resolution, plus the evaluation it came from when one ran. */
type ResolvedBashGate =
  | {
      /** Refused before evaluation: the command is never parsed. */
      readonly resolution: BashGateResolution & { readonly kind: "deny" };
      readonly evaluation: undefined;
    }
  | {
      readonly resolution: BashGateResolution;
      readonly evaluation: BashGateEvaluation;
    };

function resolveBashGate({
  command,
  startupCwd,
  cwd,
  activePolicy,
  implicitAskDecision,
}: {
  readonly command: string;
  readonly startupCwd: string;
  readonly cwd: string;
  readonly activePolicy: ProfilePolicy;
  readonly implicitAskDecision: ImplicitAskDecision;
}): ResolvedBashGate {
  if (isOpaqueInterpreterCommand(command) && hasShellControlSyntax(command))
    return {
      resolution: {
        kind: "deny",
        decidedBy: "opaque-interpreter",
        reason:
          "Opaque interpreter commands cannot be combined with shell control syntax; split the interpreter invocation from subsequent shell commands.",
      },
      evaluation: undefined,
    };
  const evaluation = evaluateBashGate(command, startupCwd, cwd, activePolicy);
  return {
    resolution: resolveBashEvaluation({
      command,
      evaluation,
      activePolicy,
      implicitAskDecision,
    }),
    evaluation,
  };
}

function resolveBashEvaluation({
  command,
  evaluation,
  activePolicy,
  implicitAskDecision,
}: {
  readonly command: string;
  readonly evaluation: BashGateEvaluation;
  readonly activePolicy: ProfilePolicy;
  readonly implicitAskDecision: ImplicitAskDecision;
}): BashGateResolution {
  const {
    parseErrors,
    protectedPathDecision,
    readValidationError,
    pathDecision,
    commandDecisions: decisions,
  } = evaluation;
  if (protectedPathDecision)
    return {
      kind: "deny",
      decidedBy: "protected-path",
      reason: appendPolicySteering({
        reason: `Bash path reference denied by protected-path policy.\n\nRaw command:\n${command}\n\nPath:\n${protectedPathDecision.path}\n\nMatched protected path:\n${protectedPathDecision.matchPath}`,
        rules: [protectedPathDecision.rule],
      }),
    };
  if (readValidationError)
    return {
      kind: "deny",
      decidedBy: "read-validation",
      reason: `Shell read command denied: ${readValidationError}\n\nUse Pi's read tool for concrete files, grep for content searches, or find followed by explicit read calls.`,
    };
  if (pathDecision?.decision === "deny")
    return {
      kind: "deny",
      decidedBy: "path-rule",
      reason: appendPolicySteering({
        reason: `Bash path reference denied by policy.\n\nRaw command:\n${command}\n\nParsed command segments:\n${formatParsedCommands(command, activePolicy)}\n\nPath:\n${pathDecision.path}\n\nMatched policy path:\n${pathDecision.matchPath}`,
        rules: [pathDecision.rule],
      }),
    };
  // Complete command denies before presenting any path ASK. A save flow must
  // never suggest that an unrelated path rule can override this deny.
  if (decisions.some(({ decision }) => decision === "deny"))
    return {
      kind: "deny",
      decidedBy: "command-rule",
      reason: appendPolicySteering({
        reason: `${denialReasons.explicitCommandRule}\n\nRaw command:\n${command}\n\nParsed command segments:\n${formatParsedCommands(command, activePolicy)}`,
        rules: decisions
          .filter(({ decision }) => decision === "deny")
          .map(({ rule }) => rule),
      }),
    };
  // Parse uncertainty is a synthesized, non-authorable ASK that composition
  // resolves first. An implicit allow resolves only that synthesized ASK, so
  // continue below to enforce any explicit ASK rules.
  if (parseErrors.length > 0 && implicitAskDecision === "deny")
    return {
      kind: "deny",
      decidedBy: "parse-error",
      reason:
        "Bash command denied: it could not be classified completely and this profile denies implicit permission requests.",
    };
  if (parseErrors.length > 0 && implicitAskDecision === "ask")
    return { kind: "ask", decidedBy: "parse-error" };
  if (evaluation.nonAuthorableAsks.length > 0 && implicitAskDecision === "deny")
    return {
      kind: "deny",
      decidedBy: "opaque-path",
      reason: `Bash command denied: it has dynamic or opaque path references and this profile denies implicit permission requests.\n\nNon-authorable path uncertainty:\n${evaluation.nonAuthorableAsks.join("\n")}`,
    };
  // An implicit allow resolves only the synthesized path ASK. Explicit path
  // and command ASK rules still require approval.
  const implicitPathAsk =
    pathDecision?.decision === "ask" &&
    evaluation.nonAuthorableAsks.includes(pathDecision.path);
  const askPaths = evaluation.pathTraces.filter(
    (trace) => trace.decision === "ask",
  );
  const pathAsk =
    pathDecision?.decision === "ask" &&
    !(implicitPathAsk && implicitAskDecision === "allow");
  if (
    pathAsk ||
    askPaths.length > 0 ||
    decisions.some(({ decision }) => decision === "ask")
  )
    return {
      kind: "ask",
      decidedBy: pathAsk || askPaths.length > 0 ? "path-rule" : "command-rule",
      askPaths,
    };
  return { kind: "allow" };
}

export async function gateBash({
  command,
  startupCwd,
  ctx,
  activePolicy,
  implicitAskDecision,
  posture,
  remember,
  refreshAfterUiAwait,
}: {
  readonly command: string;
  readonly startupCwd: string;
  readonly ctx: ExtensionContext;
  readonly activePolicy: ProfilePolicy;
  /** Runtime decision for ASK states not represented by an authorable rule. */
  readonly implicitAskDecision: ImplicitAskDecision;
  /** Reads the posture that resolves ASKs left after composition. */
  readonly posture: PostureReader;
  readonly remember?: RememberDecision;
  readonly refreshAfterUiAwait?: RefreshAfterUiAwait;
}) {
  const resolved = resolveBashGate({
    command,
    startupCwd,
    cwd: ctx.cwd ?? startupCwd,
    activePolicy,
    implicitAskDecision,
  });
  if (resolved.evaluation === undefined)
    return { block: true, reason: resolved.resolution.reason };
  const { resolution, evaluation } = resolved;
  if (resolution.kind === "deny")
    return { block: true, reason: resolution.reason };
  if (resolution.kind === "allow") return undefined;

  const { parseErrors, pathDecision, commands } = evaluation;
  const decisions = evaluation.commandDecisions;
  if (resolution.decidedBy === "parse-error") {
    const details = parseErrors
      .map((error) => `- offset ${error.pos}: ${error.message}`)
      .join("\n");
    const approval = await confirmOrBlock({
      ctx,
      posture,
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
    if (approval.approved) return undefined;
    return {
      block: true,
      reason: notApprovedReason({
        reason: `Bash command was not approved because it could not be classified completely,\n\n${details}`,
        approval,
      }),
    };
  }

  const { askPaths } = resolution;
  const approval = await confirmOrBlock({
    ctx,
    posture,
    kind: "bash",
    title: explicitBashPermissionTitle,
    message: formatBashAskMessage({
      command,
      evaluation,
      implicitAskDecision,
    }),
    remember:
      parseErrors.length === 0 &&
      remember &&
      // Any unresolved opaque/dynamic path is required for this request but
      // cannot be represented truthfully as a durable rule.
      evaluation.nonAuthorableAsks.length === 0 &&
      (decisions.some(({ decision }) => decision === "ask") ||
        askPaths.length > 0)
        ? ({ ctx }) =>
            remember({
              ctx,
              patterns: commands.filter(
                (_item, index) => decisions[index]?.decision === "ask",
              ),
              pathTraces: askPaths,
            })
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
  if (approval.approved) return undefined;
  return {
    block: true,
    reason: notApprovedReason({
      reason:
        pathDecision?.decision === "ask"
          ? `Bash path reference was not approved: ${pathDecision.path}`
          : `Command was not approved: ${command}`,
      approval,
      rules: [
        ...new Set([
          pathDecision?.rule,
          ...askPaths.map((trace) => trace.pathMatches[0]?.item),
          ...decisions
            .filter(({ decision }) => decision === "ask")
            .map(({ rule }) => rule),
        ]),
      ],
    }),
  };
}

export function decideBash(
  command: string,
  activePolicy = defaultPolicy,
): Decision {
  return evaluateBash({ segment: command, activePolicy }).decision;
}

function pathRuleMatchMode({
  rule,
}: {
  readonly rule: PathRule | undefined;
}): Extract<AskRuleCandidate, { kind: "read" | "write" }>["pathMatch"] {
  return rule && "pathMatch" in rule ? rule.pathMatch : undefined;
}

export type RuleExplanation = {
  pathMatch?:
    Extract<AskRuleCandidate, { kind: "read" | "write" }>["pathMatch"] | "glob";
  pattern: string;
  decision: Decision;
  score: Specificity;
  index: number;
  tiebreak?: "literal-segments" | "literal-characters" | "composition-order";
};

type DisplayableRule = {
  decision: Decision;
  pattern?: string;
  match?: Record<string, string>;
  pathMatch?: Extract<
    AskRuleCandidate,
    { kind: "read" | "write" }
  >["pathMatch"];
};

export type PermissionExplanation = {
  tool: string;
  input: string;
  profile: string;
  compositionChain: string[];
  decision: Decision;
  winner?: RuleExplanation;
  matches: RuleExplanation[];
  pathWinner?: RuleExplanation;
  pathMatches?: RuleExplanation[];
  protectedOverride?: {
    decision: "allow" | "deny";
    pattern: string;
    guidance?: string;
  };
  protectedMatches?: RuleExplanation[];
  notes: string[];
  fallback: Decision;
};

function evaluateBash({
  segment,
  activePolicy,
}: {
  segment: string;
  activePolicy: ProfilePolicy;
}): PolicyDecision {
  const winner = rankCommandRules({
    segment,
    rules: activePolicy.tools.bash ?? [],
  })[0];
  return {
    decision: winner?.item.decision ?? "ask",
    rule: winner?.item,
  };
}

/**
 * Explain a decision exactly as the permission gate makes it: composition
 * decides allow, deny, or ASK, and a session posture resolves a remaining ASK.
 */
export function explainPermission({
  posture,
  ...request
}: Parameters<typeof explainComposedDecision>[0] & {
  readonly posture?: Posture;
}): PermissionExplanation {
  const explanation = explainComposedDecision(request);
  if (explanation.decision !== "ask" || posture === undefined)
    return explanation;
  return {
    ...explanation,
    decision: posture,
    notes: [
      ...explanation.notes,
      `This session's ${posture} posture resolves the remaining ASK to ${posture}.`,
    ],
  };
}

function explainComposedDecision({
  policy,
  profileName,
  tool,
  input,
  cwd = process.cwd(),
  startupCwd = cwd,
  rawConfig,
  implicitAskDecision = "ask",
}: {
  readonly policy: ProfilePolicy;
  readonly profileName: string;
  readonly tool: string;
  readonly input: string;
  readonly cwd?: string;
  readonly startupCwd?: string;
  readonly rawConfig?: RawProfileConfig;
  /** The profile's resolved implicit-ASK decision ("ask" without transforms). */
  readonly implicitAskDecision?: ImplicitAskDecision;
}): PermissionExplanation {
  const compositionChain = resolveCompositionChain(profileName, rawConfig);

  if (tool === "bash") {
    return explainBashPermission({
      policy,
      profileName,
      input,
      cwd,
      startupCwd,
      compositionChain,
      implicitAskDecision,
    });
  }

  if (isPathToolName(tool)) {
    const rules: readonly PathRule[] = isReadToolName(tool)
      ? policy.readPaths
      : isWriteToolName(tool)
        ? policy.writePaths
        : [];
    const context: PathContext = isReadToolName(tool) ? tool : tool;
    const fallback: Decision = "allow";
    const requestedPath = toolPath(tool, { path: input }) ?? input;
    const absolutePath = resolveToolPath({ requestedPath, cwd });
    // The gate's own evaluation, so the explanation follows links and
    // reports an unresolvable path exactly as enforcement decides them:
    // the protected stage alone, then every rule on both paths.
    const protectedStage = evaluatePathByPattern(
      absolutePath,
      startupCwd,
      [],
      "allow",
      context,
      policy.protectedPathRules ?? [],
    );
    const decided = evaluatePathByPattern(
      absolutePath,
      startupCwd,
      [...rules],
      fallback,
      context,
      policy.protectedPathRules ?? [],
    );
    const ranked = decided.trace?.pathMatches;
    if (ranked === undefined)
      throw new Error(`Path evaluation returned no trace for ${absolutePath}`);
    const winner = ranked[0];
    const protectedRanked = protectedStage.trace?.protectedMatches;
    if (protectedRanked === undefined)
      throw new Error(`Path evaluation returned no trace for ${absolutePath}`);
    const protectedWinner = protectedRanked[0];
    const protectedOverride =
      protectedStage.decision === "deny"
        ? protectedPathLayerDecision(protectedStage).protectedOverride
        : protectedWinner
          ? protectedOverrideExplanation({ rule: protectedWinner.item })
          : undefined;

    return {
      tool,
      input,
      profile: profileName,
      compositionChain,
      decision: decided.decision,
      winner: winner ? ruleExplanation(winner) : undefined,
      matches: ranked.map(ruleExplanation),
      protectedOverride,
      protectedMatches: protectedRanked.map(ruleExplanation),
      notes: [],
      fallback,
    };
  }

  // Unmatched custom tools are implicit ASKs resolved by the profile, exactly
  // as the tool_call gate resolves them.
  const ranked = rankCustomToolRules(
    input,
    customToolRules({ policy, toolName: tool }),
  );
  const winner = ranked[0];
  return {
    tool,
    input,
    profile: profileName,
    compositionChain,
    decision: winner?.item.decision ?? implicitAskDecision,
    winner: winner ? ruleExplanation(winner) : undefined,
    matches: ranked.map(ruleExplanation),
    protectedOverride: undefined,
    notes: winner
      ? []
      : [
          `No custom tool policy matched '${tool}'; the implicit ASK resolves as ${implicitAskDecision}.`,
        ],
    fallback: implicitAskDecision,
  };
}

type BashSegmentExplanation = {
  segment: string;
  command: string;
  decision: Decision;
  winner?: RankedItem<Rule>;
  matches: RankedItem<Rule>[];
};

type BashPathLayerDecision = {
  decision: Decision;
  decidedBy: "protected-path" | "path-rule";
  protectedOverride?: PermissionExplanation["protectedOverride"];
  pathRule?: { decision: Decision; pattern: string; guidance?: string };
};

function explainBashPermission({
  policy,
  profileName,
  input,
  cwd,
  startupCwd,
  compositionChain,
  implicitAskDecision,
}: {
  readonly policy: ProfilePolicy;
  readonly profileName: string;
  readonly input: string;
  readonly cwd: string;
  readonly startupCwd: string;
  readonly compositionChain: string[];
  readonly implicitAskDecision: ImplicitAskDecision;
}): PermissionExplanation {
  // The same resolution, in the same order, as gateBash.
  const { resolution, evaluation } = resolveBashGate({
    command: input,
    startupCwd,
    cwd,
    activePolicy: policy,
    implicitAskDecision,
  });
  if (evaluation === undefined)
    return {
      tool: "bash",
      input,
      profile: profileName,
      compositionChain,
      decision: "deny",
      winner: undefined,
      matches: [],
      protectedOverride: undefined,
      notes: [resolution.reason],
      fallback: "ask",
    };
  const commands = evaluation.commands.length > 0 ? evaluation.commands : [""];
  const rules = policy.tools.bash ?? [];
  const fallback: Decision = "ask";
  const { protectedPathDecision, pathDecision, pathTrace } = evaluation;
  const pathLayer = protectedPathDecision
    ? protectedPathLayerDecision(protectedPathDecision)
    : pathDecision && pathDecision.decision !== "allow"
      ? {
          decision: pathDecision.decision,
          decidedBy: "path-rule" as const,
          pathRule: {
            decision: pathDecision.decision,
            pattern: pathDecision.rule?.pattern ?? pathDecision.matchPath,
            guidance: pathDecision.rule?.guidance,
          },
        }
      : undefined;

  const segmentExplanations: BashSegmentExplanation[] = commands.map(
    (command, index) => {
      const ranked = rankCommandRules({
        segment: evaluation.segments[index] ?? "",
        rules,
      });
      const winner = ranked[0];
      return {
        segment: command,
        command,
        decision: evaluation.commandDecisions[index]?.decision ?? fallback,
        winner,
        matches: ranked,
      };
    },
  );

  const mostRestrictiveCommand = segmentExplanations.reduce(
    (most, current) =>
      decisionStrictness[current.decision] > decisionStrictness[most.decision]
        ? current
        : most,
    segmentExplanations[0],
  );

  const finalDecision: Decision = resolution.kind;
  const decidedBy =
    resolution.kind === "allow" ? "command-rule" : resolution.decidedBy;

  const bashPathExplanation = pathTrace
    ? {
        protectedMatches: pathTrace.protectedMatches.map(ruleExplanation),
        pathWinner: pathTrace.pathMatches[0]
          ? ruleExplanation(pathTrace.pathMatches[0])
          : undefined,
        pathMatches: pathTrace.pathMatches.map(ruleExplanation),
        protectedOverride: pathTrace.protectedMatches[0]
          ? protectedOverrideExplanation({
              rule: pathTrace.protectedMatches[0].item,
            })
          : undefined,
      }
    : {
        protectedMatches: undefined,
        pathWinner: undefined,
        pathMatches: undefined,
        protectedOverride: undefined,
      };

  const notes: string[] = [];
  if (segmentExplanations.length > 1) {
    notes.push(
      `Compound command with ${segmentExplanations.length} segments; showing the most restrictive decision.`,
    );
  }
  // Notes follow the shared resolution, so they cannot contradict it.
  if (resolution.kind === "deny") notes.push(resolution.reason);
  if (decidedBy === "path-rule" && pathLayer?.pathRule) {
    notes.push(
      `Bash path-reference rule: [${pathLayer.pathRule.decision}] ${pathLayer.pathRule.pattern}`,
    );
  }

  if (resolution.kind === "ask" && resolution.decidedBy === "parse-error")
    notes.push(
      "Shell parse/classification errors require approval before policy evaluation of ordinary rules; non-interactive execution blocks.",
    );

  return {
    tool: "bash",
    input,
    profile: profileName,
    compositionChain,
    decision: finalDecision,
    winner:
      decidedBy === "command-rule" && mostRestrictiveCommand.winner
        ? ruleExplanation(mostRestrictiveCommand.winner)
        : undefined,
    matches: mostRestrictiveCommand.matches.map(ruleExplanation),
    protectedOverride:
      pathLayer?.protectedOverride ?? bashPathExplanation.protectedOverride,
    protectedMatches: bashPathExplanation.protectedMatches,
    pathWinner: bashPathExplanation.pathWinner,
    pathMatches: bashPathExplanation.pathMatches,
    notes,
    fallback,
  };
}

function resolveCompositionChain(
  profileName: string,
  rawConfig?: RawProfileConfig,
): string[] {
  const definitions = rawConfig?.profiles ?? loadRawProfileConfig({})?.profiles;
  const resolving = new Set<string>();

  const resolve = (name: string): string[] => {
    const builtinChain = builtinCompositionChain({ name });
    if (builtinChain) return [...builtinChain];
    if (isCompositionFragmentName({ name })) {
      return [name];
    }

    const definition = definitions?.[name];
    if (!definition || resolving.has(name)) return [name];

    resolving.add(name);
    const chain = [
      ...(definition.extends ?? []).flatMap(resolve),
      ...(definition.transforms ?? []),
      `custom profile: ${name}`,
    ];
    resolving.delete(name);
    return chain;
  };

  return resolve(profileName);
}

const argumentPolicies = {
  "date-display": isDateDisplayCommand,
  "xcode-development": isXcodeDevelopmentCommand,
} satisfies Record<
  NonNullable<Rule["argumentPolicy"]>,
  (args: { command: string }) => boolean
>;

function rankCommandRules({
  segment,
  rules,
}: {
  segment: string;
  rules: readonly Rule[];
}): RankedItem<Rule>[] {
  const command = normalizeCommandForDecision(segment);
  return rankMatchingRules(
    rules,
    (rule) =>
      matchesCommandPattern(rule.pattern, command) &&
      (rule.argumentPolicy === undefined ||
        argumentPolicies[rule.argumentPolicy]({ command: segment })),
    (rule) => commandPatternSpecificity(rule.pattern),
  );
}

function rankCustomToolRules(
  input: string,
  rules: readonly CustomToolRule[],
): RankedItem<CustomToolRule>[] {
  const parsedInput = safeJsonParse(input) ?? input;
  return rankMatchingRules(
    rules,
    (rule) => customToolRuleMatches(rule, parsedInput),
    (rule) => customToolMatchSpecificity(rule.match),
  );
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function ruleExplanation<T extends DisplayableRule>(
  ranked: RankedItem<T>,
): RuleExplanation {
  return {
    pattern:
      ranked.item.pattern ??
      (ranked.item.match ? JSON.stringify(ranked.item.match) : "(catch-all)"),
    pathMatch: ranked.item.pathMatch ?? "glob",
    decision: ranked.item.decision,
    score: ranked.score,
    index: ranked.index,
    tiebreak: ranked.tiebreak,
  };
}

/** Explain a protected winner with the guidance a deny would return. */
function protectedOverrideExplanation({
  rule,
}: {
  readonly rule: ProtectedPathRule;
}): NonNullable<PermissionExplanation["protectedOverride"]> {
  return {
    decision: rule.decision,
    pattern: rule.pattern,
    guidance:
      rule.decision === "deny"
        ? protectedPathGuidance({ authoredGuidance: rule.guidance })
        : rule.guidance,
  };
}

function protectedPathLayerDecision(decision: {
  rule?: PathRule;
  matchPath: string;
}): BashPathLayerDecision {
  return {
    decision: "deny",
    decidedBy: "protected-path",
    protectedOverride: {
      decision: "deny",
      pattern: decision.rule?.pattern ?? decision.matchPath,
      guidance: decision.rule?.guidance,
    },
  };
}

/** The lines every explanation opens with. */
function explanationHeader({
  profile,
  compositionChain,
  tool,
  input,
  decision,
}: Pick<
  PermissionExplanation,
  "profile" | "compositionChain" | "tool" | "input" | "decision"
>): string[] {
  return [
    `Profile: ${profile}`,
    ...(compositionChain.length > 0
      ? [`Composition: ${compositionChain.join(" → ")}`]
      : []),
    `Tool: ${tool}`,
    `Input: ${input}`,
    `Decision: ${decision}`,
  ];
}

/** An explanation for a search the gate denies before evaluating it. */
export function formatSearchExclusionDenial({
  profile,
  tool,
  input,
  reason,
}: {
  readonly profile: string;
  readonly tool: string;
  readonly input: string;
  readonly reason: string;
}): string {
  return [
    ...explanationHeader({
      profile,
      compositionChain: [],
      tool,
      input,
      decision: "deny",
    }),
    "",
    reason,
  ].join("\n");
}

export function formatExplanation(explanation: PermissionExplanation): string {
  const lines = explanationHeader(explanation);

  if (explanation.protectedOverride) {
    const label =
      explanation.protectedOverride.decision === "deny"
        ? "Protected-layer override"
        : "Protected-layer winner";
    lines.push(
      `${label}: ${explanation.protectedOverride.decision} (${explanation.protectedOverride.pattern})`,
    );
    if (explanation.protectedOverride.guidance) {
      // Guidance is multiline; keep every line inside the override block.
      lines.push(
        "  guidance:",
        ...explanation.protectedOverride.guidance
          .split("\n")
          .map((line) => (line ? `    ${line}` : "")),
      );
    }
  }

  if (explanation.protectedMatches?.length) {
    lines.push("Protected matches:");
    for (const match of explanation.protectedMatches) {
      lines.push(
        `  [${match.decision}] ${match.pattern} (segments=${match.score.literalSegments}, chars=${match.score.literalCharacters}, index=${match.index})`,
      );
    }
  }

  if (explanation.winner) {
    const winner = explanation.winner;
    const tiebreak = winner.tiebreak ? ` (tiebreak: ${winner.tiebreak})` : "";
    lines.push(
      `Winner: [${winner.decision}] ${winner.pattern} (pathMatch=${winner.pathMatch ?? "glob"}, segments=${winner.score.literalSegments}, chars=${winner.score.literalCharacters}, index=${winner.index})${tiebreak}`,
    );
  }

  if (explanation.pathWinner) {
    const winner = explanation.pathWinner;
    lines.push(
      `Path-layer winner: [${winner.decision}] ${winner.pattern} (pathMatch=${winner.pathMatch ?? "glob"}, segments=${winner.score.literalSegments}, chars=${winner.score.literalCharacters}, index=${winner.index})`,
    );
  }

  if (explanation.pathMatches?.length) {
    lines.push("Path matches:");
    for (const match of explanation.pathMatches) {
      lines.push(
        `  [${match.decision}] ${match.pattern} (segments=${match.score.literalSegments}, chars=${match.score.literalCharacters}, index=${match.index})`,
      );
    }
  }

  if (explanation.matches.length > 0) {
    lines.push("Matches:");
    for (const match of explanation.matches) {
      lines.push(
        `  [${match.decision}] ${match.pattern} (segments=${match.score.literalSegments}, chars=${match.score.literalCharacters}, index=${match.index})`,
      );
    }
  } else {
    lines.push(
      `Matches: (none — falling back to default ${explanation.fallback})`,
    );
  }

  if (explanation.notes.length > 0) {
    lines.push("Notes:");
    for (const note of explanation.notes) {
      lines.push(`  - ${note}`);
    }
  }

  return lines.join("\n");
}

export function formatParsedCommands(
  command: string,
  activePolicy = defaultPolicy,
): string {
  const segments = extractShellCommands(command).filter((segment) =>
    Boolean(normalizeCommandForDecision(segment)),
  );
  if (segments.length === 0) return ansi.dim("(no parsed command segments)");

  return segments
    .map((segment, index) => {
      const decision = decideBash(segment, activePolicy);
      const label = formatDecision(decision);
      return `${String(index + 1).padStart(2, " ")}. [${label}] ${normalizeCommandForDecision(segment)}`;
    })
    .join("\n");
}

function formatDecision(decision: Decision): string {
  if (decision === "allow") return ansi.blue("allow");
  if (decision === "ask") return ansi.yellow("ask");
  return ansi.red("deny");
}

async function gateCustomTool({
  toolName,
  input,
  rules,
  implicitAskDecision = "ask",
  posture,
  ctx,
  remember,
  refreshAfterUiAwait,
}: {
  readonly toolName: string;
  readonly input: unknown;
  readonly rules: readonly CustomToolRule[];
  readonly implicitAskDecision?: ImplicitAskDecision;
  /** Reads the posture that resolves ASKs left after composition. */
  readonly posture: PostureReader;
  readonly ctx: ExtensionContext;
  /** Offers "Save rule(s) to profile…"; absent when the profile is not writable. */
  readonly remember?: RememberDecision;
  readonly refreshAfterUiAwait?: RefreshAfterUiAwait;
}) {
  const { decision, rule: matchedRule } = decideCustomTool(input, rules);

  if (decision === "deny") {
    return {
      block: true,
      reason: appendPolicySteering({
        reason: denialReasons.customToolPolicy({ toolName }),
        rules: [matchedRule],
      }),
    };
  }
  if (decision === "ask") {
    // A missing match falls back to ASK, but no durable rule can truthfully
    // represent that fallback. Resolve it through runtime metadata instead.
    if (!matchedRule && implicitAskDecision === "deny") {
      return {
        block: true,
        reason: `${toolName} denied: no custom tool policy matched and this profile denies implicit permission requests.`,
      };
    }
    if (!matchedRule && implicitAskDecision === "allow") return undefined;
    const approval = await confirmOrBlock({
      ctx,
      posture,
      kind: "custom",
      title: `Allow ${toolName}?`,
      message: [
        matchedRule
          ? `${toolName} matched a custom tool policy requiring confirmation.`
          : `${toolName} has no matching custom tool policy.`,
        "",
        "Request:",
        formatCustomToolRequest({ input }),
      ].join("\n"),
      remember,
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

/**
 * Read an exact custom tool key without consulting Object.prototype, so tool
 * names such as `constructor` resolve to their own rules or to none.
 */
function customToolRules({
  policy,
  toolName,
}: {
  readonly policy: ProfilePolicy;
  readonly toolName: string;
}): readonly CustomToolRule[] {
  return Object.hasOwn(policy.tools, toolName)
    ? (policy.tools[toolName] ?? [])
    : [];
}

const customToolRequestMaximumKeys = 50;
const customToolRequestMaximumValueLength = 400;

function terminalSafeJson({ value }: { readonly value: unknown }): string {
  return terminalSafeText({ text: JSON.stringify(value) ?? String(value) });
}

/**
 * Every top-level argument on its own line, each value compact and truncated
 * in place, so no argument can push another out of view.
 */
function formatCustomToolRequest({
  input,
}: {
  readonly input: unknown;
}): string {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return truncateCustomToolValue({
      text: terminalSafeJson({ value: input }),
    });
  const entries = Object.entries(input);
  const shown = entries.slice(0, customToolRequestMaximumKeys).map(
    ([key, value]) =>
      `${terminalSafeJson({ value: key })}: ${truncateCustomToolValue({
        text: terminalSafeJson({ value }),
      })}`,
  );
  const omitted = entries.length - shown.length;
  return [
    ...shown,
    ...(omitted > 0
      ? [`… ${omitted} more key${omitted === 1 ? "" : "s"} omitted`]
      : []),
  ].join("\n");
}

function truncateCustomToolValue({ text }: { readonly text: string }): string {
  if (text.length <= customToolRequestMaximumValueLength) return text;
  const omitted = text.length - customToolRequestMaximumValueLength;
  return `${text.slice(0, customToolRequestMaximumValueLength)}… [${omitted} chars omitted]`;
}

export function decideCustomTool(
  input: unknown,
  rules: readonly CustomToolRule[],
): { decision: Decision; rule?: CustomToolRule } {
  const winner = chooseMostSpecific(
    rules,
    (rule) => customToolRuleMatches(rule, input),
    (rule) => customToolMatchSpecificity(rule.match),
  );
  return { decision: winner?.item.decision ?? "ask", rule: winner?.item };
}

function customToolRuleMatches(rule: CustomToolRule, input: unknown): boolean {
  if (!rule.match) return true;
  return Object.entries(rule.match).every(([propertyPath, pattern]) => {
    const value = readInputPropertyPath(input, propertyPath);
    return (
      value.found &&
      matchesGlobPattern(pattern, matchableInputValue(value.value))
    );
  });
}

function readInputPropertyPath(
  input: unknown,
  propertyPath: string,
): { found: boolean; value?: unknown } {
  let value = input;
  for (const part of propertyPath.split(".")) {
    if (
      typeof value !== "object" ||
      value === null ||
      !Object.hasOwn(value, part)
    )
      return { found: false };
    value = Reflect.get(value, part);
  }
  return { found: true, value };
}

function matchableInputValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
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

function isPathToolName(toolName: string): toolName is PathToolName {
  return pathToolNameSet.has(toolName);
}

function isReadToolName(
  toolName: string,
): toolName is (typeof readToolNames)[number] {
  return readToolNameSet.has(toolName);
}

function isWriteToolName(
  toolName: string,
): toolName is (typeof writeToolNames)[number] {
  return writeToolNameSet.has(toolName);
}

function toolPath(toolName: string, input: unknown): string | undefined {
  const requestedPath = readStringProperty(input, "path");
  if (requestedPath) return requestedPath;
  return isPathToolName(toolName) && ["grep", "find", "ls"].includes(toolName)
    ? "."
    : undefined;
}

/**
 * The permission gate: the only path to a permission prompt. Everything that
 * reaches it is an ASK left after profile composition, so a session posture
 * resolves it here, before any UI opens.
 */
async function confirmOrBlock({
  posture,
  ...options
}: Parameters<typeof showPermissionInteraction>[0] & {
  /** Read at decision time; required so no caller can forget it. */
  readonly posture: PostureReader;
}): Promise<Approval> {
  const current = posture();
  if (current === "allow") return { approved: true };
  if (current === "deny") return { approved: false, postureDenied: true };
  if (!options.ctx.hasUI) return { approved: false };
  return await withPermissionInteraction({
    ctx: options.ctx,
    run: ({ ctx }) => showPermissionInteraction({ ...options, ctx }),
  });
}

/** Selects the prompt's heading and remember wording; never inferred from text. */
type PermissionRequestKind = "bash" | "read" | "write" | "custom";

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
        const picker = new ProfilePicker(askChoices, theme, done, () =>
          done(null),
        );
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

/** Append every involved rule's distinct guidance to a denial reason. */
function appendPolicySteering({
  reason,
  rules,
}: {
  readonly reason: string;
  readonly rules: ReadonlyArray<Pick<Rule, "guidance"> | undefined>;
}): string {
  const guidance = uniqueNonEmpty(rules.map((rule) => rule?.guidance));
  if (guidance.length === 0) return reason;
  // Guidance is multiline, so separate each rule's block with a blank line.
  return `${reason}\n\nPolicy guidance:\n${guidance.join("\n\n")}`;
}

function uniqueNonEmpty(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values
        .map((value) => value?.trim())
        .filter((value): value is string => Boolean(value)),
    ),
  ];
}
