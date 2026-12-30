import { randomUUID } from "node:crypto";
import { type DurableDecision } from "../modules/policyHelpers";
import { type EventData, type MethodParams } from "../modules/protocol.lib";
import { type ApproverHub } from "./approverHub";
import { type AuditLog } from "./auditLog";
import { type AuditEvent } from "./auditRecords";
import { type Revisions } from "./callTable";
import {
  askSeparatorBytes,
  lineageAskViewBudget,
  pendingAskViewBudget,
  sessionAskViewBudget,
  type Limits,
} from "./limits";
import { appendOrLog, logLifecycle } from "./log";
import { lineageRootOf, type SessionRegistry } from "./sessions";

// The pending ASKs (D28, D29): what approvers are asked, and who is waiting
// for each answer. Every operation is synchronous, so a check and the change
// it guards happen in one tick: the first valid decision wins, and the
// owner's callback runs before anything else can touch the ASK. An allow is
// never applied unaudited; a withdrawal (a deny) is never held up by the
// audit log.

export type AskView = EventData<"ask.added">["ask"];
export type DecideParams = MethodParams<"ask.decide">;
export type SaveChoice = Extract<DecideParams["choice"], { kind: "save" }>;
/**
 * A choice as the broker applies it. A `save` reaches it only once its rules
 * are committed (saveRules.ts), as what the commit made.
 */
type AppliedChoice =
  | Exclude<DecideParams["choice"], SaveChoice>
  | (Pick<SaveChoice, "kind"> & {
      /** The policy revision the commit wrote. */
      readonly revision: NonNullable<Revisions["policy"]>;
      /** Deny when any saved rule denies, otherwise allow. */
      readonly savedDecision: DurableDecision;
    });

/** How an ASK ended, as its owner is told. */
export type AskOutcome =
  | {
      readonly kind: "decided";
      readonly choice: AppliedChoice;
      readonly attestation: DecideParams["attestation"];
    }
  /** Its call was cancelled or its session ended: a deny (D19). */
  | { readonly kind: "withdrawn" };

/**
 * How many resolved ASK ids are remembered, so a late decision is told
 * `already_resolved` rather than `unknown_ask`.
 */
const resolvedAskMemory = 1024;

/** The lifecycle code logged when an ASK's owner fails on its outcome. */
const askOwnerFailedCode = "ask_owner_failed";

/**
 * The pending-ASK limits, narrowest first: the count caps, then the byte
 * shares of an approver snapshot they derive.
 */
type PendingAskLimit =
  | "pendingAsksPerSession"
  | "pendingAsksPerLineage"
  | "pendingAsksTotal"
  | "sessionAskViewBytes"
  | "lineageAskViewBytes"
  | "pendingAskViewBytes";

/**
 * A pending-ASK limit is reached: a session's, its lineage's or the
 * daemon's count, the session's or lineage's share of an approver
 * snapshot's bytes, or the bytes the snapshot has room for
 * (`too_many_pending`). `limit` names which.
 */
export class TooManyPendingError extends Error {
  readonly limit: PendingAskLimit;
  constructor({
    limit,
    reason,
  }: {
    readonly limit: PendingAskLimit;
    readonly reason: string;
  }) {
    super(reason);
    this.name = "TooManyPendingError";
    this.limit = limit;
  }
}

/** No pending or recently resolved ASK has this id. */
export class UnknownAskError extends Error {
  constructor({ askId }: { readonly askId: string }) {
    super(`No pending ASK ${askId}`);
    this.name = "UnknownAskError";
  }
}

/** The ASK was already resolved, by another decision or a withdrawal. */
export class AskAlreadyResolvedError extends Error {
  constructor({ askId }: { readonly askId: string }) {
    super(`ASK ${askId} is already resolved`);
    this.name = "AskAlreadyResolvedError";
  }
}

/** The decision was made against another revision of the ASK's view. */
export class StaleViewError extends Error {
  constructor({
    askId,
    viewRevision,
    current,
  }: {
    readonly askId: string;
    readonly viewRevision: number;
    readonly current: number;
  }) {
    super(`ASK ${askId} is at view revision ${current}, not ${viewRevision}`);
    this.name = "StaleViewError";
  }
}

/** An ASK opened for a session that is not live: a bug in the caller. */
class AskSessionNotLiveError extends Error {
  constructor({ sessionId }: { readonly sessionId: string }) {
    super(`Session ${sessionId} is not live, so it cannot open an ASK`);
    this.name = "AskSessionNotLiveError";
  }
}

