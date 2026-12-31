import {
  type EventMessage,
  type MethodResult,
  type ResponseMessage,
} from "../modules/protocol.lib";
import { AskAlreadyResolvedError } from "./askBroker";
import { type AuditEvent } from "./auditRecords";
import { createCallAsker, isWaiting } from "./callAsk";
import {
  CallAlreadyExistsError,
  CallTableFullError,
  undecidedRecord,
  UnknownCallError,
  type Revisions,
} from "./callTable";
import {
  auditedTarget,
  decideCall,
  requestedCommand,
  type CallOutcome,
} from "./decideCall";
import {
  failed,
  succeeded,
  type HandlerConnection,
  type HandlerInput,
} from "./handler";
import { appendOrLog, logLifecycle } from "./log";
import { ownSession, ownSessionOrFailure } from "./ownSession";
import { sandboxedDecision } from "./sandboxedDecision";
import { reportSessionChange } from "./sessionReports";
import {
  changedRevision,
  currentRevisions,
  revisionsInForce,
  type Session,
} from "./sessions";

/** Why a call is denied when its session ended while it was decided. */
const sessionEndedMessage =
  "The session ended before the call was decided, so it is denied";

/** Why a call is denied when it was cancelled while it was decided. */
const cancelledMessage = "The call was cancelled before it was decided";

/** Why a call is denied when its session's posture changed while it was decided. */
export const postureChangedMessage =
  "The session's posture changed before the call was decided, so it is denied";

/** Why a call is denied when the policy changed while it was decided. */
export const policyChangedMessage =
  "The policy changed before the call was decided, so it is denied";

/** Why a call is denied, by the revision that changed while it was decided. */
const revisionChangedMessages = {
  policy: policyChangedMessage,
  posture: postureChangedMessage,
} satisfies Record<keyof Revisions, string>;

/** Why a pending call is denied when deciding it failed. */
const undecidedMessage =
  "The call could not be decided after its ASK, so it is denied";

/** The lifecycle code logged when a pending call fails to resolve. */
const callResolveFailedCode = "call_resolve_failed";

/** The lifecycle code logged when `call.resolved` cannot be sent. */
const callResolvedSendFailedCode = "call_resolved_send_failed";

type DecidedResult = Pick<
  CallOutcome,
  "decision" | "message" | "rewrittenOperation"
>;

/** A decision as the wire states it, in a response or in `call.resolved`. */
function decidedProperties({
  outcome,
}: {
  readonly outcome: DecidedResult;
}): DecidedResult {
  const { decision, message, rewrittenOperation } = outcome;
  return {
    decision,
    message,
    ...(rewrittenOperation === undefined ? {} : { rewrittenOperation }),
  };
}

/** The audit record of a call's decision. */
function decidedEvent({
  session,
  request,
  command,
  decision,
}: {
  readonly session: Session;
  readonly request: HandlerInput<"call.request">["request"];
  readonly command: CallOutcome["command"];
  readonly decision: CallOutcome["decision"];
}): AuditEvent {
  const { callId, operation } = request.params;
  return {
    kind: "call.decided",
    sessionId: session.sessionId,
    callId,
    operationKind: operation.kind,
    command,
    target: auditedTarget({ operation }),
    decision,
  };
}

function decidedResponse({
  request,
  outcome,
}: {
  readonly request: HandlerInput<"call.request">["request"];
  readonly outcome: DecidedResult;
}): ResponseMessage<"call.request"> {
  return succeeded({
    request,
    result: { state: "decided", ...decidedProperties({ outcome }) },
  });
}

// A session's tool calls: deciding one (`call.request`), cancelling a pending
// one (`call.cancel`), and starting an allowed one (`call.begin`), which
// issues a shell call's exec ticket.

/** Reserve the call's id; a failure answer when it cannot be reserved. */
function reserveCall({
  request,
  connection,
  session,
}: {
  readonly request: HandlerInput<"call.request">["request"];
  readonly connection: HandlerConnection;
  readonly session: Session;
}): ResponseMessage<"call.request"> | undefined {
  const { callId, operation } = request.params;
  try {
    // In the tick `call.request` arrived in: the policy and posture it is
    // decided under. The engine adopts the store's policy as it starts.
    const dropped = session.calls.reserve({
      callId,
      operation,
      reservedUnder: revisionsInForce({
        session,
        store: connection.services.store,
      }),
    });
    // It can no longer finish, so its denials are not kept for it.
    if (dropped?.state === "begun" && dropped.logTag !== undefined)
      connection.services.denials.drop({ logTag: dropped.logTag });
    return undefined;
  } catch (error) {
    if (error instanceof CallAlreadyExistsError)
      return failed({
        request,
        code: "call_already_exists",
        message: error.message,
      });
    if (error instanceof CallTableFullError)
      return failed({
        request,
        code: "too_many_pending",
        message: error.message,
      });
    throw error;
  }
}

