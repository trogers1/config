/**
 * The Guard session engine: the harness-independent half of Pi's extension.
 * It imports no harness SDK, UI, or transport (enforced by dependency-cruiser).
 */
export {
  profileConflictReminderEntryType,
  profileEntryType,
  explicitBashPermissionTitle,
  gateBlockReasons,
  guardPromptLines,
  invalidPermissionsReason,
  parseErrorBashPermissionTitle,
  PERMISSION_BLOCK_PREFIX,
  profileActivationErrors,
  sandboxUnavailableReason,
} from "./constants";
export { createSessionEngine, type SessionEngine } from "./engine";
export { missingProfileMessage } from "./profiles";
export { askCandidateIdentity, deriveAskCandidates } from "./ruleSaving";
export { decideUserBash } from "./sandbox";
export type {
  SandboxApproval,
  SandboxPort,
  SandboxResolution,
  SandboxResolveInputs,
} from "./sandbox";
export type { SandboxOverride } from "./state";
export { userBashConfigurationBlock } from "./userBash";
// What a host's `readPromptFile` holds to and throws.
export {
  maximumPromptFileBytes,
  ProfilePromptFileError,
} from "../profilePromptFile";
export {
  resolveStartupProfile,
  startupProfileErrors,
  startupProfileFlagName,
} from "./startupProfile";
export type {
  Approval,
  Approver,
  AskRequest,
  GateDecision,
  GuardOperationObserver,
  OperationApprover,
  PendingRuleChangeDraft,
  ProfileName,
  PromptFileFailurePolicy,
  ReadPromptFile,
  RecordGateDecision,
  RefreshAfterUiAwait,
  SaveOffer,
  SessionHistoryEntry,
  SessionHost,
  SessionNotifyLevel,
  SessionSurface,
  SourceChangePolicy,
} from "./types";
