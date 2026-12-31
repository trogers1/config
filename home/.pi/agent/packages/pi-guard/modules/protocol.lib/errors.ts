import { Type, type Static } from "typebox";

/**
 * Every error the daemon protocol can report (D25). The union is closed, so
 * a client can switch on it exhaustively.
 */
const protocolErrorCodes = [
  /** The hello's (or welcome's) protocol major is not this side's. */
  "protocol_mismatch",
  /** The first frame on a connection was not a hello. */
  "handshake_required",
  /** A frame's body is not valid UTF-8 JSON, or the stream ended mid-frame. */
  "malformed_frame",
  /** A frame's declared length exceeds the frame size cap. */
  "frame_too_large",
  /** A frame's JSON does not match the message schema. */
  "invalid_message",
  /** The role may not connect to this socket, or may not call this method. */
  "role_not_allowed",
  /** The peer's uid or executable is not an approved approver. */
  "peer_not_authorized",
  /** The approver connection limit is already reached. */
  "too_many_approvers",
  /** The request socket's connection limit is already reached. */
  "too_many_connections",
  /** The requestId is already outstanding on this connection. */
  "duplicate_request_id",
  /** The method is not part of this protocol version. */
  "unknown_method",
  /** This connection already registered its session. */
  "session_already_registered",
  /**
   * The registration's `startupCwd` does not resolve to a directory, or the
   * session's view would exceed its allowance in an approver's snapshot.
   */
  "session_root_invalid",
  /** The registration's harness label has no mapping in this daemon. */
  "harness_unsupported",
  /**
   * The profile store is failed, or its source no longer loads, so no session
   * can be given a policy and no profile can be authored. Import or restore.
   */
  "store_unavailable",
  /**
   * The process ancestry walk failed. The daemon refuses rather than treat
   * the session as top-level, which carries more authority (D14).
   */
  "lineage_unavailable",
  /** No live session matches: none registered here, or it has ended. */
  "unknown_session",
  /** No call with this callId exists in the session. */
  "unknown_call",
  /** The callId was already used in this session; calls are never replayed. */
  "call_already_exists",
  /** The call was not allowed, so it cannot begin. */
  "call_not_allowed",
  /** The call was cancelled before it began or was redeemed. */
  "call_cancelled",
  /** The call already began; begin is single-use. */
  "call_already_begun",
  /** The call has not begun, so it cannot finish. */
  "call_not_begun",
  /** The call is not a shell call, so it has no run to finish. */
  "call_not_shell",
  /** The call already finished; finish is single-use. */
  "call_already_finished",
  /** The operation differs from the one that was decided. */
  "operation_mismatch",
  /** The policy or posture revision changed since the decision. */
  "stale_revision",
  /**
   * The sandbox self-check has not passed, so no shell call can begin. The
   * call keeps its decision and can begin once a check passes.
   */
  "sandbox_unavailable",
  /**
   * The exec ticket is unknown or from another epoch. A malformed ticket
   * never gets this far: `exec.redeem`'s params schema refuses it as an
   * `invalid_message`.
   */
  "ticket_invalid",
  /** The exec ticket was already redeemed. */
  "ticket_used",
  /** The session's pending-ASK limit, or the global one, is reached. */
  "too_many_pending",
  /** A child session asked for a posture wider than its parent's. */
  "posture_exceeds_parent",
  /**
   * The registration asked for `allow`, which needs proof that no
   * guard-exec launched the session; the daemon records none yet (D14).
   */
  "posture_not_permitted",
  /** No pending ASK has this askId. */
  "unknown_ask",
  /** Another approver's decision already resolved the ASK. */
  "already_resolved",
  /** The decision was made against an older view of the ASK. */
  "stale_view",
  /** The decision's attestation is not accepted. */
  "attestation_invalid",
  /**
   * A saved rule edit runs Bash outside the sandbox (`sandbox: "off"`), and
   * the decision's attestation does not prove user presence.
   */
  "unsandboxed_rule_requires_user_presence",
  /**
   * The save's rule edits cannot be written: the ASK is not a call's, the
   * session's profile is not one the user owns, or the edited profile file
   * would not be valid. Nothing was written and the ASK is still pending.
   */
  "save_refused",
  /**
   * The connection does not hold this review: a newer one replaced it, it was
   * committed, it belongs to another connection, it is of another kind of
   * change, or it lists no change to the profile asked for. Nothing was
   * written.
   */
  "unknown_review",
  /**
   * The store, the source it would replace, or the backup it would restore is
   * not as it was reviewed. Nothing was written; review the change again.
   */
  "stale_review",
  /**
   * The source cannot be installed: it does not load as a profile file, is
   * over the store's size cap, or is not well-formed Unicode. Nothing was
   * written.
   */
  "source_refused",
  /**
   * An import declares a prompt file it carries no text for, or a draft's own
   * profile declares one with neither text nor a usable stored copy.
   */
  "prompt_missing",
  /**
   * A prompt file given is over the size cap or not well-formed Unicode, is
   * declared by no profile (for a draft, not by its own) or given twice, or
   * there are too many.
   */
  "prompt_refused",
  /**
   * The draft does not make a valid profile file. The message lists what is
   * wrong by section of the draft. Nothing was written.
   */
  "draft_refused",
  /** No profile has this name. */
  "unknown_profile",
  /**
   * The profile is not one the user's own file declares (a built-in, say), or
   * is too large to send as a draft. An import can still change the file.
   */
  "profile_not_editable",
  /** There is no backup, or it cannot be read safely. Nothing was written. */
  "backup_unavailable",
  /**
   * The review, or the detail of one profile or prompt file in it, would be
   * over its byte budget. Nothing is held to commit, and nothing was written.
   */
  "review_too_large",
  /**
   * The new source may be on disk, but the daemon could not finish recording
   * it. Every governed call is denied while the store shows as failed; if it
   * does, import or restore again. When only the store's recovery could not be
   * recorded, calls are denied until the daemon restarts. The message says
   * which, and when a restore has made the source it replaced the backup, so
   * that restoring again would reinstall that one.
   */
  "store_change_unrecorded",
  /**
   * The daemon failed unexpectedly; the request was not applied. The one
   * exception is an `ask.decide` save that failed once its rules were, or may
   * have been, written: the message says which, and the ASK is withdrawn.
   */
  "internal_error",
] as const;

export const protocolErrorCodeSchema = Type.Enum(protocolErrorCodes);
export type ProtocolErrorCode = Static<typeof protocolErrorCodeSchema>;

/**
 * Errors that end a connection: the daemon sends one `error` frame with
 * one of these codes, then closes. Requests that reach a method answer with
 * a response that carries the method's own codes instead.
 */
export const connectionErrorCodes = [
  "protocol_mismatch",
  "handshake_required",
  "malformed_frame",
  "frame_too_large",
  "invalid_message",
  "role_not_allowed",
  "peer_not_authorized",
  "too_many_approvers",
  "too_many_connections",
  "duplicate_request_id",
  "unknown_method",
  "internal_error",
] as const satisfies readonly ProtocolErrorCode[];

/** Codes any method's response may carry, besides the method's own. */
export const commonResponseErrorCodes = [
  "internal_error",
] as const satisfies readonly ProtocolErrorCode[];

/** A protocol violation or failure, carrying the code sent on the wire. */
export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;

  constructor({
    code,
    message,
    cause,
  }: {
    readonly code: ProtocolErrorCode;
    readonly message: string;
    /** The underlying failure, such as a JSON or schema error. */
    readonly cause?: unknown;
  }) {
    super(message, { cause });
    this.name = "ProtocolError";
    this.code = code;
  }
}