/** The outcome to answer, and whether it is the call's recorded decision. */
type Settled = { readonly outcome: DecidedResult; readonly recorded: boolean };

/**
 * Record the engine's outcome, in one tick: a call whose session ended or
 * that was cancelled meanwhile is denied, and is not recorded again; one
 * whose session's posture changed meanwhile is recorded as denied. The
 * caller sends the outcome: as the response, or as `call.resolved`.
 */
function recordOutcome({
  request,
  connection,
  session,
  outcome: decided,
}: {
  readonly request: HandlerInput<"call.request">["request"];
  readonly connection: HandlerConnection;
  readonly session: Session;
  readonly outcome: CallOutcome;
}): Settled {
  const { callId } = request.params;
  if (ownSession({ connection }) !== session)
    return {
      outcome: { decision: "deny", message: sessionEndedMessage },
      recorded: false,
    };
  if (!isWaiting({ connection, session, callId }))
    return {
      outcome: { decision: "deny", message: cancelledMessage },
      recorded: false,
    };
  // The policy the engine decided under, read in the tick it decided in.
  const revisions = currentRevisions({ session });
  // The engine decided under the policy and posture the call was reserved
  // under; a decision that outlived a posture change, or an allow that
  // outlived a policy change, is denied, not recorded as made. The engine's
  // own deny keeps its reason: a failed store's names the failure.
  const reserved = undecidedRecord({
    current: session.calls.record({ callId }),
    step: "be decided",
  });
  const changed = changedRevision({
    held: reserved.reservedUnder,
    current: revisions,
  });
  const outcome =
    changed === undefined ||
    (changed === "policy" && decided.decision === "deny")
      ? decided
      : ({
          decision: "deny",
          message: revisionChangedMessages[changed],
          command: decided.command,
        } satisfies CallOutcome);
  try {
    connection.services.audit.append({
      event: decidedEvent({
        session,
        request,
        command: outcome.command,
        decision: outcome.decision,
      }),
    });
  } catch (error) {
    // Fail closed: a decision that cannot be audited is never allowed.
    session.calls.markDecided({ callId, decision: "deny", revisions });
    throw error;
  }
  const { decision, sandboxApproval, rewrittenOperation } = outcome;
  session.calls.markDecided({
    callId,
    decision,
    revisions,
    sandboxApproval,
    rewrittenOperation,
  });
  return { outcome, recorded: true };
}

/** What `call.request` answers first: the decision, or the call's ASK. */
type FirstAnswer =
  | { readonly kind: "decided"; readonly outcome: CallOutcome }
  | { readonly kind: "pending"; readonly askId: string };

/**
 * Withdraw a call's ASK, as a deny. One an approver already resolved is
 * left as it is: the call it answered is no longer waiting for it.
 */
function withdrawAsk({
  connection,
  askId,
}: {
  readonly connection: HandlerConnection;
  readonly askId: string;
}): void {
  try {
    connection.services.asks.withdraw({ askId });
  } catch (error) {
    if (!(error instanceof AskAlreadyResolvedError)) throw error;
  }
}

/**
 * Fail closed: a call the engine could not decide is denied, and its ASK,
 * if it has one, withdrawn. The deny is audited like any decision; a record
 * that cannot be written is logged, because the call is denied either way.
 */
function denyUndecided({
  request,
  connection,
  session,
}: {
  readonly request: HandlerInput<"call.request">["request"];
  readonly connection: HandlerConnection;
  readonly session: Session;
}): void {
  const { callId, operation } = request.params;
  if (!isWaiting({ connection, session, callId })) return;
  const record = session.calls.record({ callId });
  const revisions = currentRevisions({ session });
  session.calls.markDecided({ callId, decision: "deny", revisions });
  appendOrLog({
    audit: connection.services.audit,
    event: decidedEvent({
      session,
      request,
      // As requested: the evaluation that might have rewritten it failed.
      command: requestedCommand({ operation }),
      decision: "deny",
    }),
  });
  if (record.state === "pending")
    withdrawAsk({ connection, askId: record.askId });
}

/**
 * Finish a pending call: when the engine has the approver's answer, record
 * the decision and send it as `call.resolved`. A call cancelled or a session
 * ended meanwhile is not recorded, and nothing is sent: the adapter was told
 * (`cancelled`) or is gone. A failure denies, and is logged, because no
 * request is left to answer it.
 */
