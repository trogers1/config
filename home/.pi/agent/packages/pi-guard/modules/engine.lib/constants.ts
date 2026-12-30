import { searchWithRipgrepGuidance } from "../core.lib/index";

/** Marks every block reason pi-guard returns. */
export const PERMISSION_BLOCK_PREFIX = "[⛔️ by pi-guard] " as const;

/** The custom history entries Guard writes and later reads back. */
export const profileEntryType = "pi-guard-profile";
export const sandboxEntryType = "pi-guard-sandbox";
export const profileConflictReminderEntryType =
  "pi-guard-profile-conflict-reminder";

/** The lines of Guard's system-prompt section. */
export const guardPromptLines = {
  activeProfile: ({ profile }: { readonly profile: string }) =>
    `# Active profile: ${profile}`,
  searchTool: `Pi's grep tool is blocked. ${searchWithRipgrepGuidance}`,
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
  /** Fixed: neither the file's path nor why it failed reaches the model. */
  promptFileUnavailable: "This profile's prompt file is unavailable.",
} as const;

/** The block reason when a configuration failed without saying why. */
export const invalidPermissionsReason = "Invalid permissions" as const;

/** The block reason when Bash cannot run because its sandbox is unavailable. */
export const sandboxUnavailableReason = ({
  reason,
}: {
  readonly reason: string;
}) => `Bash sandbox unavailable: ${reason}`;

/** Why `activateProfile` rejects a profile before changing anything. */
export const profileActivationErrors = {
  undefinedProfile: ({ profile }: { readonly profile: string }) =>
    `Cannot switch to '${profile}': the current configuration does not define it.`,
} as const;

/** Why an ASK has no rule to save; `/posture-audit` groups them apart. */
export const unsavableReasons = {
  unparsedCommand: "The command could not be parsed completely.",
  unresolvedPath:
    "The command reaches paths that cannot be resolved to a rule.",
  unsandboxedRule:
    "A rule that runs outside the sandbox cannot be saved from a request.",
  noAskingRule: "No rule in the profile asked for this command.",
  severalPaths: "One path rule cannot answer for several paths.",
  customToolPath: "A custom-tool rule cannot satisfy a path rule's ASK.",
} as const;

/** Block reasons the gates and the call loop return. */
export const gateBlockReasons = {
  refreshFailedDuringApproval:
    "pi-guard profile configuration became invalid while awaiting approval.",
  commandNotApproved: ({ command }: { readonly command: string }) =>
    `Command was not approved: ${command}`,
  pathReferenceNotApproved: ({ path }: { readonly path: string }) =>
    `Bash path reference was not approved: ${path}`,
  policyChangedRepeatedly:
    "pi-guard policy changed repeatedly while evaluating this operation; permission was not approved.",
  protoKeyInInput:
    'Tool input contains a "__proto__" key, which pi-guard cannot safely authorize.',
  // The stray apostrophe is historical; a lifecycle test pins a fragment.
  shellExecutorNotOwned:
    "pi-guard' bash override no longer owns the effective bash tool; sandboxed execution is blocked",
} as const;

/** The start of every invalid-subagent-profile message. */
export const invalidSubagentProfilePrefix = ({
  profile,
  available,
}: {
  readonly profile: string;
  readonly available: readonly string[];
}) =>
  `Invalid PI_SUBAGENT_PROFILE '${profile}'. Available: ${available.join(", ")}`;

/** Titles shown for Bash approval prompts. */
export const explicitBashPermissionTitle = "Bash permission request" as const;
export const parseErrorBashPermissionTitle =
  "Allow Bash command with parse errors?" as const;
