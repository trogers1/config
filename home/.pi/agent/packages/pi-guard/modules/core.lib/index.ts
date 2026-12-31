/**
 * The portable Guard core: the only entry adapters use for operations,
 * decisions, and explanations. It imports no harness SDK, UI, or transport
 * (enforced by dependency-cruiser).
 */
export {
  childLaunchOperationSchema,
  componentLoadOperationSchema,
  customToolOperationSchema,
  networkFetchOperationSchema,
  operationKinds,
  operationPathContext,
  operationSchema,
  parseOperation,
  pathOperationSchema,
  searchOperationSchema,
  searchToolBlockedReason,
  searchWithRipgrepGuidance,
  shellOperationSchema,
  toolOwnerSchema,
  type Operation,
  type ToolOwner,
} from "./operations";
// The platform-neutral sandboxed shell run the core produces (D32).
export {
  baseEnvironment,
  execSpecFor,
  execSpecSchema,
  localBindingEnvironment,
  normalizedAbsolutePathSchema,
  type ExecPolicy,
  type ExecSpec,
} from "./execSpec";
// Run log tags and what a report of kernel sandbox denials holds (D32).
export {
  denialReport,
  denialReportLimit,
  denialSettleMilliseconds,
  denialText,
  guardLogTag,
  guardLogTagPrefix,
  wholeLogTagPattern,
  isIncidentalDenial,
  newGuardRunId,
} from "./sandboxDenials";
// Sandbox policy translation: the portable half of the sandbox (D32).
export {
  translatePolicy,
  type CoverageItem,
  type CoverageReport,
  type SandboxFilesystemSpec,
  type SandboxPathRule,
  type SandboxRuleSource,
  type SandboxSpec,
} from "./sandboxPolicy";
export {
  translateSessionSandbox,
  type SessionSandboxInputs,
} from "./sandboxSession";
// Session postures, as adapters and the daemon protocol name them.
export { postureOff, postureSchema, stricterPosture } from "../posture";
// Decisions. The gates and `/permissions explain` decide only through these.
export {
  decideBash,
  decideBashScope,
  formatBashAskMessage,
  type BashGateEvaluation,
} from "./bashDecision";
export { decideBashCommand, evaluateBash, formatDecision } from "./messages";
export { decidePath, decidePathScope } from "./pathDecision";
export {
  decideCustomTool,
  decideCustomToolCall,
  formatCustomToolAskMessage,
  absentAnnotatedArgumentNotice,
  noPathProtectionNotice,
  noPathProtectionPrefix,
  safeJsonParse,
} from "./customToolDecision";
// Explanations.
export {
  CompositionChainError,
  explainPermission,
  explainSubagentScope,
  formatExplanation,
  formatSearchExclusionDenial,
} from "./explain";
// Reasons and request text shared by every gate.
export {
  ansi,
  appendPolicySteering,
  denialReasons,
  reachedPathHeading,
} from "./messages";
export {
  hasOwnProtoKey,
  readProperty,
  readStringProperty,
} from "./inputProperties";
// Path resolution and search rewriting the gates apply before deciding.
export {
  decideEveryPath,
  displayPath,
  emptyPathPolicyState,
  loadPathPolicies,
  loadStartupDirectory,
  matchesGlobPattern,
  type BashPathReferenceTrace,
  type PathPolicyState,
} from "../shell/pathPolicy";
export { resolveToolPaths } from "../shell/toolPath";
export { injectRipgrepProtectedPathGlobs } from "../shell/searchPolicy";
export { extractShellCommands, splitShellCommands } from "../shell/parse";
// Directory-glob profile selection: the daemon picks a session's profile, and
// a store review carries the globs.
export { directoryGlobsSchema, matchDirectoryGlobs } from "../directoryGlobs";
// The D23 floor every adopted profile's protected-path rules receive.
export {
  applyGuardFloor,
  formatDroppedCredentialRules,
  type GuardFlooredRules,
} from "../protectedPaths";
// Runtime inputs the adapter supplies.
export {
  absolutePathSchema,
  parseRuntimeInputs,
  type RuntimeInputs,
} from "../runtimeInputs";
// Profile-file schema versions and migrations (D22).
export {
  migrateProfileConfig,
  profileConfigMigrations,
} from "../profileConfigVersion";
// Authoring: open a draft, edit its rules, validate, diff, commit.
export {
  createProfileAuthoringDraft,
  createProfileEditDraft,
  editProfileDraft,
  profileAuthoringDraftSchema,
  profileDefinitionEntries,
  type ProfileAuthoringDraft,
} from "../profileAuthoringModel";
export { profileResolutionLimits } from "../profileResolutionLimits";
export {
  appendCustomToolRules,
  applyProfileAuthoringCommit,
  applyProfileRuleChanges,
  applyProfileRuleEdits,
  loadProfileConfigSnapshot,
  ProfileAuthoringValidationError,
  ProfileConfigConflictError,
  ProfileConfigLoadError,
  ProfileSourceReplacedError,
  profileSourceRevision,
  UnsandboxedRuleRequiresUserPresenceError,
  validateProfileAuthoringCommit,
  type ProfileConfigSnapshot,
  type ProfileSourceWriter,
} from "../profileConfig";
export {
  BeforeSourceUnresolvableError,
  effectiveProfileDiff,
  profileSourceDiff,
  type ProfileSourceDiff,
} from "./authoring";
// Candidate rules derived from a recorded custom-tool request.
export {
  customToolInputCandidates,
  encodeCustomRuleGroups,
  unconstrainedPathWarning,
} from "../ruleEditorDomain";
export type { AskRuleCandidate } from "../policyHelpers";
// Display sanitization: every renderer escapes request and rule text with it.
export { terminalSafeText } from "./terminalText";
