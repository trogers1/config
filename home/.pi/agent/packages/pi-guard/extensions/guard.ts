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
  auditDecisions,
  customToolSuggestion,
  decisionLogRetentionDays,
  dismissDecisionGroup,
  findRepoRoot,
  postureAuditDefaultDays,
  pruneDecisionLog,
  readDecisionLog,
  readDismissedGroups,
  type DecisionGroup,
  type DecisionSignal,
} from "../modules/decisionLog";
import {
  postureChoiceNames,
  postureChoices,
  postureEnvironmentVariable,
  postureOff,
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
  formatDroppedProtectedRules,
  withProtectedPathRules,
  type AskRuleCandidate,
  type CustomToolRule,
  type Decision,
  type DecisionSuggestion,
  type DurableDecision,
  type PermissionRequestKind,
  type PathContext,
  type PathRule,
  type ProfileColor,
  type PolicyConfig,
  type ProfilePolicy,
  type ResolvedProfile,
  profileTransformNames,
  type ProfilePolicyOverride,
  type ProfileTransformName,
  type SandboxConfigOverride,
  type ReadPathContext,
  type Rule,
  type ToolPolicy,
  type WritePathContext,
} from "../modules/policyHelpers";
import {
  validateCustomProfileName,
  ProfileAuthoringValidationError,
  ProfileConfigConflictError,
  resolveProfileConfigPath,
  ProfileConfigLockTimeoutError,
  forceRemoveProfileConfigLock,
} from "../modules/profileConfig";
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
import { ruleSetNames, type RuleSetName } from "../modules/ruleSets.lib";
import {
  piExplainedOperation,
  piToolOperation,
} from "../modules/piToolOperations";
import { parseSubagentPermissibleRules } from "../modules/subagentScopes";
import { startupProfileFlag } from "../modules/startupProfile";
import { type WorkerProfileBinding } from "../modules/workerProfileAuthority";
import { clearSandboxCaches, resolveSandbox } from "../modules/sandbox.lib";
import {
  readProperty,
  readStringProperty,
  customToolInputCandidates,
  encodeCustomRuleGroups,
  unconstrainedPathWarning,
  createProfileAuthoringDraft,
  createProfileEditDraft,
  validateProfileAuthoringCommit,
  applyProfileAuthoringCommit,
  appendCustomToolRules,
  extractShellCommands,
  splitShellCommands,
  matchesGlobPattern,
  injectRipgrepProtectedPathGlobs,
  terminalSafeText,
  formatDroppedCredentialRules,
} from "../modules/core.lib";
import {
  explicitBashPermissionTitle,
  guardPromptLines,
  invalidPermissionsReason,
  parseErrorBashPermissionTitle,
  PERMISSION_BLOCK_PREFIX,
  sandboxUnavailableReason,
  type Approval,
  type Approver,
  askCandidateIdentity,
  deriveAskCandidates,
  decideUserBash,
  userBashConfigurationBlock,
  createSessionEngine,
  profileConflictReminderEntryType,
  type GateDecision,
  type GuardOperationObserver,
  type PendingRuleChangeDraft,
  type ProfileName,
  type RecordGateDecision,
  type RefreshAfterUiAwait,
  type SandboxApproval,
  type SandboxOverride,
  type SaveOffer,
  type SessionHistoryEntry,
  type SessionHost,
  type SessionNotifyLevel,
  type SessionSurface,
} from "../modules/engine.lib";

export {
  explicitBashPermissionTitle,
  guardPromptLines,
  parseErrorBashPermissionTitle,
  PERMISSION_BLOCK_PREFIX,
};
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

export type { GuardOperationObserver };

let guardOperationObserver: GuardOperationObserver | undefined;

export function setGuardOperationObserverForTesting({
  observer,
}: {
  readonly observer: GuardOperationObserver | undefined;
}): void {
  guardOperationObserver = observer;
}

type RememberDecision = (request: {
  readonly ctx?: ExtensionContext;
}) => Promise<Approval>;

/** What an ASK offers to save as Bash or path rules. */
type RuleSaveOffer = Exclude<SaveOffer, { kind: "custom" }>;

export { extractShellCommands, matchesGlobPattern, splitShellCommands };

