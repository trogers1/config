import {
  applyProfileRuleEdits,
  ProfileConfigConflictError,
  ProfileConfigLoadError,
  UnsandboxedRuleRequiresUserPresenceError,
} from "../modules/core.lib";
import { savedDecisionOf } from "../modules/policyHelpers";
import { type MethodErrorCode } from "../modules/protocol.lib";
import { type AskView, type SaveChoice } from "./askBroker";
import { pendingRecord } from "./callTable";
import { GuardStoreSourceTooLargeError } from "./guardStoreErrors";
import { type DaemonServices } from "./handler";
import {
  changedRevision,
  currentRevisions,
  revisionsInForce,
  sessionProfile,
} from "./sessions";

// Saving the rules an approver reviewed for a call's ASK (D16): one durable
// commit to the profile the call is decided under. Synchronous, so nothing
// can change between the checks, the commit and the ASK's resolution. The
// commit comes first: if the ASK then cannot be resolved, the rules stay
// saved and the ASK is withdrawn (decideAsk.ts), never the reverse.

/** Why a save wrote nothing, as the code `ask.decide` answers. */
export class SaveRefusedError extends Error {
  readonly code: Extract<
    MethodErrorCode<"ask.decide">,
    | "stale_revision"
    | "save_refused"
    | "unsandboxed_rule_requires_user_presence"
  >;

  constructor({
    code,
    message,
    cause,
  }: {
    readonly code: SaveRefusedError["code"];
    readonly message: string;
    readonly cause?: unknown;
  }) {
    super(message, { cause });
    this.name = "SaveRefusedError";
    this.code = code;
  }
}

/** Why no rule can be saved to a built-in profile. */
export function builtInProfileRefusal({
  profile,
}: {
  readonly profile: string;
}): string {
  return `The session's profile '${profile}' is built in, so no rule can be saved to it`;
}

/** The refusal an expected commit failure is; anything else is rethrown. */
function refusalOf({ error }: { readonly error: unknown }): SaveRefusedError {
  if (error instanceof ProfileConfigConflictError)
    return new SaveRefusedError({
      code: "stale_revision",
      message: error.message,
      cause: error,
    });
  if (error instanceof UnsandboxedRuleRequiresUserPresenceError)
    return new SaveRefusedError({
      code: "unsandboxed_rule_requires_user_presence",
      message: error.message,
      cause: error,
    });
  if (
    error instanceof ProfileConfigLoadError ||
    error instanceof GuardStoreSourceTooLargeError
  )
    return new SaveRefusedError({
      code: "save_refused",
      message: error.message,
      cause: error,
    });
  throw error;
}

/**
 * Commit `choice`'s rules to the profile of `view`'s session, and return the
 * choice as the broker applies it. Throws `SaveRefusedError`, writing
 * nothing, for a save that does not apply, and `ProfileSourceReplacedError`
 * when the rules may have been written but could not be recorded.
 */
export function saveRules({
  view,
  choice,
  userPresenceProven,
  services: { registry, store },
}: {
  readonly view: AskView;
  readonly choice: SaveChoice;
  readonly userPresenceProven: boolean;
  readonly services: Pick<DaemonServices, "registry" | "store">;
}) {
  const { subject, sessionId } = view;
  if (subject.kind !== "call")
    throw new SaveRefusedError({
      code: "save_refused",
      message: `Rules can be saved only from a call's ASK, not from a ${subject.kind} one`,
    });
  const session = registry.sessionById({ sessionId });
  if (session === undefined)
    throw new Error(
      `ASK ${view.askId} is pending for session ${sessionId}, which is not live`,
    );
  const { reservedUnder } = pendingRecord({
    current: session.calls.record({ callId: subject.callId }),
    askId: view.askId,
    step: "have rules saved for it",
  });
  // The rules were reviewed against the policy the call was asked under: the
  // store must still hold it, and the engine, whose profile they go to, too.
  const changed =
    changedRevision({
      held: reservedUnder,
      current: revisionsInForce({ session, store }),
    }) ??
    changedRevision({
      held: reservedUnder,
      current: currentRevisions({ session }),
    });
  if (changed !== undefined || reservedUnder.policy === null)
    throw new SaveRefusedError({
      code: "stale_revision",
      message: `The session's ${changed ?? "policy"} changed since the call was requested; no rule was saved`,
    });
  const expectedRevision = reservedUnder.policy;
  const profile = sessionProfile({ session });
  if (!session.engine.engine.isUserOwnedProfile({ profile }))
    throw new SaveRefusedError({
      code: "save_refused",
      message: builtInProfileRefusal({ profile }),
    });
  try {
    const { revision } = store.commit({
      apply: ({ configPath, writer }) =>
        applyProfileRuleEdits({
          writer,
          configPath,
          runtimeInputs: session.runtimeInputs,
          expectedRevision,
          profile,
          edits: choice.ruleEdits,
          userPresenceProven,
        }),
    });
    return {
      kind: choice.kind,
      revision,
      savedDecision: savedDecisionOf({
        rules: choice.ruleEdits.map(({ rule }) => rule),
      }),
    };
  } catch (error) {
    throw refusalOf({ error });
  }
}
