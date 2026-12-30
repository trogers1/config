import { type ResponseMessage } from "../modules/protocol.lib";
import { TooManyPendingError } from "./askBroker";
import { failed, succeeded, type HandlerInput } from "./handler";
import { ownSessionOrFailure } from "./ownSession";

// `session.openUi`: an adapter asks the approvers to show a view for its
// session. The request is queued as an ASK and answered at once; nothing in
// between awaits, so the session check and the queueing share one tick. The
// ASK ends with the session like any other (D19).
//
// What resolving it changes is not built: the views that would change the
// session (profile selection, authoring, posture) are the trusted UI's (M6).
// So a resolution, allow or deny, changes nothing; a change one makes will be
// reported as any other is, as `session.changed` (sessionReports.ts).

/** Answer `session.openUi`. */
export function handleSessionOpenUi({
  request,
  connection,
}: HandlerInput<"session.openUi">): ResponseMessage<"session.openUi"> {
  const owned = ownSessionOrFailure({ request, connection });
  if (!owned.ok) return owned.failure;
  try {
    connection.services.asks.open({
      sessionId: owned.session.sessionId,
      subject: { kind: "openUi", view: request.params.view },
      onResolved: () => undefined,
    });
  } catch (error) {
    if (!(error instanceof TooManyPendingError)) throw error;
    return failed({
      request,
      code: "too_many_pending",
      message: error.message,
    });
  }
  return succeeded({ request, result: {} });
}