function resolveLater({
  request,
  connection,
  session,
  askId,
  evaluation,
}: {
  readonly request: HandlerInput<"call.request">["request"];
  readonly connection: HandlerConnection;
  readonly session: Session;
  readonly askId: string;
  readonly evaluation: Promise<CallOutcome>;
}): void {
  const { callId } = request.params;
  // A send that fails is logged: it never changes the recorded decision.
  const resolved = ({ outcome }: { readonly outcome: DecidedResult }) => {
    try {
      connection.sendEvent({
        message: {
          type: "event",
          event: "call.resolved",
          data: { callId, askId, ...decidedProperties({ outcome }) },
        } satisfies EventMessage<"call.resolved">,
      });
    } catch (error) {
      logLifecycle({ code: callResolvedSendFailedCode, detail: String(error) });
    }
  };
  const denied = (error: unknown) => {
    logLifecycle({ code: callResolveFailedCode, detail: String(error) });
    denyUndecided({ request, connection, session });
    resolved({ outcome: { decision: "deny", message: undecidedMessage } });
  };
  evaluation.then((outcome) => {
    let settled: Settled;
    try {
      settled = recordOutcome({ request, connection, session, outcome });
    } catch (error) {
      // A decision that could not be recorded is denied (fail closed).
      denied(error);
      return;
    }
    if (settled.recorded) resolved({ outcome: settled.outcome });
  }, denied);
}

/**
 * Answer `call.request`: reserve the callId before the first await, decide
 * through the session's engine, then re-check the session before recording.
 */
export async function handleCallRequest({
  request,
  connection,
}: HandlerInput<"call.request">): Promise<ResponseMessage<"call.request">> {
  const owned = ownSessionOrFailure({ request, connection });
  if (!owned.ok) return owned.failure;
  const { session } = owned;
  const { callId, operation, owner } = request.params;
  const reserved = reserveCall({ request, connection, session });
  if (reserved !== undefined) return reserved;
  const asker = createCallAsker({
    connection,
    session,
    callId,
    operation,
    owner,
  });
  const decide = () =>
    decideCall({
      session,
      callId,
      operation,
      owner,
      ask: asker.ask,
      reportState: () =>
        reportSessionChange({ session, services: connection.services }),
    });
  const evaluation =
    operation.kind === "shell"
      ? sandboxedDecision({
          connection,
          session,
          callId,
          command: operation.command,
          decide,
        })
      : decide();
  let first: FirstAnswer;
  try {
    first = await Promise.race([
      evaluation.then((outcome) => ({ kind: "decided", outcome }) as const),
      asker.opened.then((askId) => ({ kind: "pending", askId }) as const),
    ]);
  } catch (error) {
    denyUndecided({ request, connection, session });
    throw error;
  }
  if (first.kind === "pending") {
    const { askId } = first;
    resolveLater({ request, connection, session, askId, evaluation });
    return succeeded({ request, result: { state: "pending", askId } });
  }
  const settled = recordOutcome({
    request,
    connection,
    session,
    outcome: first.outcome,
  });
  const refusal = asker.refusal();
  if (refusal !== undefined)
    return failed({ request, code: "too_many_pending", message: refusal });
  return decidedResponse({ request, outcome: settled.outcome });
}

/**
 * Answer `call.cancel` (D19): deny a call that is still deciding or pending,
 * and audit it; a call that already has its outcome is left as it is.
 */
export function handleCallCancel({
  request,
  connection,
}: HandlerInput<"call.cancel">): ResponseMessage<"call.cancel"> {
  const owned = ownSessionOrFailure({ request, connection });
  if (!owned.ok) return owned.failure;
  const { session } = owned;
  const { callId } = request.params;
  let outcome: MethodResult<"call.cancel">["outcome"];
  let before: ReturnType<Session["calls"]["record"]>;
  try {
    before = session.calls.record({ callId });
    outcome = session.calls.cancel({ callId });
  } catch (error) {
    if (!(error instanceof UnknownCallError)) throw error;
    // The table may have dropped a call that began; its ticket must still
    // stop running.
    connection.services.tickets.cancelCall({
      sessionId: session.sessionId,
      callId,
    });
    return failed({ request, code: "unknown_call", message: error.message });
  }
  // The approvers stop being asked (D19); the engine sees the deny.
  if (outcome === "cancelled" && before.state === "pending")
    withdrawAsk({ connection, askId: before.askId });
  // A call that began keeps its outcome, but its ticket no longer runs.
  if (before.state === "begun")
    connection.services.tickets.cancelCall({
      sessionId: session.sessionId,
      callId,
    });
  // Already denied: a record that cannot be written fails the request, and
  // the call stays cancelled.
  if (outcome === "cancelled")
    connection.services.audit.append({
      event: {
        kind: "call.cancelled",
        sessionId: session.sessionId,
        callId,
        cause: "request",
      },
    });
  return succeeded({ request, result: { outcome } });
}
