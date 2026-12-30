import { ProfileSourceReplacedError } from "../modules/core.lib";
import {
  type MethodErrorCode,
  type ResponseMessage,
} from "../modules/protocol.lib";
import {
  AskAlreadyResolvedError,
  type DecideParams,
  type SaveChoice,
  StaleViewError,
  UnknownAskError,
} from "./askBroker";
import { failed, succeeded, type HandlerInput } from "./handler";
import { logLifecycle } from "./log";
import { SaveRefusedError, saveRules } from "./saveRules";

// `ask.decide`: an approver's decision on a pending ASK. The first valid
// decision wins; the broker checks and applies it in one tick. A save commits
// its rules first, in that same tick.

/** The lifecycle code logged when a save's ASK could not be resolved as one. */
const saveUnresolvedCode = "ask_save_unresolved";

/** What a save that failed part way did to the rules, as its answer says. */
export const saveWrittenMessages = {
  saved: ({ revision }: { readonly revision: string }) =>
    `The rules were saved at revision ${revision}`,
  maybeSaved: "The rules may have been saved",
} as const;

/**
 * Whether the attestation proves a user was present (D29). Every kind
 * defined today does: `localUiTouchId` is trusted because only a verified
 * approver peer can send `ask.decide` (D3; real Touch ID is M6). A new kind
 * must be decided here.
 */
function provesUserPresence({
  attestation,
}: {
  readonly attestation: DecideParams["attestation"];
}): boolean {
  switch (attestation.kind) {
    case "localUiTouchId":
      return true;
  }
}

/**
 * The failed answer to a broker or save refusal. Anything else (a failed audit
 * write, a bug) is rethrown and answered `internal_error`. Nothing was
 * applied and the ASK stays pending either way; a save that wrote its rules
 * and then failed does not come here (`withdrawnSave`).
 */
function refusal({
  request,
  error,
}: {
  readonly request: HandlerInput<"ask.decide">["request"];
  readonly error: unknown;
}): ResponseMessage<"ask.decide"> {
  const code: MethodErrorCode<"ask.decide"> | undefined =
    error instanceof UnknownAskError
      ? "unknown_ask"
      : error instanceof AskAlreadyResolvedError
        ? "already_resolved"
        : error instanceof StaleViewError
          ? "stale_view"
          : error instanceof SaveRefusedError
            ? error.code
            : undefined;
  if (code === undefined || !(error instanceof Error)) throw error;
  return failed({ request, code, message: error.message });
}

/**
 * End the ASK of a save that failed once its rules were, or may have been,
 * written: a pending ASK would say nothing had been saved. It is withdrawn,
 * so the call is denied, and the answer says what was `written`.
 */
function withdrawnSave({
  request,
  connection,
  written,
  error,
}: HandlerInput<"ask.decide"> & {
  readonly written: string;
  readonly error: unknown;
}): ResponseMessage<"ask.decide"> {
  // Answered here, not rethrown, so the connection does not log it.
  const { askId } = request.params;
  const cause = error instanceof Error ? error.cause : undefined;
  const reason =
    cause instanceof Error
      ? `${String(error)}: ${String(cause)}`
      : String(error);
  logLifecycle({
    code: saveUnresolvedCode,
    detail: `ASK ${askId}: ${written}: ${reason}`,
  });
  try {
    connection.services.asks.withdraw({ askId });
  } catch (withdrawError) {
    // No longer pending either way; the answer must still say what was written.
    if (
      !(withdrawError instanceof AskAlreadyResolvedError) &&
      !(withdrawError instanceof UnknownAskError)
    )
      throw withdrawError;
  }
  return failed({
    request,
    code: "internal_error",
    message: `${written}, but the ASK could not be resolved as a save; it was withdrawn and its call denied`,
  });
}

/** Save the choice's rules, then resolve the ASK as saved. */
function decideSave({
  request,
  connection,
  choice,
}: HandlerInput<"ask.decide"> & {
  readonly choice: SaveChoice;
}): ResponseMessage<"ask.decide"> {
  const { asks } = connection.services;
  const { askId, viewRevision, attestation } = request.params;
  let applied: ReturnType<typeof saveRules>;
  try {
    applied = saveRules({
      view: asks.decidable({ askId, viewRevision }),
      choice,
      userPresenceProven: provesUserPresence({ attestation }),
      services: connection.services,
    });
  } catch (error) {
    if (!(error instanceof ProfileSourceReplacedError)) throw error;
    return withdrawnSave({
      request,
      connection,
      written: saveWrittenMessages.maybeSaved,
      error,
    });
  }
  try {
    asks.decide({ askId, viewRevision, choice: applied, attestation });
  } catch (error) {
    return withdrawnSave({
      request,
      connection,
      written: saveWrittenMessages.saved({ revision: applied.revision }),
      error,
    });
  }
  return succeeded({ request, result: {} });
}

/** Answer `ask.decide`. */
export function handleAskDecide({
  request,
  connection,
}: HandlerInput<"ask.decide">): ResponseMessage<"ask.decide"> {
  const { askId, viewRevision, choice, attestation } = request.params;
  try {
    if (choice.kind === "save")
      return decideSave({ request, connection, choice });
    connection.services.asks.decide({
      askId,
      viewRevision,
      choice,
      attestation,
    });
    return succeeded({ request, result: {} });
  } catch (error) {
    return refusal({ request, error });
  }
}
