import { isDeepStrictEqual } from "node:util";
import {
  execSpecFor,
  guardLogTag,
  newGuardRunId,
  type ExecSpec,
} from "../modules/core.lib";
import {
  type MethodErrorCode,
  type ResponseMessage,
} from "../modules/protocol.lib";
import { UnknownCallError } from "./callTable";
import {
  failed,
  succeeded,
  type DaemonServices,
  type HandlerInput,
} from "./handler";
import { ownSessionOrFailure } from "./ownSession";
import { revisionsInForce, sameRevisions, type Session } from "./sessions";

// `call.begin` (P5, D32): the adapter starts an allowed call. The operation
// must be the one decided, a rewrite included, under the revisions it was
// decided with. A shell call is issued its single-use exec ticket for a spec
// built here from the decision's sandbox approval. Nothing awaits, so every
// check, marking the call begun and issuing its ticket share one tick.

type CallRecord = ReturnType<Session["calls"]["record"]>;
type DecidedRecord = Extract<CallRecord, { readonly state: "decided" }>;
type Refusal = {
  readonly code: MethodErrorCode<"call.begin">;
  readonly message: string;
};

/** The shell an allowed command runs in, as the contract's spec states. */
const shellPath = "/bin/zsh";

/** Why a call in `record`'s state cannot begin; `undefined` once decided allow. */
function stateRefusal({
  record,
}: {
  readonly record: CallRecord;
}): Refusal | undefined {
  const { callId } = record;
  switch (record.state) {
    case "cancelled":
      return {
        code: "call_cancelled",
        message: `Call ${callId} was cancelled`,
      };
    case "begun":
    case "finished":
      return {
        code: "call_already_begun",
        message: `Call ${callId} has already begun`,
      };
    case "deciding":
    case "pending":
      return {
        code: "call_not_allowed",
        message: `Call ${callId} is not decided yet`,
      };
    case "decided":
      return record.decision === "allow"
        ? undefined
        : { code: "call_not_allowed", message: `Call ${callId} was denied` };
  }
}

/**
 * The spec an allowed shell command runs under, or why it cannot run. The
 * daemon runs a shell command only inside the sandbox the decision approved
 * (fail closed): an allow without one, or one a sandbox "off" rule made,
 * has no spec guard-exec could apply.
 */
function shellSpec({
  session,
  record,
  command,
}: {
  readonly session: Session;
  readonly record: DecidedRecord;
  readonly command: string;
}): ExecSpec | Refusal {
  const approval = record.sandboxApproval;
  if (approval?.sandbox !== "on")
    return {
      code: "call_not_allowed",
      message: `Call ${record.callId} was allowed without a sandbox, and the daemon runs shell commands only inside one`,
    };
  if (approval.command !== command)
    throw new Error(
      `Call ${record.callId}'s sandbox approval is for another command`,
    );
  const { home, sessionRoot } = session.runtimeInputs;
  return execSpecFor({
    policy: approval.spec,
    argv: [shellPath, "-c", command],
    cwd: approval.cwd,
    sessionRoot,
    home,
    logTag: guardLogTag({ runId: newGuardRunId() }),
    scratchDirectory: session.engine.scratchDirectory(),
    // The daemon is not given the session's environment (fail closed).
    inheritedJavaToolOptions: undefined,
  });
}

/**
 * The call's decided record when it may begin as `request` states it, or
 * why it may not.
 */
function beginnable({
  request,
  session,
  services: { store, sandbox },
}: {
  readonly request: HandlerInput<"call.begin">["request"];
  readonly session: Session;
  readonly services: Pick<DaemonServices, "store" | "sandbox">;
}): DecidedRecord | Refusal {
  const { callId, operation } = request.params;
  let record: CallRecord;
  try {
    record = session.calls.record({ callId });
  } catch (error) {
    if (!(error instanceof UnknownCallError)) throw error;
    return { code: "unknown_call", message: error.message };
  }
  const refused = stateRefusal({ record });
  if (refused !== undefined) return refused;
  if (record.state !== "decided")
    throw new Error(`Call ${callId} may begin only once decided`);
  if (
    !isDeepStrictEqual(operation, record.rewrittenOperation ?? record.operation)
  )
    return {
      code: "operation_mismatch",
      message: `Call ${callId} was decided for another operation`,
    };
  if (
    !sameRevisions({
      held: record.revisions,
      current: revisionsInForce({ session, store }),
    })
  )
    return {
      code: "stale_revision",
      message: `Session ${session.sessionId}'s policy or posture changed since call ${callId} was decided`,
    };
  // The call stays decided, so it can begin once a self-check passes.
  const unavailable =
    operation.kind === "shell" ? sandbox.refusal() : undefined;
  if (unavailable !== undefined)
    return { code: "sandbox_unavailable", message: unavailable };
  return record;
}

/**
 * Answer `call.begin`: mark the call begun, then issue a shell call its
 * ticket, then audit `call.begun`. A record that cannot be written retires
 * the ticket and fails the request, so nothing runs unaudited.
 */
export function handleCallBegin({
  request,
  connection,
}: HandlerInput<"call.begin">): ResponseMessage<"call.begin"> {
  const owned = ownSessionOrFailure({ request, connection });
  if (!owned.ok) return owned.failure;
  const { session } = owned;
  const record = beginnable({
    request,
    session,
    services: connection.services,
  });
  if ("code" in record) return failed({ request, ...record });
  const { callId, operation } = request.params;
  const spec =
    operation.kind === "shell"
      ? shellSpec({ session, record, command: operation.command })
      : undefined;
  if (spec !== undefined && "code" in spec) return failed({ request, ...spec });
  const { sessionId } = session;
  // Checked current above, in this tick.
  const { revisions } = record;
  const { tickets, audit, denials } = connection.services;
  session.calls.markBegun({ callId, logTag: spec?.logTag });
  // Before the ticket exists, so no denial of the run comes too early.
  if (spec !== undefined) denials.record({ logTag: spec.logTag, sessionId });
  const execTicket =
    spec === undefined
      ? undefined
      : tickets.issue({ sessionId, callId, spec, revisions });
  try {
    audit.append({
      event: {
        kind: "call.begun",
        sessionId,
        callId,
        ticketIssued: execTicket !== undefined,
      },
    });
  } catch (error) {
    tickets.cancelCall({ sessionId, callId });
    throw error;
  }
  return succeeded({
    request,
    result: execTicket === undefined ? {} : { execTicket },
  });
}
