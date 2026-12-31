import { type Operation } from "../modules/core.lib";
import { type SandboxApproval } from "../modules/engine.lib";
import { type EventData, type MethodResult } from "../modules/protocol.lib";

// One session's tool calls, keyed by the adapter's callId (P5). The table
// lives on its session, so it ends with it. Every operation is synchronous:
// `call.request` reserves its id before its first await, so two requests with
// one id cannot both pass, and each later step reads and changes a record in
// one tick.

/**
 * The most records one session keeps. A new call past it drops the oldest
 * record that is not waiting for a decision, so a long session keeps
 * working; a call past it while every record is waiting is refused.
 */
export const maxCallRecords = 1024;

/** A session's policy and posture revisions. */
export type Revisions = EventData<"session.changed">["revisions"];
export type FinalDecision = EventData<"call.resolved">["decision"];
type CallIdentity = {
  readonly callId: string;
  /** The operation as `call.request` stated it. */
  readonly operation: Operation;
};

/**
 * The revisions in force when `call.request` reserved the call, read in the
 * tick it reserved it: a decision reached after a policy or posture change is
 * not recorded as the engine made it. A save from the call's own ASK moves
 * the policy to the revision it wrote (`markSaved`).
 */
type ReservedUnder = { readonly reservedUnder: Revisions };

type CallRecord = CallIdentity &
  (
    | /** Reserved by `call.request`, before the engine decides. */
      ({ readonly state: "deciding" } & ReservedUnder)
      /** Waiting for an approver's answer to its ASK. */
    | ({ readonly state: "pending"; readonly askId: string } & ReservedUnder)
    /** Decided, under the revisions the decision was made with. */
    | {
        readonly state: "decided";
        readonly decision: FinalDecision;
        readonly revisions: Revisions;
        /** How an allowed shell command may run; absent otherwise. */
        readonly sandboxApproval?: SandboxApproval;
        /** The operation to run instead, when the decision rewrote it. */
        readonly rewrittenOperation?: Operation;
      }
    /** An allowed call that `call.begin` started; begin is single-use. */
    | {
        readonly state: "begun";
        readonly revisions: Revisions;
        /** What the kernel logs a shell call's denials with. */
        readonly logTag?: string;
      }
    /** A begun shell call whose run ended (`call.finish`); single-use. */
    | { readonly state: "finished" }
    /** Denied by `call.cancel` before it was decided (D19). */
    | { readonly state: "cancelled" }
  );
type CallState = CallRecord["state"];
type CancelOutcome = MethodResult<"call.cancel">["outcome"];

/** The callId was already used in this session; calls are never replayed. */
export class CallAlreadyExistsError extends Error {
  constructor({ callId }: { readonly callId: string }) {
    super(`Call ${callId} already exists in this session`);
    this.name = "CallAlreadyExistsError";
  }
}

/** Every record is waiting for a decision, so none can make room. */
export class CallTableFullError extends Error {
  constructor() {
    super(`This session already has ${maxCallRecords} undecided calls`);
    this.name = "CallTableFullError";
  }
}

/** No call with this callId is in the session's table. */
export class UnknownCallError extends Error {
  constructor({ callId }: { readonly callId: string }) {
    super(`No call ${callId} in this session`);
    this.name = "UnknownCallError";
  }
}

/** A step the call's state does not allow: a bug in the caller. */
export class CallStateError extends Error {
  constructor({
    callId,
    state,
    step,
  }: {
    readonly callId: string;
    readonly state: CallState;
    readonly step: string;
  }) {
    super(`Call ${callId} cannot ${step} from state '${state}'`);
    this.name = "CallStateError";
  }
}

export type CallTable = {
  /**
   * Record a new call as `deciding`. Throws `CallAlreadyExistsError` for an
   * id this table holds and `CallTableFullError` when no record can go.
   * Returns the record dropped to make room, if one was.
   */
  readonly reserve: (
    call: CallIdentity & ReservedUnder,
  ) => CallRecord | undefined;
  /** The call's record; throws `UnknownCallError`. */
  readonly record: ({ callId }: { readonly callId: string }) => CallRecord;
  /** A deciding call is waiting for its ASK. */
  readonly markPending: ({
    callId,
    askId,
  }: {
    readonly callId: string;
    readonly askId: string;
  }) => void;
  /**
   * The ASK a call is pending on was answered by saving rules: the call is
   * decided again under `policy`, the revision the save wrote (D16). Its
   * posture is still the one it was reserved under.
   */
  readonly markSaved: ({
    callId,
    askId,
    policy,
  }: {
    readonly callId: string;
    readonly askId: string;
    readonly policy: NonNullable<Revisions["policy"]>;
  }) => void;
  /** A deciding or pending call has its final decision. */
  readonly markDecided: ({
    callId,
    decision,
    revisions,
    sandboxApproval,
  }: {
    readonly callId: string;
    readonly decision: FinalDecision;
    readonly revisions: Revisions;
    readonly sandboxApproval?: SandboxApproval;
    readonly rewrittenOperation?: Operation;
  }) => void;
  /** An allowed, decided call has begun; a shell call has a log tag. */
  readonly markBegun: ({
    callId,
    logTag,
  }: {
    readonly callId: string;
    readonly logTag?: string;
  }) => void;
  /** A begun call's run has ended. */
  readonly markFinished: ({ callId }: { readonly callId: string }) => void;
  /**
   * Deny a call that is still deciding or pending (D19). A call that already
   * has an outcome is left as it is: `alreadyResolved`.
   */
  readonly cancel: ({ callId }: { readonly callId: string }) => CancelOutcome;
  /**
   * Call `listener` when `cancel` cancels the call, for a wait the cancel
   * must end; returns how to stop listening.
   */
  readonly onCancel: ({
    callId,
    listener,
  }: {
    readonly callId: string;
    readonly listener: () => void;
  }) => () => void;
  /** The ids of every call still deciding or pending, oldest first. */
  readonly undecided: () => string[];
};

