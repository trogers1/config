import {
  type MethodErrorCode,
  type MethodName,
  type ResponseMessage,
} from "../modules/protocol.lib";
import { failed, type HandlerConnection, type HandlerInput } from "./handler";
import { type Session } from "./sessions";

// The session an adapter's request is about: the one its own connection
// registered. A session answers on no other connection, even another of its
// process's, because it ends with the connection that registered it (D18).

/** Why a request is answered `unknown_session`. */
const noSessionMessage = "This connection has not registered a session";

/** The live session `connection` registered, if any. */
export function ownSession({
  connection,
}: {
  readonly connection: HandlerConnection;
}): Session | undefined {
  return connection.services.registry.sessionOwnedBy({ owner: connection });
}

/** The methods that answer `unknown_session` on a connection with none. */
type SessionMethod = {
  [Name in MethodName]: "unknown_session" extends MethodErrorCode<Name>
    ? Name
    : never;
}[MethodName];

/**
 * The live session `connection` registered, or the `unknown_session`
 * response to `request` when it registered none.
 */
export function ownSessionOrFailure<Method extends SessionMethod>({
  request,
  connection,
}: HandlerInput<Method>):
  | { readonly ok: true; readonly session: Session }
  | { readonly ok: false; readonly failure: ResponseMessage<Method> } {
  const session = ownSession({ connection });
  if (session !== undefined) return { ok: true, session };
  return {
    ok: false,
    failure: failed({
      request,
      code: "unknown_session",
      message: noSessionMessage,
    }),
  };
}