export type AskBroker = {
  /**
   * Queue an ASK for a live session and tell approvers (`ask.added`).
   * `onResolved` runs once, synchronously, when it ends. Throws
   * `TooManyPendingError` at any limit. The ASK counts towards the lineage
   * its session is in when it opens, for as long as it is pending.
   */
  readonly open: ({
    sessionId,
    subject,
    onResolved,
  }: {
    readonly sessionId: string;
    readonly subject: AskView["subject"];
    readonly onResolved: ({
      outcome,
    }: {
      readonly outcome: AskOutcome;
    }) => void;
  }) => AskView;
  /**
   * The pending ASK, or throw what `decide` would refuse this ASK and view
   * revision with, changing nothing: for a save, which commits its rules
   * before it is applied.
   */
  readonly decidable: ({
    askId,
    viewRevision,
  }: Pick<DecideParams, "askId" | "viewRevision">) => AskView;
  /**
   * Apply an approver's decision. Throws `UnknownAskError`,
   * `AskAlreadyResolvedError` or `StaleViewError` and changes nothing; a
   * failed audit record throws and leaves the ASK pending.
   */
  readonly decide: ({
    askId,
    viewRevision,
    choice,
    attestation,
  }: Omit<DecideParams, "choice"> & { readonly choice: AppliedChoice }) => void;
  /** Withdraw one pending ASK, as a deny; throws like `decide`. */
  readonly withdraw: ({ askId }: { readonly askId: string }) => void;
  /** Withdraw every pending ASK of a session that ended (D19). */
  readonly withdrawSession: ({
    sessionId,
  }: {
    readonly sessionId: string;
  }) => void;
  /** Every pending ASK, oldest first, in a new array: a new approver's snapshot. */
  readonly pending: () => AskView[];
};

type PendingAsk = {
  readonly view: AskView;
  /** Its session's lineage root, fixed when it opened. */
  readonly lineageRootId: string;
  /** What the view adds to an approver's snapshot. */
  readonly bytes: number;
  readonly onResolved: Parameters<AskBroker["open"]>[0]["onResolved"];
};

/** What approvers are told an ASK's outcome was: never `ask`. */
function decisionOf({
  outcome,
}: {
  readonly outcome: AskOutcome;
}): EventData<"ask.resolved">["decision"] {
  if (outcome.kind === "withdrawn") return "deny";
  switch (outcome.choice.kind) {
    case "allowOnce":
      return "allow";
    case "deny":
      return "deny";
    case "save":
      return outcome.choice.savedDecision;
  }
}

/** The `ask.resolved` audit record of an outcome. */
function auditEventOf({
  view,
  outcome,
}: {
  readonly view: AskView;
  readonly outcome: AskOutcome;
}): AuditEvent {
  const decided = outcome.kind === "decided" ? outcome : undefined;
  const choice = decided?.choice;
  const common = {
    kind: "ask.resolved",
    askId: view.askId,
    sessionId: view.sessionId,
    callId: view.subject.kind === "call" ? view.subject.callId : null,
    attestation: decided?.attestation.kind ?? null,
  } as const;
  return choice?.kind === "save"
    ? { ...common, resolution: choice.kind, savedRevision: choice.revision }
    : { ...common, resolution: choice?.kind ?? "withdrawn" };
}