/** A call still waiting for its decision: deciding or pending. */
type UndecidedRecord = Extract<
  CallRecord,
  { readonly state: "deciding" | "pending" }
>;

/** `record`, narrowed, when it waits for its decision. */
function waitingRecord({
  record,
}: {
  readonly record: CallRecord;
}): UndecidedRecord | undefined {
  return record.state === "deciding" || record.state === "pending"
    ? record
    : undefined;
}

/** Whether a call is waiting for its decision, so must not be dropped. */
export function isUndecided({
  record,
}: {
  readonly record: CallRecord;
}): boolean {
  return waitingRecord({ record }) !== undefined;
}

/**
 * `current`, narrowed, before `step`, which only a call waiting for its
 * decision may take; any other state is a bug in the caller
 * (`CallStateError`).
 */
export function undecidedRecord({
  current,
  step,
}: {
  readonly current: CallRecord;
  readonly step: string;
}): UndecidedRecord {
  const waiting = waitingRecord({ record: current });
  if (waiting === undefined)
    throw new CallStateError({
      callId: current.callId,
      state: current.state,
      step,
    });
  return waiting;
}

/**
 * `current`, narrowed, before `step`, which only a call waiting for the
 * answer to the ASK `askId` may take; anything else is a bug in the caller
 * (`CallStateError`).
 */
export function pendingRecord({
  current,
  askId,
  step,
}: {
  readonly current: CallRecord;
  readonly askId: string;
  readonly step: string;
}): Extract<CallRecord, { readonly state: "pending" }> {
  if (current.state !== "pending" || current.askId !== askId)
    throw new CallStateError({
      callId: current.callId,
      state: current.state,
      step: `${step} by ASK ${askId}`,
    });
  return current;
}

/** An empty table for a new session. */
export function createCallTable(): CallTable {
  // Insertion order is age order, which is what eviction needs.
  const records = new Map<string, CallRecord>();
  const cancelListeners = new Map<string, () => void>();
  const record = ({ callId }: { readonly callId: string }): CallRecord => {
    const found = records.get(callId);
    if (found === undefined) throw new UnknownCallError({ callId });
    return found;
  };
  const makeRoom = (): CallRecord | undefined => {
    if (records.size < maxCallRecords) return undefined;
    for (const [callId, candidate] of records) {
      if (isUndecided({ record: candidate })) continue;
      records.delete(callId);
      return candidate;
    }
    throw new CallTableFullError();
  };
  return {
    reserve: ({ callId, operation, reservedUnder }) => {
      // Checked before making room: a duplicate must not drop a record.
      if (records.has(callId)) throw new CallAlreadyExistsError({ callId });
      const dropped = makeRoom();
      records.set(callId, {
        callId,
        operation,
        state: "deciding",
        reservedUnder,
      });
      return dropped;
    },
    record,
    markPending: ({ callId, askId }) => {
      const current = record({ callId });
      if (current.state !== "deciding")
        throw new CallStateError({
          callId,
          state: current.state,
          step: "wait for an ASK",
        });
      records.set(callId, { ...current, state: "pending", askId });
    },
    markSaved: ({ callId, askId, policy }) => {
      const current = pendingRecord({
        current: record({ callId }),
        askId,
        step: "be decided again after a save",
      });
      records.set(callId, {
        ...current,
        reservedUnder: { ...current.reservedUnder, policy },
      });
    },
    markDecided: ({
      callId,
      decision,
      revisions,
      sandboxApproval,
      rewrittenOperation,
    }) => {
      const { operation } = undecidedRecord({
        current: record({ callId }),
        step: "be decided",
      });
      records.set(callId, {
        callId,
        operation,
        state: "decided",
        decision,
        revisions,
        ...(sandboxApproval === undefined ? {} : { sandboxApproval }),
        ...(rewrittenOperation === undefined ? {} : { rewrittenOperation }),
      });
    },
    markBegun: ({ callId, logTag }) => {
      const current = record({ callId });
      if (current.state !== "decided" || current.decision !== "allow")
        throw new CallStateError({
          callId,
          state: current.state,
          step: "begin unless it was allowed",
        });
      const { operation, revisions } = current;
      records.set(callId, {
        callId,
        operation,
        state: "begun",
        revisions,
        ...(logTag === undefined ? {} : { logTag }),
      });
    },
    markFinished: ({ callId }) => {
      const { operation, state } = record({ callId });
      if (state !== "begun")
        throw new CallStateError({ callId, state, step: "finish" });
      records.set(callId, { callId, operation, state: "finished" });
    },
    cancel: ({ callId }) => {
      const current = record({ callId });
      if (!isUndecided({ record: current })) return "alreadyResolved";
      const { operation } = current;
      records.set(callId, { callId, operation, state: "cancelled" });
      cancelListeners.get(callId)?.();
      return "cancelled";
    },
    onCancel: ({ callId, listener }) => {
      cancelListeners.set(callId, listener);
      return () => {
        cancelListeners.delete(callId);
      };
    },
    undecided: () =>
      [...records.values()]
        .filter((candidate) => isUndecided({ record: candidate }))
        .map((candidate) => candidate.callId),
  };
}
