import type { Posture } from "../posture";
import type { ProfilePromptFileError } from "../profilePromptFile";
import type {
  AskRuleCandidate,
  BashPathReferenceTrace,
} from "../core.lib/index";
import type {
  BashRuleScope,
  DecisionOutcome,
  DecisionSource,
  DecisionSuggestion,
  DurableDecision,
  OrdinaryPathRuleKind,
  PathContext,
  PermissionRequestKind,
  PolicyConfig,
  Rule,
} from "../policyHelpers";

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

export type Approval =
  | (ApprovalBase & { profileUpdated?: false })
  | (ApprovalBase & {
      /** Profile rules were persisted; the caller must re-evaluate the request. */
      profileUpdated: true;
      /** Deny when any saved rule denies, otherwise allow. */
      savedDecision: DurableDecision;
    });

/** Whether the policy a decision used still holds after a UI await. */
export type Freshness = "unchanged" | "changed" | "failed";

/**
 * What a changed profile source does to the active profile while the source
 * still defines it: keep it, or select again as at session start.
 */
export type SourceChangePolicy = "keep-active" | "re-select";

/**
 * What the prompt section does when the profile's prompt file cannot be
 * used: fail with the file's error, or say so in one fixed line and give the
 * error to `report`, once until a prompt file is read again or the failure's
 * message changes. Any other error fails the section either way.
 */
export type PromptFileFailurePolicy =
  | { readonly kind: "fail" }
  | {
      readonly kind: "say-unavailable";
      readonly report: (failure: {
        readonly error: ProfilePromptFileError;
      }) => void;
    };

/**
 * Reads the prompt file `profile` declares as `declaredPath` in the source
 * with `sourceRevision`, the one whose policy the section composes. Throws
 * `ProfilePromptFileError` for one that cannot be used.
 */
export type ReadPromptFile = ({
  profile,
  declaredPath,
  sourceRevision,
}: {
  readonly profile: ProfileName;
  readonly declaredPath: string;
  readonly sourceRevision: string;
}) => string;

export type RefreshAfterUiAwait = () => Promise<Freshness>;

export type PendingRuleChangeDraft =
  | {
      kind: "bash";
      pattern: string;
      scope?: BashRuleScope;
      replacePattern?: string;
      requestedValue?: string;
      matchedRule?: string;
      matchedPattern?: string;
    }
  | {
      kind: OrdinaryPathRuleKind;
      pathMatch?: Extract<
        AskRuleCandidate,
        { kind: OrdinaryPathRuleKind }
      >["pathMatch"];
      pattern: string;
      contexts?: readonly PathContext[];
      replacePattern?: string;
      requestedValue?: string;
      source?: string;
      matchedRule?: string;
      matchedPattern?: string;
    };

/**
 * The durable rule save a gate can offer for one ASK. The approver turns it
 * into its editor; the gate never sees the editor or its retained rows.
 */
export type SaveOffer =
  | {
      readonly kind: "bash";
      /** The command as evaluated, after protected-path rewriting. */
      readonly command: string;
      readonly commands: ReadonlyArray<{
        readonly pattern: string;
        readonly rule?: Rule;
      }>;
      readonly pathTraces: readonly BashPathReferenceTrace[];
    }
  | { readonly kind: "path"; readonly draft: PendingRuleChangeDraft }
  | {
      readonly kind: "custom";
      readonly toolName: string;
      /** The immutable tool input captured at the tool-call boundary. */
      readonly input: unknown;
    };

/** How one ASK was resolved, for a host that keeps a decision log. */
export type GateDecision = {
  readonly kind: PermissionRequestKind;
  /** What was asked for, unredacted. */
  readonly request: string;
  /** The save the ASK could offer, or why no rule can answer it. */
  readonly suggestion:
    SaveOffer | Extract<DecisionSuggestion, { kind: "none" }>;
  /** Guidance of the ASK rules involved, once each. */
  readonly askRuleGuidance: readonly string[];
  readonly posture: Posture | null;
  readonly source: DecisionSource;
  readonly outcome: DecisionOutcome;
};

/** Told every resolved ASK. It must not throw: it never decides a request. */
export type RecordGateDecision = (decision: GateDecision) => void;

/** One ASK, as the gates hand it to whoever can answer it. */
export type AskRequest = {
  readonly kind: PermissionRequestKind;
  readonly title: string;
  readonly message: string;
  /** Offers "Save rule(s) to profile…"; absent when nothing can be saved. */
  readonly save?: SaveOffer;
  /** Re-checks the policy after each await on the answer. */
  readonly freshness?: RefreshAfterUiAwait;
};

/** The tool call an approver is opened for. */
type ApprovedOperation = {
  readonly toolName: string;
  readonly callId: string;
};

/** Answers the ASKs of one tool-call operation, across its restarted attempts. */
export type OperationApprover = {
  /** Read at decision time: whether anyone can answer an ASK. */
  readonly interactive: boolean;
  ask(request: AskRequest): Promise<Approval>;
  /** Drops the per-operation state; called when the operation finishes. */
  close(): void;
};

export type Approver = {
  openOperation(operation: ApprovedOperation): OperationApprover;
};

/** A profile's name: a key of the adopted policy config's profiles. */
export type ProfileName = Extract<keyof PolicyConfig["profiles"], string>;

/** The process-level effects and live ownership checks the session needs. */
export type SessionHost = {
  /** `undefined` clears it. */
  publishActiveProfile(options: {
    readonly profile: ProfileName | undefined;
  }): void;
  /** `undefined` clears it. */
  publishPosture(options: { readonly posture: Posture | undefined }): void;
  isShellExecutorOwned(): boolean;
};

/**
 * The part of a history entry the engine reads. Pi's entries have more
 * shape; `guard.ts` proves they fit this one at compile time.
 */
export type SessionHistoryEntry = {
  readonly type: string;
  readonly customType?: string;
  readonly data?: unknown;
};

/** The session's history, as engine code sees it. */
type SessionHistory = {
  entries(): readonly SessionHistoryEntry[];
  append(options: { readonly type: string; readonly data: unknown }): void;
};

export type SessionNotifyLevel = "info" | "warning" | "error";

/**
 * Everything the engine needs from the harness for one event. Every member
 * reads the event's context when it is used, never earlier, so a value that
 * changes during an await (`signal`, `interactive`, `cwd`) is seen as it is.
 * Never spread it or copy its members into fields.
 */
export type SessionSurface = {
  readonly cwd: string;
  readonly interactive: boolean;
  readonly signal: AbortSignal | undefined;
  notify(options: {
    readonly level: SessionNotifyLevel;
    readonly message: string;
  }): void;
  setStatus(options: {
    readonly slot: string;
    readonly text: string | undefined;
  }): void;
  readonly history: SessionHistory;
};

/**
 * Why a session started. A startup applies the startup-profile request; the
 * other reasons keep the session's own selection.
 */
export type SessionStartReason =
  "startup" | "reload" | "new" | "resume" | "fork";

/** A tool call the guard refuses, and why. */
export type CallBlock = { readonly block: true; readonly reason: string };

/** Test-only observation seam for ordering assertions at the guarded boundary. */
export type GuardOperationObserver = {
  readonly onRefreshRequested?: (options: {
    readonly toolName: string;
  }) => void;
  readonly onRefreshStarted?: (options: { readonly toolName: string }) => void;
  readonly onEvaluationStarted?: (options: {
    readonly toolName: string;
  }) => void;
};
