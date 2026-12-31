import { Type, type Static } from "typebox";
import { profileSourceRevision } from "../modules/core.lib";
import {
  maxFrameBytes,
  maxOperationTextLength,
  maxSoftwareFieldLength,
  maxStartupCwdLength,
  protocolEvents,
  sandboxFailureCodes,
  storeFailureCodes,
  type EventData,
  type EventMessage,
  type SandboxStatus,
  type StoreStatus,
} from "../modules/protocol.lib";
import { minAuditSegmentBytes } from "./auditLog";

/** The longest delay a Node timer keeps; it runs one past this at once. */
export const maxTimerDelayMs = 2 ** 31 - 1;

/** A limit a timer waits for. */
const timerDelaySchema = Type.Integer({
  minimum: 1,
  maximum: maxTimerDelayMs,
});

/** What bounds the daemon's resource use (D25, D29). */
const limitsSchema = Type.Object(
  {
    /** Request-socket connections held at once; more get `too_many_connections`. */
    requestConnections: Type.Integer({ minimum: 1 }),
    /** Authorized approver connections held at once (D29). */
    approverConnections: Type.Integer({ minimum: 1 }),
    /** How long a connection may stay silent before its hello. */
    handshakeTimeoutMs: timerDelaySchema,
    /** Output queued for one connection; a slower reader is destroyed. */
    unsentOutputBytes: Type.Integer({ minimum: 1 }),
    /** The size at which an audit segment is rolled. */
    auditSegmentBytes: Type.Integer({ minimum: minAuditSegmentBytes }),
    /** Audit segments kept; the oldest are dropped past this. */
    auditSegments: Type.Integer({ minimum: 1 }),
    /** The most bytes a state file may hold, read or written. */
    stateFileBytes: Type.Integer({ minimum: 1 }),
    /** The most bytes the profile store's source may hold. */
    storeSourceBytes: Type.Integer({ minimum: 1 }),
    /** ASKs one session may have pending; more get `too_many_pending`. */
    pendingAsksPerSession: Type.Integer({ minimum: 1 }),
    /**
     * ASKs one lineage (a root session and every session registered under
     * it) may have pending; more get `too_many_pending`.
     */
    pendingAsksPerLineage: Type.Integer({ minimum: 1 }),
    /** ASKs pending across all sessions; more get `too_many_pending`. */
    pendingAsksTotal: Type.Integer({ minimum: 1 }),
    /** How long an exec ticket from `call.begin` stays redeemable (D32). */
    execTicketTtlMs: Type.Integer({ minimum: 1 }),
    /**
     * How long a sandbox self-check may run before it is killed and Bash is
     * refused; also the longest a shell call waits for the first one.
     */
    sandboxCheckTimeoutMs: timerDelaySchema,
    /**
     * The least time between self-checks that finished runs ask for, since
     * any command can exit with the code that asks for one; also how long the
     * daemon waits to repeat a check that could not start or finish.
     */
    sandboxRecheckIntervalMs: timerDelaySchema,
  },
  { additionalProperties: false },
);
export type Limits = Static<typeof limitsSchema>;

/**
 * Worst-case decoder memory is `requestConnections * maxFrameBytes`, because
 * a decoder holds the whole body its header declared, so the connection cap
 * stays at 128 rather than 256.
 */
export const defaultLimits = {
  requestConnections: 128,
  approverConnections: 4,
  handshakeTimeoutMs: 5000,
  unsentOutputBytes: maxFrameBytes,
  auditSegmentBytes: 1024 * 1024,
  auditSegments: 32,
  stateFileBytes: 64 * 1024,
  storeSourceBytes: 1024 * 1024,
  pendingAsksPerSession: 16,
  pendingAsksPerLineage: 32,
  pendingAsksTotal: 64,
  execTicketTtlMs: 30_000,
  sandboxCheckTimeoutMs: 15_000,
  sandboxRecheckIntervalMs: 60_000,
} as const satisfies Limits;

/** `daemon.json`'s `limits`: any subset of the limits, to override defaults. */
export const limitOverridesSchema = Type.Partial(limitsSchema, {
  additionalProperties: false,
});

/**
 * The most bytes a store review may take, and the detail of each profile in
 * it: half the frame cap, so an answer is well clear of that cap, and leaves
 * half the default `unsentOutputBytes` for what is already queued. Behind a
 * nearly full snapshot that is not enough, and the connection ends as any
 * slow reader's does.
 */
