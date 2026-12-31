import {
  type MethodErrorCode,
  type ResponseMessage,
  type SandboxDenials,
} from "../modules/protocol.lib";
import { UnknownCallError } from "./callTable";
import { failed, succeeded, type HandlerInput } from "./handler";
import { ownSessionOrFailure } from "./ownSession";
import { type Session } from "./sessions";

// `call.finish` (B6, D32): the adapter's guard-exec has exited. The answer
// says what the kernel sandbox denied the run; it explains a failure, and
// changes nothing about what may run.

/** What sandbox-exec exits with when it cannot apply a profile. */
export const profileNotAppliedExitCode = 71;

/** The run to finish: its log tag; or why there is none. */
function finishable({
  session,
  callId,
}: {
  readonly session: Session;
  readonly callId: string;
}):
  | { readonly logTag: string }
  | {
      readonly code: MethodErrorCode<"call.finish">;
      readonly message: string;
    } {
  let record: ReturnType<Session["calls"]["record"]>;
  try {
    record = session.calls.record({ callId });
  } catch (error) {
    if (!(error instanceof UnknownCallError)) throw error;
    return { code: "unknown_call", message: error.message };
  }
  if (record.operation.kind !== "shell")
    return {
      code: "call_not_shell",
      message: `Call ${callId} is not a shell call`,
    };
  if (record.state === "finished")
    return {
      code: "call_already_finished",
      message: `Call ${callId} has already finished`,
    };
  if (record.state !== "begun")
    return {
      code: "call_not_begun",
      message: `Call ${callId} has not begun`,
    };
  if (record.logTag === undefined)
    throw new Error(`Shell call ${callId} began without a log tag`);
  return { logTag: record.logTag };
}

/** How many denials the audit log says there were; `null` when not known. */
function denialCount({
  sandboxDenials,
}: {
  readonly sandboxDenials: SandboxDenials;
}): number | null {
  switch (sandboxDenials.status) {
    case "none":
      return 0;
    case "reported":
      return sandboxDenials.denials.length + sandboxDenials.more;
    case "unavailable":
      return null;
  }
}

/**
 * Answer `call.finish`: mark the call finished before the first await, so it
 * finishes once; then wait for its denials, record it, and answer.
 */
export async function handleCallFinish({
  request,
  connection,
}: HandlerInput<"call.finish">): Promise<ResponseMessage<"call.finish">> {
  const owned = ownSessionOrFailure({ request, connection });
  if (!owned.ok) return owned.failure;
  const { session } = owned;
  const { sessionId } = session;
  const { callId, exitCode } = request.params;
  const run = finishable({ session, callId });
  if ("code" in run) return failed({ request, ...run });
  const { denials, tickets, audit, sandbox } = connection.services;
  session.calls.markFinished({ callId });
  tickets.cancelCall({ sessionId, callId });
  const sandboxDenials = await denials.finish({
    logTag: run.logTag,
    succeeded: exitCode === 0,
  });
  // The session may have ended meanwhile: its last record is written.
  const still = ownSessionOrFailure({ request, connection });
  if (!still.ok) return still.failure;
  audit.append({
    event: {
      kind: "call.finished",
      sessionId,
      callId,
      exitCode,
      denials: denialCount({ sandboxDenials }),
    },
  });
  if (exitCode === profileNotAppliedExitCode) sandbox.recheck();
  return succeeded({ request, result: { sandboxDenials } });
}