/** An empty broker for one daemon start; nothing pending survives it (D21). */
export function createAskBroker({
  approvers,
  audit,
  registry,
  limits,
}: {
  readonly approvers: Pick<ApproverHub, "broadcast">;
  readonly audit: Pick<AuditLog, "append">;
  readonly registry: Pick<SessionRegistry, "sessionById">;
  readonly limits: Pick<
    Limits,
    | "pendingAsksPerSession"
    | "pendingAsksPerLineage"
    | "pendingAsksTotal"
    | "requestConnections"
  >;
}): AskBroker {
  // Insertion order is age order, for the snapshot and for forgetting.
  const pending = new Map<string, PendingAsk>();
  const resolved = new Set<string>();
  const viewBudget = pendingAskViewBudget({ limits });
  const sessionViewBudget = sessionAskViewBudget({ limits });
  const lineageViewBudget = lineageAskViewBudget({ limits });

  const find = ({ askId }: { readonly askId: string }): PendingAsk => {
    const ask = pending.get(askId);
    if (ask !== undefined) return ask;
    if (resolved.has(askId)) throw new AskAlreadyResolvedError({ askId });
    throw new UnknownAskError({ askId });
  };
  /** End the ASK: forget it, tell approvers, then its owner. */
  const resolve = ({
    ask,
    outcome,
  }: {
    readonly ask: PendingAsk;
    readonly outcome: AskOutcome;
  }) => {
    const { askId } = ask.view;
    pending.delete(askId);
    resolved.add(askId);
    const [oldest] = resolved;
    if (resolved.size > resolvedAskMemory && oldest !== undefined)
      resolved.delete(oldest);
    approvers.broadcast({
      message: {
        type: "event",
        event: "ask.resolved",
        data: { askId, decision: decisionOf({ outcome }) },
      },
    });
    // The ASK is already resolved; an owner that fails must not keep the
    // rest from resolving (a session's withdrawal runs in a close handler).
    try {
      ask.onResolved({ outcome });
    } catch (error) {
      logLifecycle({ code: askOwnerFailedCode, detail: String(error) });
    }
  };
  const withdrawAsk = ({ ask }: { readonly ask: PendingAsk }) => {
    const outcome = { kind: "withdrawn" } as const;
    // A deny: it applies even when it cannot be recorded.
    appendOrLog({ audit, event: auditEventOf({ view: ask.view, outcome }) });
    resolve({ ask, outcome });
  };
  const findDecidable = ({
    askId,
    viewRevision,
  }: Pick<DecideParams, "askId" | "viewRevision">): PendingAsk => {
    const ask = find({ askId });
    if (ask.view.viewRevision !== viewRevision)
      throw new StaleViewError({
        askId,
        viewRevision,
        current: ask.view.viewRevision,
      });
    return ask;
  };
  const pendingOf = ({ sessionId }: { readonly sessionId: string }) =>
    [...pending.values()].filter((ask) => ask.view.sessionId === sessionId);
  /** The bytes `asks` add to a snapshot. */
  const bytesOf = ({ asks }: { readonly asks: Iterable<PendingAsk> }) =>
    [...asks].reduce((sum, ask) => sum + ask.bytes, 0);

  return {
    open: ({ sessionId, subject, onResolved }) => {
      const session = registry.sessionById({ sessionId });
      if (session === undefined)
        throw new AskSessionNotLiveError({ sessionId });
      const lineageRootId = lineageRootOf({ session });
      // Derived from what is pending, so every resolve releases them.
      const ofSession = pendingOf({ sessionId });
      const ofLineage = [...pending.values()].filter(
        (ask) => ask.lineageRootId === lineageRootId,
      );
      if (ofSession.length >= limits.pendingAsksPerSession)
        throw new TooManyPendingError({
          limit: "pendingAsksPerSession",
          reason: `Session ${sessionId} already has ${limits.pendingAsksPerSession} pending ASKs`,
        });
      if (ofLineage.length >= limits.pendingAsksPerLineage)
        throw new TooManyPendingError({
          limit: "pendingAsksPerLineage",
          reason: `Session ${sessionId}'s lineage (root ${lineageRootId}) already has ${limits.pendingAsksPerLineage} pending ASKs`,
        });
      if (pending.size >= limits.pendingAsksTotal)
        throw new TooManyPendingError({
          limit: "pendingAsksTotal",
          reason: `The daemon already has ${limits.pendingAsksTotal} pending ASKs`,
        });
      const view: AskView = {
        askId: randomUUID(),
        sessionId,
        viewRevision: 0,
        subject,
      };
      const bytes = Buffer.byteLength(JSON.stringify(view)) + askSeparatorBytes;
      const sessionBytes = bytesOf({ asks: ofSession });
      const lineageBytes = bytesOf({ asks: ofLineage });
      const pendingBytes = bytesOf({ asks: pending.values() });
      if (sessionBytes + bytes > sessionViewBudget)
        throw new TooManyPendingError({
          limit: "sessionAskViewBytes",
          reason: `Session ${sessionId}'s pending ASK views would take ${sessionBytes + bytes} bytes; its share of an approver frame is ${sessionViewBudget}`,
        });
      if (lineageBytes + bytes > lineageViewBudget)
        throw new TooManyPendingError({
          limit: "lineageAskViewBytes",
          reason: `Session ${sessionId}'s lineage (root ${lineageRootId}) would have ${lineageBytes + bytes} bytes of pending ASK views; its share of an approver frame is ${lineageViewBudget}`,
        });
      if (pendingBytes + bytes > viewBudget)
        throw new TooManyPendingError({
          limit: "pendingAskViewBytes",
          reason: `Pending ASK views would take ${pendingBytes + bytes} bytes; an approver frame has room for ${viewBudget}`,
        });
      pending.set(view.askId, { view, lineageRootId, bytes, onResolved });
      approvers.broadcast({
        message: { type: "event", event: "ask.added", data: { ask: view } },
      });
      return view;
    },
    decidable: ({ askId, viewRevision }) =>
      findDecidable({ askId, viewRevision }).view,
    decide: ({ askId, viewRevision, choice, attestation }) => {
      const ask = findDecidable({ askId, viewRevision });
      const outcome = { kind: "decided", choice, attestation } as const;
      // Before the change: a decision that cannot be recorded is not applied.
      audit.append({ event: auditEventOf({ view: ask.view, outcome }) });
      resolve({ ask, outcome });
    },
    withdraw: ({ askId }) => {
      withdrawAsk({ ask: find({ askId }) });
    },
    withdrawSession: ({ sessionId }) => {
      for (const ask of pendingOf({ sessionId })) withdrawAsk({ ask });
    },
    pending: () => [...pending.values()].map((ask) => ask.view),
  };
}
