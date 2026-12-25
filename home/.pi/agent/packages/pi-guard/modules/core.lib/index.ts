/**
 * The portable Guard core: the only entry adapters use for operations,
 * decisions, and explanations. It imports no harness SDK, UI, or transport
 * (enforced by dependency-cruiser).
 */
export {
  operationKinds,
  operationPathContext,
  parseOperation,
  type Operation,
  type ToolOwner,
} from "./operations";
// Decisions. The gates and `/permissions explain` decide only through these.
export {
  decideBash,
  decideBashScope,
  formatBashAskMessage,
} from "./bashDecision";
export { decideBashCommand, formatDecision } from "./messages";
export { decidePath, decidePathScope } from "./pathDecision";
export {
  decideCustomTool,
  decideCustomToolCall,
  formatCustomToolAskMessage,
  absentAnnotatedArgumentNotice,
  noPathProtectionNotice,
  safeJsonParse,
} from "./customToolDecision";
// Explanations.
export {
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
export { readProperty, readStringProperty } from "./inputProperties";
// Path resolution and search rewriting the gates apply before deciding.
export {
  decideEveryPath,
  displayPath,
  loadPathPolicies,
  loadStartupDirectory,
  matchesGlobPattern,
  type BashPathReferenceTrace,
} from "../shell/pathPolicy";
export { resolveToolPaths } from "../shell/toolPath";
export {
  injectGrepProtectedPathGlob,
  injectRipgrepProtectedPathGlobs,
} from "../shell/searchPolicy";
export { extractShellCommands, splitShellCommands } from "../shell/parse";
// Runtime inputs the adapter supplies.
export { parseRuntimeInputs } from "../runtimeInputs";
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
} from "../profileAuthoringModel";
export {
  appendCustomToolRules,
  applyProfileAuthoringCommit,
  applyProfileRuleChanges,
  validateProfileAuthoringCommit,
} from "../profileConfig";
export { effectiveProfileDiff } from "./authoring";
// Candidate rules derived from a recorded custom-tool request.
export {
  customToolInputCandidates,
  encodeCustomRuleGroups,
  unconstrainedPathWarning,
} from "../ruleEditorDomain";
// Display sanitization: every renderer escapes request and rule text with it.
export { terminalSafeText } from "./terminalText";
