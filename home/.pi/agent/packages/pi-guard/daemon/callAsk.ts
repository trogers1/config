import { type Operation, type ToolOwner } from "../modules/core.lib";
import { type Approval, type AskRequest } from "../modules/engine.lib";
import {
  TooManyPendingError,
  type AskOutcome,
  type AskView,
} from "./askBroker";
import { isUndecided } from "./callTable";
import { type HandlerConnection } from "./handler";
import { ownSession } from "./ownSession";
import { reportSessionChange } from "./sessionReports";
import { type Session } from "./sessions";

// A call's ASK (D28): the engine's question goes to the approvers as a broker
// ASK, and the approver's answer goes back to the engine, which is awaiting
// it inside its evaluation. Opening the ASK and marking the call pending
// share one tick; after every await the session and the call are checked
// again, so a cancel or a session end during the wait is a deny.

/** One call's way to the approvers. */
export type CallAsker = {
  /** The engine's `OperationApprover.ask` for this call. */
  readonly ask: (request: AskRequest) => Promise<Approval>;
  /** Resolves with the ASK's id once one is opened for the call. */
  readonly opened: Promise<string>;
  /** Why the broker refused to open the ASK (`too_many_pending`), if it did. */
  readonly refusal: () => string | undefined;
};

/**
 * Whether a call still waits for its decision on the session that owns
 * `connection`: deciding or pending, and, given `askId`, pending on that
 * ASK. A cancel or a session end makes it false.
 */
export function isWaiting({
  connection,
  session,
  callId,
  askId,
}: {
  readonly connection: HandlerConnection;
  readonly session: Session;
  readonly callId: string;
  readonly askId?: string;
}): boolean {
  if (ownSession({ connection }) !== session) return false;
  const record = session.calls.record({ callId });
  if (askId === undefined) return isUndecided({ record });
  return record.state === "pending" && record.askId === askId;
}

/** A deny: what every answer but an approver's allow, still current, is. */
const denied: Approval = { approved: false };

/**
 * The engine's answer for a fresh allow: the policy the ASK was decided
 * under is re-read, as Pi's own approver does after its prompt. A changed
 * policy restarts the evaluation; one that cannot be read denies.
 */
async function freshAllow({
  request,
  waiting,
}: {
  readonly request: AskRequest;
  readonly waiting: () => boolean;
}): Promise<Approval> {
  if (request.freshness === undefined) return { approved: true };
  const freshness = await request.freshness();
  // Checked again after the await.
  if (!waiting()) return denied;
  switch (freshness) {
    case "unchanged":
      return { approved: true };
    case "changed":
      return { approved: false, stale: true };
    case "failed":
      return { approved: false, stale: true, refreshFailed: true };
  }
}

/** The engine's answer for an approver's choice; the call still waits. */
function approvalOf({
  choice,
  request,
  waiting,
}: {
  readonly choice: Extract<AskOutcome, { readonly kind: "decided" }>["choice"];
  readonly request: AskRequest;
  readonly waiting: () => boolean;
}): Approval | Promise<Approval> {
  switch (choice.kind) {
    case "allowOnce":
      return freshAllow({ request, waiting });
    case "deny":
      return denied;
    case "save":
      // Saving is not approval (D16): the engine adopts the saved policy and
      // decides the call again.
      return {
        approved: false,
        profileUpdated: true,
        savedDecision: choice.savedDecision,
      };
  }
}

/**
 * The asker for one reserved call. A call gets one ASK (fail closed): an
 * evaluation that restarts and asks again is denied, so an approver's answer
 * is never applied to a question it was not shown. That includes a call whose
 * saved rules still leave something to ask.
 */
export function createCallAsker({
  connection,
  session,
  callId,
  operation,
  owner,
}: {
  readonly connection: HandlerConnection;
  readonly session: Session;
  readonly callId: string;
  readonly operation: Operation;
  readonly owner: ToolOwner;
}): CallAsker {
  let markOpened: ((askId: string) => void) | undefined;
  const opened = new Promise<string>((resolve) => {
    markOpened = resolve;
  });
  let askId: string | undefined;
  let refused: string | undefined;
  /** Whether the call still waits, on its session, as deciding or its ASK. */
  const waiting = (): boolean =>
    isWaiting({ connection, session, callId, askId });
  /**
   * Open the ASK and mark the call pending, in one tick; `undefined` when
   * the broker is at a pending limit.
   */
  const openAsk = ({
    request,
  }: {
    readonly request: AskRequest;
  }): Promise<Approval> | undefined => {
    let settle: ((outcome: AskOutcome) => void) | undefined;
    const outcome = new Promise<AskOutcome>((resolve) => {
      settle = resolve;
    });
    // The engine asks after adopting the store's policy: a change it made
    // reaches the owner and the approvers before the ASK it leads to.
    reportSessionChange({ session, services: connection.services });
    let opening: AskView;
    try {
      opening = connection.services.asks.open({
        sessionId: session.sessionId,
        subject: {
          kind: "call",
          callId,
          operation,
          owner,
          message: `${request.title}\n\n${request.message}`,
        },
        onResolved: ({ outcome: resolved }) => {
          // In the tick the save was applied: from here the call is decided
          // under the policy it wrote, and no other. A failure to mark it
          // still settles the ASK, so the call is denied, not left waiting.
          try {
            if (resolved.kind === "decided" && resolved.choice.kind === "save")
              session.calls.markSaved({
                callId,
                askId: opening.askId,
                policy: resolved.choice.revision,
              });
          } finally {
            settle?.(resolved);
          }
        },
      });
    } catch (error) {
      if (!(error instanceof TooManyPendingError)) throw error;
      refused = error.message;
      return undefined;
    }
    askId = opening.askId;
    session.calls.markPending({ callId, askId });
    markOpened?.(askId);
    return outcome.then((resolved) =>
      // Checked again after the await: a cancel or a session end denies.
      waiting() && resolved.kind === "decided"
        ? approvalOf({ choice: resolved.choice, request, waiting })
        : denied,
    );
  };
  const ask = (request: AskRequest): Promise<Approval> => {
    if (askId !== undefined || !waiting()) return Promise.resolve(denied);
    return openAsk({ request }) ?? Promise.resolve(denied);
  };
  return { ask, opened, refusal: () => refused };
}