export const reviewResponseBytes = maxFrameBytes / 2;

/**
 * The most bytes one reviewed prompt file may take, both sides as JSON. Over
 * `reviewResponseBytes`, so that two of the largest prompt files fit with
 * room for JSON's escapes, and still clear of the frame cap.
 */
export const promptReviewBytes = (maxFrameBytes * 3) / 4;

/**
 * The longest failure text a store review or commit answers with, in UTF-16
 * units. A profile file's error can quote the file (a name, a list of names),
 * and an answer past the frame cap would end the connection.
 */
export const maxStoreErrorTextLength = 4096;

/**
 * A store status of every length a snapshot may carry: usable (a revision is
 * a hash, always as long) and failed with each code.
 */
const storeStatuses: readonly StoreStatus[] = [
  { status: "usable", revision: profileSourceRevision({ source: undefined }) },
  ...storeFailureCodes.map((code): StoreStatus => ({
    status: "failed",
    code,
  })),
];

/** Every sandbox status a snapshot may carry. */
const sandboxStatuses: readonly SandboxStatus[] = [
  { status: "checking" },
  { status: "usable" },
  ...sandboxFailureCodes.map((code): SandboxStatus => ({
    status: "failed",
    code,
  })),
];

/**
 * An `approver.snapshot` with no ASK or session and the longest store and
 * sandbox statuses: the most frame bytes that no ASK or session uses.
 */
const emptySnapshotBytes = Math.max(
  ...storeStatuses.flatMap((store) =>
    sandboxStatuses.map((sandbox) =>
      Buffer.byteLength(
        JSON.stringify({
          type: "event",
          event: "approver.snapshot",
          data: { asks: [], sessions: [], store, sandbox },
        } satisfies EventMessage<"approver.snapshot">),
      ),
    ),
  ),
);

/**
 * The bytes one session's view may take in a snapshot, as JSON: its root,
 * up to a `startupCwd`'s length, and every other field up to a software
 * label's (ids, labels, profile, revisions). Registration refuses a session
 * whose `reservedSessionViewBytes` exceed it, so the allowance is a bound,
 * not an estimate.
 */
export const sessionViewAllowanceBytes =
  maxStartupCwdLength +
  Object.keys(
    protocolEvents["approver.snapshot"].data.properties.sessions.items
      .properties,
  ).length *
    maxSoftwareFieldLength;

/**
 * The most JSON bytes a profile name takes, quotes excluded. The store
 * refuses a custom name past `maxSoftwareFieldLength` code points (the
 * protocol derives that bound from the store's) and a built-in name is
 * shorter, so the worst is every code point a control character, which JSON
 * escapes to six bytes (`\u0001`). A lone surrogate is escaped to six bytes
 * too, and any other code point takes at most four in UTF-8.
 */
const worstProfileNameBytes =
  Buffer.byteLength(JSON.stringify("\u0001".repeat(maxSoftwareFieldLength))) -
  Buffer.byteLength(JSON.stringify(""));

/**
 * The bytes a session's view may come to take: as it is, but with the
 * longest profile name in place of its own, because a root session's
 * profile follows the store after registration. Every name the store can
 * hold is within that bound.
 */
export function reservedSessionViewBytes({
  view,
}: {
  readonly view: EventData<"session.added">["session"];
}): number {
  return (
    Buffer.byteLength(JSON.stringify({ ...view, profile: "" })) +
    worstProfileNameBytes
  );
}

/**
 * The bytes an approver frame has for pending ASK views (D29): the frame
 * cap, less the snapshot's envelope and an allowance for every session the
 * request connections can hold. Every view fits `ask.added`, and all of
 * them the snapshot, so no ASK can keep an approver from connecting.
 */
export function pendingAskViewBudget({
  limits,
}: {
  readonly limits: Pick<Limits, "requestConnections">;
}): number {
  return (
    maxFrameBytes -
    emptySnapshotBytes -
    limits.requestConnections * sessionViewAllowanceBytes
  );
}

/**
 * The bytes of pending ASK views `count` ASKs' worth of the budget comes
 * to: the budget in the ratio of `count` to the total count limit.
 */
function askViewShare({
  limits,
  count,
}: {
  readonly limits: Pick<Limits, "requestConnections" | "pendingAsksTotal">;
  readonly count: number;
}): number {
  return Math.floor(
    (pendingAskViewBudget({ limits }) * count) / limits.pendingAsksTotal,
  );
}

