import {
  type MethodErrorCode,
  type ResponseMessage,
} from "../modules/protocol.lib";
import {
  AskAlreadyResolvedError,
  type DecideParams,
  StaleViewError,
  UnknownAskError,
} from "./askBroker";
import { failed, succeeded, type HandlerInput } from "./handler";

// `ask.decide`: an approver's decision on a pending ASK. The first valid
// decision wins; the broker checks and applies it in one tick.

type SaveChoice = Extract<DecideParams["choice"], { kind: "save" }>;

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

/** Whether a save adds a Bash rule that runs outside the kernel sandbox. */
function savesUnsandboxedRule({
  choice,
}: {
  readonly choice: SaveChoice;
}): boolean {
  return choice.ruleEdits.some(
    (edit) => edit.kind === "bash" && edit.rule.sandbox === "off",
  );
}

/**
 * The seam where a save is applied: write the rule edits to the profile store,
 * then decide the call again under the new policy (D16). The engine does
 * not export rule saving, and nothing maps wire rule edits to its drafts,
 * so a save is refused and the ASK stays pending: the approver can still
 * deny or allow it once.
 *
 * When saving lands, a save that decides the call again under the new
 * policy must also re-capture the call's `reservedUnder`: otherwise
 * `recordOutcome` (calls.ts) sees the policy changed since the reservation
 * and denies every allow after a save.
 */
function applySave({
  request,
}: HandlerInput<"ask.decide">): ResponseMessage<"ask.decide"> {
  return failed({
    request,
    code: "not_implemented",
    message:
      "Saving rule edits from an ASK is not built yet; the ASK is still pending",
  });
}

/**
 * The failed answer to a broker refusal. Anything else (a failed audit
 * write, a bug) is rethrown and answered `internal_error`; the ASK stays
 * pending either way.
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
          : undefined;
  if (code === undefined || !(error instanceof Error)) throw error;
  return failed({ request, code, message: error.message });
}

/** Answer `ask.decide`. */
export function handleAskDecide({
  request,
  connection,
}: HandlerInput<"ask.decide">): ResponseMessage<"ask.decide"> {
  const { asks } = connection.services;
  const { askId, viewRevision, choice, attestation } = request.params;
  try {
    if (choice.kind !== "save") {
      asks.decide({ askId, viewRevision, choice, attestation });
      return succeeded({ request, result: {} });
    }
    asks.assertDecidable({ askId, viewRevision });
  } catch (error) {
    return refusal({ request, error });
  }
  if (savesUnsandboxedRule({ choice }) && !provesUserPresence({ attestation }))
    return failed({
      request,
      code: "unsandboxed_rule_requires_user_presence",
      message: `A rule with sandbox "off" needs an attestation of user presence, not ${attestation.kind}`,
    });
  return applySave({ request, connection });
}
