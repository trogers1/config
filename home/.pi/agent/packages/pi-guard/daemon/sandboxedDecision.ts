import { isWaiting } from "./callAsk";
import { type CallOutcome } from "./decideCall";
import { type HandlerConnection } from "./handler";
import { type Session } from "./sessions";

/** Wait for the running self-check, or until the call is cancelled. */
async function firstCheckOrCancel({
  connection,
  session,
  callId,
}: {
  readonly connection: HandlerConnection;
  readonly session: Session;
  readonly callId: string;
}): Promise<void> {
  let stopListening: (() => void) | undefined;
  const cancelled = new Promise<void>((resolve) => {
    stopListening = session.calls.onCancel({ callId, listener: resolve });
  });
  try {
    await Promise.race([connection.services.sandbox.check(), cancelled]);
  } finally {
    stopListening?.();
  }
}

/**
 * Decide a shell call through the sandbox's gate (B6): denied with the reason,
 * before any ASK, when the self-check failed; held while the first one runs.
 * `decide` runs in this tick when the sandbox is usable, as it does without a
 * gate. A call that stopped waiting meanwhile is not decided: its deny here is
 * never recorded, because the caller sees that it stopped waiting.
 */
export async function sandboxedDecision({
  connection,
  session,
  callId,
  command,
  decide,
}: {
  readonly connection: HandlerConnection;
  readonly session: Session;
  readonly callId: string;
  readonly command: string;
  readonly decide: () => Promise<CallOutcome>;
}): Promise<CallOutcome> {
  const { sandbox } = connection.services;
  if (sandbox.status().status === "checking")
    await firstCheckOrCancel({ connection, session, callId });
  const refusal = sandbox.refusal();
  if (refusal !== undefined)
    return { decision: "deny", message: refusal, command };
  if (!isWaiting({ connection, session, callId }))
    return {
      decision: "deny",
      message: "The call stopped waiting before it was decided",
      command,
    };
  return decide();
}