const moduleDir = typeof __dirname === "string" ? __dirname : process.cwd();
/** Exposes the active parent policy to subagent launchers in this Pi process. */
const activeProfileEnvKey = "PI_GUARD_ACTIVE_PROFILE";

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

// Compile-time proof that Pi's types fit the engine's harness-neutral surface.
type PiHistoryEntry = ReturnType<
  ExtensionContext["sessionManager"]["getEntries"]
>[number];
type PiNotifyLevel = Parameters<ExtensionContext["ui"]["notify"]>[1];
type PiAppendEntryType = Parameters<GuardExtensionAPI["appendEntry"]>[0];
const piFitsSessionSurface = {
  historyEntry: (entry: PiHistoryEntry) => entry satisfies SessionHistoryEntry,
  notifyLevel: (level: SessionNotifyLevel) => level satisfies PiNotifyLevel,
  appendType: (type: SessionHistoryEntry["type"]) =>
    type satisfies PiAppendEntryType,
};
void piFitsSessionSurface;

export default function (pi: GuardExtensionAPI) {
  pi.registerFlag(startupProfileFlag.name, startupProfileFlag.options);
  // Read once, when Pi loads Guard at startup: the session's runtime inputs,
  // including its root (D18), and the shipped catalog built for them.
  const runtime = piRuntimeInputs({});
  const profileConfigPath =
    process.env.PI_GUARD_PROFILE_CONFIG?.trim() || undefined;

  function surfaceOf({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): SessionSurface {
    return {
      get cwd() {
        return ctx.cwd;
      },
      get interactive() {
        return ctx.hasUI;
      },
      get signal() {
        return ctx.signal;
      },
      notify: ({ level, message }) => ctx.ui.notify(message, level),
      setStatus: ({ slot, text }) => ctx.ui.setStatus(slot, text),
      history: {
        entries: () => ctx.sessionManager.getEntries(),
        append: ({ type, data }) => pi.appendEntry(type, data),
      },
    };
  }

  const host: SessionHost = {
    publishActiveProfile: ({ profile }) => {
      if (profile === undefined) delete process.env[activeProfileEnvKey];
      else process.env[activeProfileEnvKey] = profile;
    },
    publishPosture: ({ posture }) => {
      if (posture === undefined) delete process.env[postureEnvironmentVariable];
      else process.env[postureEnvironmentVariable] = posture;
    },
    isShellExecutorOwned: () => isBashToolOwned(),
  };
  const subagentPermissibleRules = parseSubagentPermissibleRules({
    value: process.env.PI_SUBAGENT_PERMISSIBLE_GLOBS,
  });
  const startupCwd = runtime.sessionRoot;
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
  // The engine parses the launch posture and keeps any error, so an invalid
  // posture does not stop pi-guard from loading. It also runs the load-time
  // profile sequence (store refresh, adopt, launch-profile check, startup
  // profile, active profile).
  const {
    view,
    posture: sessionPosture,
    configurationErrorReason,
    evaluateCall,
    loadStartupDirectory,
    start,
    shutdown,
    effectiveSandboxProfile,
    resolveActiveSandbox,
    formatSandboxReport,
    setSandboxOverride,
    profileNames,
    isProfileName,
    activePolicy,
    formatProfileStatus,
    activateProfile,
    isUserOwnedProfile,
    refreshOrPreserveConfiguration,
    refreshAfterPolicyUi,
    ruleSaving,
    explain: explainRequest,
    currentSuggestion,
    promptSection,
  } = createSessionEngine({
    runtime,
    profileConfigPath,
    subagentProfile,
    onSourceChange: "keep-active",
    workerBinding,
    subagentPermissibleRules,
    initialPosture: process.env[postureEnvironmentVariable],
    readStartupProfileRequest: () => pi.getFlag(startupProfileFlag.name),
    packageRoot: path.resolve(moduleDir, ".."),
    host,
    sandbox: { resolve: resolveSandbox, clearCaches: clearSandboxCaches },
    // Dynamic: the test seam swaps the module-level observer at any time.
    observer: {
      onRefreshRequested: (options) =>
        guardOperationObserver?.onRefreshRequested?.(options),
      onRefreshStarted: (options) =>
        guardOperationObserver?.onRefreshStarted?.(options),
      onEvaluationStarted: (options) =>
        guardOperationObserver?.onEvaluationStarted?.(options),
    },
  });

  async function showProfilePicker({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    const selected = await showPicker({
      ctx,
      title: "Select permissions profile",
      items: profileNames().map((name) => {
        const profile = activePolicy({ profile: name });
        return {
          name,
          emoji: profile.emoji,
          color: profile.color,
          description: `${name === view.activeProfile ? "Active. " : ""}${profile.description}`,
        };
      }),
    });

    if (selected) {
      if (
        !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
      )
        return;
      if (!isProfileName({ value: selected })) {
        ctx.ui.notify(`Profile '${selected}' no longer exists.`, "error");
        return;
      }
      await activateProfile({
        profile: selected,
        surface: surfaceOf({ ctx }),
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

  pi.registerEntryRenderer(
    profileConflictReminderEntryType,
    (entry, _options, theme) => {
      const profile = readStringProperty(entry.data, "profile") ?? "active";
      return new Text(
        `${theme.bold("Profile rule precedence review")}: '${profile}' has intentional-or-not rule conflicts. Run /profile-warnings to review.`,
      );
    },
  );

  // Capture Pi's standard local Bash implementation once; the registered
  // override delegates to it whenever sandboxing is disabled or explicitly
  // configured to fall back with a warning.
  const packageBashTool = createBashToolDefinition(startupCwd);
  const sandboxApprovals = new Map<
    ToolCallEvent["toolCallId"],
    SandboxApproval
  >();
  // Tool source metadata may change when Pi rebuilds its tool registry. This
  // marker survives those rebuilds and identifies this registered wrapper.
  const packageBashOwnershipMarker = "\n[pi-guard sandbox wrapper]";

  function sandboxUnavailableResult(reason: string) {
    const message = sandboxUnavailableReason({ reason });
    const result = {
      content: [{ type: "text" as const, text: message }],
      isError: true,
      structuredContent: {
        output: message,
        truncated: false,
        exit_code: 126,
        wall_time_seconds: 0,
      },
      details: {
        truncation: undefined,
        exitCode: 126,
        durationMs: 0,
        output: message,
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
      hints: sandboxDenialHintsFor({ ruleSets, runtime }),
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

  pi.on("session_start", async (event, ctx) => {
    const surface = surfaceOf({ ctx });
    // The session's working directory roots the Bash gate's relative rules;
    // resolve it before any request, as the policy's own paths were.
    loadStartupDirectory({ startupCwd: surface.cwd ?? startupCwd });
    reportedDecisionLogFailures.clear();
    withDecisionLog({
      ctx,
      action: "prune",
      run: () => pruneDecisionLog({ now: new Date() }),
    });
    // Pi's start reasons are the engine's; a new Pi reason fails to compile.
    await start({ surface, reason: event.reason });
  });

  pi.on("session_shutdown", (_event, ctx) =>
    shutdown({ surface: surfaceOf({ ctx }) }),
  );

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
        const profile = activePolicy({ profile: name });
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
    const custom = Object.keys(view.rawProfileConfig?.rulesets ?? {}).map(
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
      const candidate = isProfileName({ value: name })
        ? activePolicy({ profile: name }).sandbox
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
    if (
      !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
    )
      return;
    if (!ctx.hasUI) {
      ctx.ui.notify(
        `/profile-${mode === "create" ? "add" : "edit"} requires an interactive UI`,
        "error",
      );
      return;
    }
    // Only an own key of the user's config is an editable definition, never
    // an inherited one such as `constructor` (D-b).
    const editableDefinition =
      mode === "edit" && isUserOwnedProfile({ profile: view.activeProfile })
        ? view.rawProfileConfig?.profiles[view.activeProfile]
        : undefined;
    if (mode === "edit" && editableDefinition === undefined) {
      ctx.ui.notify(
        `/profile-edit can only edit the active user-owned profile ('${view.activeProfile}' is not editable).`,
        "error",
      );
      return;
    }
    const initial =
      mode === "edit" && editableDefinition !== undefined
        ? createProfileEditDraft({
            name: view.activeProfile,
            definition: editableDefinition,
          })
        : createProfileAuthoringDraft({
            activeProfile: view.activeProfile,
            startupCwd,
            existingNames: new Set(
              Object.keys(view.rawProfileConfig?.profiles ?? {}),
            ),
          });
    const existingDirectories = editableDefinition?.directoryGlobs ?? [];
    // This revision is advanced after a conflict. The next explicit submit
    // therefore validates and commits the retained draft against the snapshot
    // the user is reviewing, rather than being permanently doomed by the
    // revision that opened the wizard.
    let authoringRevision = view.profileConfigRevision;
    const flow = createProfileAuthoringFlow({ ctx });
    try {
      await runProfileAuthoringWizard({
        ctx,
        flow,
        initial,
        startupCwd,
        home: runtime.home,
        compositionOptions: compositionOptions({
          editingProfile: mode === "edit" ? view.activeProfile : undefined,
        }),
        transformOptions: transformOptions(),
        resolvedParentSandbox: compositionSandboxBaseline,
        validateName: ({ name }) => {
          try {
            validateCustomProfileName({
              name,
              existingNames: new Set(
                Object.keys(view.rawProfileConfig?.profiles ?? {}),
              ),
              currentName: mode === "edit" ? view.activeProfile : undefined,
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
              view.humanWorkerProfile === draft.originalName) &&
            draft.name !== draft.originalName
          )
            return {
              status: "invalid",
              issues: [
                {
                  section: "general",
                  code: "invalid-name",
                  message:
                    view.humanWorkerProfile === draft.originalName
                      ? `Cannot rename '${draft.originalName}': saved human worker profile selection still selects it. Select another worker profile before renaming.`
                      : `Cannot rename '${draft.originalName}': authoritative PI_SUBAGENT_PROFILE still selects it. Update the parent or launcher and restart first.`,
                },
              ],
            };
          try {
            const prepared = validateProfileAuthoringCommit({
              runtimeInputs: runtime,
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
              current: activePolicy({ profile: view.activeProfile }).sandbox,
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
                runtimeInputs: runtime,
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
                runtimeInputs: runtime,
                configPath: profileConfigPath,
                expectedRevision: authoringRevision,
                draft,
              });
            }
            try {
              if (
                !(await refreshOrPreserveConfiguration({
                  surface: surfaceOf({ ctx }),
                  selectionIntent: {
                    kind: "post-save",
                    intended: draft.name,
                    message: ({ profile }) =>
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
              if (
                await refreshOrPreserveConfiguration({
                  surface: surfaceOf({ ctx }),
                })
              ) {
                // Keep the user's draft, but make the next overview/submit a
                // review of the newly adopted source generation.
                authoringRevision = view.profileConfigRevision;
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
              suggestion: decisionSuggestion(decision),
              askRuleGuidance: [...decision.askRuleGuidance],
              sessionId: ctx.sessionManager.getSessionId(),
              sessionFile: ctx.sessionManager.getSessionFile() ?? null,
              entryId: ctx.sessionManager.getLeafId(),
              toolCallId,
              parentSessionId:
                process.env[parentSessionEnvironmentVariable] || null,
              cwd,
              startupCwd,
              repoRoot: findRepoRoot({ cwd }),
              profile: view.activeProfile,
              toolName,
            },
          });
        },
      });
  }

  /** The rule rows an ASK prompt opens with, before the user edits them. */
  function askRuleCandidates({
    save,
  }: {
    readonly save: RuleSaveOffer;
  }): AskRuleCandidate[] {
    return deriveAskCandidates({
      ...(save.kind === "bash"
        ? {
            draft: { kind: "bash", pattern: save.command },
            commands: save.commands,
            pathTraces: save.pathTraces,
          }
        : { draft: save.draft, commands: undefined, pathTraces: [] }),
      displayRoot: startupCwd,
    });
  }

  /** What the decision log keeps of the save an ASK could offer. */
  function decisionSuggestion({
    suggestion,
  }: Pick<GateDecision, "suggestion">): DecisionSuggestion {
    if (suggestion.kind === "none") return suggestion;
    if (suggestion.kind === "custom") return customToolSuggestion(suggestion);
    return {
      kind: "rules",
      candidates: askRuleCandidates({ save: suggestion }),
    };
  }

  /** Open the ASK rule editor for candidates and save what the user keeps. */
  function rememberAskCandidates({
    ctx: originalContext,
    candidates: currentCandidates,
    initialDecision,
  }: {
    readonly ctx: ExtensionContext;
    /** Read each time the editor opens. */
    readonly candidates: () => readonly AskRuleCandidate[];
    /** The decision each request row opens with. */
    readonly initialDecision: DurableDecision;
  }): RememberDecision {
    let retainedRows: EditableRuleRow[] | undefined;
    let pruneRetainedOnNextInvocation = false;
    return async ({ ctx = originalContext }) => {
      const candidates = currentCandidates();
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
              askCandidateIdentity({ candidate: prior.request }) ===
                askCandidateIdentity({ candidate: row.request }),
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
      const saved = await ruleSaving.saveDecisions({
        drafts: selected.map((row) => ({
          draft: pendingDraftFromEditableRow({ row }),
          decision: row.decision === "deny" ? "deny" : "allow",
          guidance: row.guidance,
        })),
        surface: surfaceOf({ ctx }),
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
      const savedDecision = savedDecisionOf({ rules: selected });
      return {
        approved: selected.every((row) => row.decision === "allow"),
        profileUpdated: true,
        handledRejection: savedDecision === "deny",
        savedDecision,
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
      return {
        kind: "bash",
        pattern: row.pattern,
        // A request row saves into the scope of the rule that asked, and
        // replaces that rule only when its pattern is the saved pattern.
        scope:
          row.origin === "request" && row.request?.kind === "bash"
            ? row.request.scope
            : undefined,
        replacePattern,
      };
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
    readonly initialDecision: DurableDecision;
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
          surface: surfaceOf({ ctx }),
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
        runtimeInputs: runtime,
        configPath: resolveProfileConfigPath({ configPath: profileConfigPath }),
        expectedRevision: revision,
        profile,
        toolName,
        rules,
      });
      if (outcome.status === "stale") {
        retainedRows = undefined;
        await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) });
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
        surface: surfaceOf({ ctx }),
        selectionIntent: {
          kind: "post-save",
          intended: profile,
          message: ({ profile: selectedProfile }) =>
            `Saved ${rules.length} ${toolName} rule${rules.length === 1 ? "" : "s"} to ${selectedProfile}.`,
        },
      });
      if (!saved) return { approved: false, stale: true, refreshFailed: true };
      return {
        approved: false,
        profileUpdated: true,
        savedDecision: savedDecisionOf({ rules }),
      };
    };
  }

  /** Answers ASKs through Pi's TUI: the permission modal and the rule editors. */
  function createPiApprover({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Approver {
    return {
      openOperation: () => {
        // A current local save may intentionally leave another request row as
        // ASK. Preserve only that operation's local callback across its
        // top-level retry; external changes return stale before a callback
        // result is accepted.
        let savableRequest: RuleSaveOffer | undefined;
        let requestRule: RememberDecision | undefined;
        let customRule: RememberDecision | undefined;
        const rememberFor = ({
          save,
        }: {
          readonly save: SaveOffer;
        }): RememberDecision => {
          if (save.kind === "custom")
            return (customRule ??= rememberCustomToolRules({
              toolName: save.toolName,
              input: save.input,
              ctx,
              initialDecision: "allow",
            }));
          // Keep one editor callback for the complete pending request so Back,
          // failed writes, and partial-save rechecks share the same draft
          // state. A restarted Bash command's rows are derived again; a path's
          // draft stays the one the callback was made with.
          if (save.kind === "bash" || savableRequest === undefined)
            savableRequest = save;
          return (requestRule ??= rememberAskCandidates({
            ctx,
            candidates: () => {
              if (savableRequest === undefined)
                throw new Error("The rule editor opened without a request");
              return askRuleCandidates({ save: savableRequest });
            },
            initialDecision: "allow",
          }));
        };
        return {
          get interactive() {
            return ctx.hasUI;
          },
          ask: ({ kind, title, message, save, freshness }) => {
            const answer = withPermissionInteraction({
              ctx,
              run: ({ ctx }) =>
                showPermissionInteraction({
                  ctx,
                  kind,
                  title,
                  message,
                  remember: save ? rememberFor({ save }) : undefined,
                  refreshAfterUiAwait: freshness,
                }),
            });
            // The path callback's drafts come from the policy decision, so any
            // stale answer drops it; Bash and custom callbacks drop their
            // retained rows themselves, only when the editor session is stale.
            // A side branch, so the caller's await gains no tick.
            if (save?.kind === "path")
              answer.then(
                (approval) => {
                  if (!approval.stale) return;
                  savableRequest = undefined;
                  requestRule = undefined;
                },
                () => {},
              );
            return answer;
          },
          close: () => {
            savableRequest = undefined;
            requestRule = undefined;
            customRule = undefined;
          },
        };
      },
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
    const revision = view.profileConfigRevision;
    const profile = view.activeProfile;
    const editorPostureRevision = sessionPosture.revision();
    const refresh = () =>
      refreshAfterPolicyUi({
        surface: surfaceOf({ ctx }),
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
      if (
        !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
      )
        return;
      const conflicts = collectPolicyRuleConflicts({
        policyConfig: view.policyConfig,
      });
      const lines = [
        ...conflicts.map((conflict) => conflict.message),
        ...formatDroppedProtectedRules({ dropped: view.droppedProtectedRules }),
        ...formatDroppedCredentialRules({
          dropped: view.droppedCredentialRules,
        }),
      ];
      if (lines.length === 0) {
        ctx.ui.notify("No profile rule conflicts found.", "info");
        return;
      }
      ctx.ui.notify(lines.map((line) => `• ${line}`).join("\n"), "warning");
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
          description: profile === view.activeProfile ? "active" : undefined,
        })),
    handler: async (args, ctx) => {
      if (
        !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
      )
        return;
      const requested = args.trim();

      if (!requested) {
        await showProfilePicker({ ctx });
        return;
      }

      if (!isProfileName({ value: requested })) {
        ctx.ui.notify(
          `Unknown profile '${requested}'. Available: ${profileNames().join(", ")}`,
          "error",
        );
        return;
      }

      await activateProfile({
        profile: requested,
        surface: surfaceOf({ ctx }),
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
    if (
      !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
    )
      return;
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
    if (
      !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
    )
      return;
    if (!view.policyConfig.profiles[readOnlyProfileName]) {
      ctx.ui.notify("No 'builtin:read-only' profile is configured", "error");
      return;
    }
    await activateProfile({
      profile: readOnlyProfileName,
      surface: surfaceOf({ ctx }),
      message: "Read-only profile enabled",
    });
  }

  pi.registerCommand("read-only", {
    description: "Switch to the read-only permissions profile",
    handler: async (_args, ctx) => await enableReadOnly({ ctx }),
  });

  async function changeSandboxOverride({
    ctx,
    override,
  }: {
    readonly ctx: ExtensionContext;
    readonly override: SandboxOverride;
  }): Promise<void> {
    if (
      !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
    )
      return;
    await setSandboxOverride({
      override,
      surface: surfaceOf({ ctx }),
      message: sandboxOverrideOperations[override].message,
    });
  }

  async function showSandboxStatus({
    surface,
  }: {
    readonly surface: SessionSurface;
  }): Promise<void> {
    if (!(await refreshOrPreserveConfiguration({ surface }))) return;
    const resolution = await resolveActiveSandbox({
      cwd: surface.cwd ?? startupCwd,
    });

    if (resolution.kind === "none") {
      surface.notify({
        level: "info",
        message: `Sandbox: off for ${view.activeProfile}.`,
      });
      return;
    }

    if (resolution.kind === "unavailable") {
      surface.notify({
        level: resolution.onUnavailable === "warn" ? "warning" : "error",
        message: `Sandbox unavailable for ${view.activeProfile}: ${resolution.reason}`,
      });
      return;
    }

    surface.notify({
      level: "info",
      message: formatSandboxReport({ resolution }),
    });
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
      sessionPosture.set({ value });
    } catch (error) {
      ctx.ui.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
      return false;
    }
    ctx.ui.setStatus(
      "permissions",
      formatProfileStatus({ profile: view.activeProfile }),
    );
    return true;
  }

  function notifyPostureStatus({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): void {
    ctx.ui.notify(sessionPosture.describe(), "info");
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
    const active = sessionPosture.error()
      ? undefined
      : (sessionPosture.current() ?? postureOff);
    const selected = await showPicker({
      ctx,
      title: posturePicker.title,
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
  pi.registerShortcut(posturePicker.shortcut, {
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
      group.profile !== view.activeProfile
        ? postureAuditMessages.recordedUnderOtherProfile({
            profile: group.profile,
          })
        : !isUserOwnedProfile({ profile: view.activeProfile })
          ? postureAuditMessages.notUserOwned({ profile: view.activeProfile })
          : undefined;
    for (;;) {
      const action = await showPicker({
        ctx,
        title: `${decisionSignalEmoji[group.signal]} ${decisionGroupSummary({ group })}`,
        items: [
          {
            name: postureAuditActions.save,
            description:
              saveBlocker() ??
              "Open the rule editor with this suggestion. Choose allow or deny, add guidance, and save.",
          },
          {
            name: postureAuditActions.showRequests,
            description: `List the ${Math.min(group.records.length, 5)} most recent requests.`,
          },
          {
            name: postureAuditActions.dismiss,
            description: "Hide this suggestion from future audits.",
          },
        ],
      });
      if (action === null) return;
      if (action === postureAuditActions.showRequests) {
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
      if (action === postureAuditActions.dismiss) {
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
        const suggestion = currentSuggestion({
          profile: group.profile,
          cwd: group.records[0].cwd,
          suggestion: group.suggestion,
        });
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
    handler: async (_args, ctx) =>
      await showSandboxStatus({ surface: surfaceOf({ ctx }) }),
  });

  pi.registerTool({
    ...packageBashTool,
    description: `${packageBashTool.description}${packageBashOwnershipMarker}`,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const approval = sandboxApprovals.get(toolCallId);
      sandboxApprovals.delete(toolCallId);
      if (
        !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
      ) {
        return sandboxUnavailableResult(
          configurationErrorReason() ?? invalidPermissionsReason,
        );
      }
      /**
       * Whether `approval` still holds for this run: the same command, cwd,
       * configuration revision and profile it was decided under. Reads the
       * session as it is at the call, so each branch calls it where it
       * already compared.
       */
      const stillHolds = ({
        approval,
      }: {
        readonly approval: SandboxApproval;
      }): boolean =>
        approval.command === params.command &&
        approval.cwd === (ctx.cwd ?? startupCwd) &&
        approval.revision === view.profileConfigRevision &&
        approval.profile === view.activeProfile;
      if (approval?.sandbox === "off") {
        if (!stillHolds({ approval }))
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
        profile: view.activeProfile,
      }).runtime;
      const resolution = await resolveActiveSandbox({
        cwd: ctx.cwd ?? startupCwd,
      });

      if (
        approval &&
        (resolution.kind !== "active" ||
          !stillHolds({ approval }) ||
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
    handler: async (ctx) =>
      await showSandboxStatus({ surface: surfaceOf({ ctx }) }),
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
      const surface = surfaceOf({ ctx });
      if (!(await refreshOrPreserveConfiguration({ surface }))) return;

      const trimmed = args.trim();
      if (!trimmed.startsWith("explain ")) {
        surface.notify({
          level: "error",
          message: "Usage: /permissions explain <tool> <input>",
        });
        return;
      }

      const afterExplain = trimmed.slice("explain ".length).trim();
      const firstSpace = afterExplain.search(/\s/);
      if (firstSpace === -1) {
        surface.notify({
          level: "error",
          message: "Usage: /permissions explain <tool> <input>",
        });
        return;
      }

      const tool = afterExplain.slice(0, firstSpace);
      const input = afterExplain.slice(firstSpace + 1).trim();
      const cwd = surface.cwd ?? startupCwd;

      surface.notify({
        level: "info",
        message: explainRequest({
          tool,
          input,
          cwd,
          explainedOperation: piExplainedOperation,
        }),
      });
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
    if (
      !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
    )
      return;
    if (!view.policyConfig.profiles.socrates) {
      ctx.ui.notify("No 'socrates' profile is configured", "error");
      return;
    }
    await activateProfile({
      profile: "socrates",
      surface: surfaceOf({ ctx }),
      message: "Socrates profile enabled",
    });
  }

  async function disableSocrates({
    ctx,
  }: {
    readonly ctx: ExtensionContext;
  }): Promise<void> {
    if (
      !(await refreshOrPreserveConfiguration({ surface: surfaceOf({ ctx }) }))
    )
      return;
    await activateProfile({
      profile: view.policyConfig.defaultProfile,
      surface: surfaceOf({ ctx }),
      message: `Socrates profile disabled; active profile: ${view.policyConfig.defaultProfile}`,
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
    const content = await promptSection({ surface: surfaceOf({ ctx }) });
    if (content === undefined) return undefined;
    setPromptSection({ event, name: "pi_guard", content });
    return undefined;
  });

  function userBashBlock({ reason }: { readonly reason: string }) {
    return {
      result: {
        output: reason,
        exitCode: 126,
        cancelled: false,
        truncated: false,
      },
    };
  }

  pi.on("user_bash", async (_event, ctx) => {
    const refreshed = await refreshOrPreserveConfiguration({
      surface: surfaceOf({ ctx }),
    });
    const configurationBlock = userBashConfigurationBlock({
      refreshed,
      configurationErrorReason: configurationErrorReason(),
    });
    if (configurationBlock !== undefined)
      return userBashBlock({ reason: configurationBlock });

    const decision = decideUserBash({
      resolution: await resolveActiveSandbox({ cwd: ctx.cwd ?? startupCwd }),
    });
    if (decision.kind === "block")
      return userBashBlock({ reason: decision.reason });
    if (decision.kind === "sandboxed")
      return { operations: decision.prepared.operations };
    if (decision.warning !== undefined && ctx.hasUI)
      ctx.ui.notify(decision.warning, "warning");
    return undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    const bashInput = () => {
      if (!isToolCallEventType("bash", event))
        throw new Error(
          `Shell operation from non-Bash tool '${event.toolName}'`,
        );
      return event.input;
    };
    const verdict = await evaluateCall({
      toolName: event.toolName,
      callId: event.toolCallId,
      surface: surfaceOf({ ctx }),
      approver: createPiApprover({ ctx }),
      input: event.input,
      recordDecision: gateDecisionRecorder({
        ctx,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
      }),
      // Pi executes the same args object it passes as event.input, so a
      // replacement object would leave this attempt's rewrites (for example,
      // protected search globs) unexecuted. Restarted attempts reset that
      // object in place from the immutable snapshot instead.
      resetInput: ({ snapshot }) =>
        restoreToolInput({ target: event.input, snapshot }),
      adapter: {
        operation: () => {
          // Until Phase 4 adopts P5, every tool is decided as Guard-owned.
          const operation = piToolOperation({
            toolName: event.toolName,
            input: event.input,
            owner: "guard",
          });
          if (operation.kind === "shell") {
            bashInput();
            // Kept at its pre-engine position (D-2). The map is only set once
            // evaluateCall returns, so this clears nothing within one call.
            sandboxApprovals.delete(event.toolCallId);
          }
          return operation;
        },
        rewriteShell: ({ pathState, command, cwd, protectedPathRules }) => {
          const input = bashInput();
          const injected = injectRipgrepProtectedPathGlobs({
            pathState,
            command,
            cwd,
            // The Bash gate anchors relative rules at the session cwd.
            startupCwd: cwd,
            protectedPathRules,
          });
          if ("reason" in injected) return injected.reason;
          input.command = injected.command;
          return undefined;
        },
        executedCommand: () => bashInput().command,
      },
    });
    if (verdict.block) return verdict;
    if (verdict.sandboxApproval)
      sandboxApprovals.set(event.toolCallId, verdict.sandboxApproval);
    return undefined;
  });
}

const unsandboxedBashNotice =
  '[pi-guard] Ran outside the kernel sandbox: a sandbox "off" rule decided this command.';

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

/** The one decision a save of several rules is recorded as. */
function savedDecisionOf({
  rules,
}: {
  readonly rules: ReadonlyArray<{ readonly decision: string }>;
}): DurableDecision {
  return rules.some(({ decision }) => decision === "deny") ? "deny" : "allow";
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

/** The `/posture` picker's title and shortcut. */
export const posturePicker = {
  title: "Select session posture",
  shortcut: "ctrl+shift+o",
} as const;

/** What the user can do with one `/posture-audit` suggestion. */
export const postureAuditActions = {
  save: "save rule",
  showRequests: "show requests",
  dismiss: "dismiss",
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