/**
 * The bytes one session's pending ASK views may take: its share of the
 * budget, in the ratio of the count limits, so no session starves the others.
 */
export function sessionAskViewBudget({
  limits,
}: {
  readonly limits: Pick<
    Limits,
    "requestConnections" | "pendingAsksPerSession" | "pendingAsksTotal"
  >;
}): number {
  return askViewShare({ limits, count: limits.pendingAsksPerSession });
}

/**
 * The bytes one lineage's pending ASK views may take: its share of the
 * budget in the same ratio, so no tree of sessions starves the others.
 */
export function lineageAskViewBudget({
  limits,
}: {
  readonly limits: Pick<
    Limits,
    "requestConnections" | "pendingAsksPerLineage" | "pendingAsksTotal"
  >;
}): number {
  return askViewShare({ limits, count: limits.pendingAsksPerLineage });
}

/**
 * What each ASK view after the first adds to the snapshot's array. Every
 * view is charged it, the first too: one byte over, on the safe side.
 */
export const askSeparatorBytes = Buffer.byteLength(",");

/**
 * A requested call ASK's view with its operation text and message empty:
 * the bytes it takes besides them. Its ids are as long as an identifier may
 * be and its view revision is the largest, so it is a bound.
 */
const askViewEnvelopeBytes = Buffer.byteLength(
  JSON.stringify({
    askId: "x".repeat(maxSoftwareFieldLength),
    sessionId: "x".repeat(maxSoftwareFieldLength),
    viewRevision: Number.MAX_SAFE_INTEGER,
    subject: {
      kind: "call",
      callId: "x".repeat(maxSoftwareFieldLength),
      operation: { kind: "shell", command: "" },
      owner: "other",
      message: "",
    },
  } satisfies EventData<"ask.added">["ask"]),
);

/**
 * The ASK caps are out of order (per session, then per lineage, then in
 * total, each at most the next), so a narrower one could never be reached.
 */
export class PendingAsksCapsError extends Error {
  constructor({
    pendingAsksPerSession,
    pendingAsksPerLineage,
    pendingAsksTotal,
  }: Pick<
    Limits,
    "pendingAsksPerSession" | "pendingAsksPerLineage" | "pendingAsksTotal"
  >) {
    super(
      `The pending ASK caps must not decrease from pendingAsksPerSession (${pendingAsksPerSession}) to pendingAsksPerLineage (${pendingAsksPerLineage}) to pendingAsksTotal (${pendingAsksTotal})`,
    );
    this.name = "PendingAsksCapsError";
  }
}

/**
 * The bytes the broker charges for the largest ordinary requested ASK view:
 * the longest operation text, once in the operation and once in the
 * rendered message that repeats it, its envelope, and its separator. Each
 * session's share of the ASK view budget must hold one.
 */
const maximalAskViewBytes =
  askViewEnvelopeBytes + 2 * maxOperationTextLength + askSeparatorBytes;

/**
 * A session's share of the ASK view budget is too small for one maximal
 * requested view, so every such ASK would be refused.
 */
export class AskViewBudgetTooSmallError extends Error {
  constructor({ budget }: { readonly budget: number }) {
    super(
      `A session's share of the pending ASK view budget is ${budget} bytes, below the ${maximalAskViewBytes} one requested view may take; lower requestConnections or pendingAsksTotal, or raise pendingAsksPerSession`,
    );
    this.name = "AskViewBudgetTooSmallError";
  }
}

/**
 * The defaults, with each override that is present replacing its default.
 * Throws `PendingAsksCapsError` unless the per-session ASK cap is at most
 * the per-lineage one and that at most the total, and
 * `AskViewBudgetTooSmallError` when a session's share of the ASK view
 * budget cannot hold one maximal requested view (nor, then, can a lineage's
 * share or the whole budget, which are at least the session's).
 */
export function resolveLimits({
  overrides,
}: {
  readonly overrides: Static<typeof limitOverridesSchema> | undefined;
}): Limits {
  const limits: Limits = { ...defaultLimits, ...overrides };
  if (
    limits.pendingAsksPerLineage < limits.pendingAsksPerSession ||
    limits.pendingAsksTotal < limits.pendingAsksPerLineage
  )
    throw new PendingAsksCapsError(limits);
  const budget = sessionAskViewBudget({ limits });
  if (budget < maximalAskViewBytes)
    throw new AskViewBudgetTooSmallError({ budget });
  return limits;
}
