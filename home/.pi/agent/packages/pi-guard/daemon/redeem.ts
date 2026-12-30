import {
  ancestry,
  PeerIdentityError,
  type ProcessIdentity,
} from "../modules/peerIdentity";
import { type ResponseMessage } from "../modules/protocol.lib";
import { failed, succeeded, type HandlerInput } from "./handler";
import { revisionsInForce, type SessionRegistry } from "./sessions";

// `exec.redeem`: an exec peer trades a single-use ticket from `call.begin`
// for the `ExecSpec` of the shell run it was issued for (D32). The ticket
// store checks the ticket, the session and its revisions; the peer must
// descend from the process that registered the ticket's session. Nothing
// here awaits, so the checks and the ticket's retirement share one tick.

/**
 * Why `peer` may not redeem a ticket of `sessionId`, or `undefined` when one
 * of its ancestors (not the peer itself) registered that live session. An
 * ancestry that cannot be read proves nothing, so it refuses too.
 */
function unauthorizedReason({
  registry,
  peer,
  sessionId,
}: {
  readonly registry: SessionRegistry;
  readonly peer: ProcessIdentity;
  readonly sessionId: string;
}): string | undefined {
  let chain: readonly ProcessIdentity[];
  try {
    chain = ancestry({ expected: peer });
  } catch (error) {
    if (!(error instanceof PeerIdentityError)) throw error;
    return `The redeeming process's ancestry could not be read (${error.code}): ${error.message}`;
  }
  // Nearest first, starting with the peer, which is not its own ancestor.
  const descends = chain
    .slice(1)
    .some(
      (ancestor) =>
        registry.sessionOfProcess({ process: ancestor })?.sessionId ===
        sessionId,
    );
  return descends
    ? undefined
    : `The redeeming process does not descend from the process of session ${sessionId}`;
}

/**
 * Answer `exec.redeem`. Every refusal is recorded as `exec.refused` and a
 * redeem as `exec.redeemed`, each with the kernel's identity of the peer. A
 * record that cannot be written fails the request (`internal_error`); a
 * redeemed ticket stays used, so nothing runs.
 */
export function handleExecRedeem({
  request,
  connection,
}: HandlerInput<"exec.redeem">): ResponseMessage<"exec.redeem"> {
  const { tickets, registry, audit, epoch, store } = connection.services;
  const peer = connection.peer.identity;
  const outcome = tickets.redeem({
    ticket: request.params.ticket,
    epoch,
    revisionsOf: ({ sessionId }) => {
      const session = registry
        .list()
        .find((candidate) => candidate.sessionId === sessionId);
      return session === undefined
        ? undefined
        : revisionsInForce({ session, store });
    },
    authorize: ({ sessionId }) =>
      unauthorizedReason({ registry, peer, sessionId }),
  });
  if (!outcome.ok) {
    audit.append({
      event: {
        kind: "exec.refused",
        code: outcome.code,
        sessionId: outcome.call?.sessionId ?? null,
        callId: outcome.call?.callId ?? null,
        peer,
      },
    });
    return failed({ request, code: outcome.code, message: outcome.message });
  }
  const { sessionId, callId, spec } = outcome.grant;
  audit.append({ event: { kind: "exec.redeemed", sessionId, callId, peer } });
  return succeeded({ request, result: spec });
}
