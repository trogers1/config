import { randomBytes } from "node:crypto";
import { type ExecSpec } from "../modules/core.lib";
import { type protocolMethods } from "../modules/protocol.lib";
import { type Revisions } from "./callTable";
import { sameRevisions } from "./sessions";

// D32, Q-3: single-use exec tickets. `call.begin` issues one for an allowed
// shell call, bound to this daemon start (its epoch), the session, the call,
// the spec built for it (so its argv and cwd), and the session's revisions at
// that moment. `exec.redeem` trades it once for that spec. Memory only, so
// nothing survives a restart (D21). Every operation is synchronous: a check
// and the state change it guards always run in the same tick.

/** 256 random bits (`execTicketSchema`). */
const ticketBytes = 32;

/**
 * Retired tickets remembered at once, so a reuse is told why the ticket died
 * (`ticket_used`, ...) rather than `ticket_invalid`. Past this the oldest is
 * forgotten, and a reuse of it is `ticket_invalid`: refused either way.
 */
export const maxRetiredTickets = 1024;

/** `exec.redeem`'s own codes, without the codes every method shares. */
type RedeemCode = (typeof protocolMethods)["exec.redeem"]["errorCodes"][number];

/** What a ticket is issued for, and what a redeem hands back. */
export type TicketGrant = {
  readonly sessionId: string;
  readonly callId: string;
  /** Built at `call.begin`; its argv and cwd are the call's. */
  readonly spec: ExecSpec;
  /** The session's policy and posture revisions when the call began. */
  readonly revisions: Revisions;
};

type LiveTicket = TicketGrant & {
  readonly epoch: string;
  readonly expiresAt: number;
};

/** Why a ticket can no longer be redeemed, remembered for a while. */
type RetiredTicket = {
  readonly sessionId: string;
  readonly callId: string;
  readonly code: Extract<
    RedeemCode,
    "ticket_used" | "call_cancelled" | "stale_revision" | "unknown_session"
  >;
  readonly forgetAt: number;
};

/** The session and call a refused ticket named; `undefined` when it named none. */
type TicketCall = Pick<TicketGrant, "sessionId" | "callId">;

type RedeemOutcome =
  | { readonly ok: true; readonly grant: TicketGrant }
  | {
      readonly ok: false;
      readonly code: RedeemCode;
      readonly message: string;
      readonly call: TicketCall | undefined;
    };

/** Why the redeeming peer may not have a session's spec, or `undefined`. */
type Authorize = ({
  sessionId,
}: {
  readonly sessionId: string;
}) => string | undefined;

/** A session's current revisions; `undefined` once it has ended. */
type RevisionsOf = ({
  sessionId,
}: {
  readonly sessionId: string;
}) => Revisions | undefined;

export type TicketStore = {
  /**
   * Issue the one ticket for a call that began (`call.begin`). A second
   * ticket for a call that still has a live one is a bug in the caller.
   */
  readonly issue: (grant: TicketGrant) => string;
  /**
   * Trade a ticket for its grant, once. Checked in order: retired, unknown
   * or expired or from another epoch, session ended, revisions changed, then
   * the peer. Every refusal but the peer's retires the ticket; a peer that
   * may not have it leaves it redeemable, so a process that cannot redeem a
   * ticket cannot spoil it either (Q-3). Success retires it as used before
   * it returns.
   */
  readonly redeem: ({
    ticket,
    epoch,
    revisionsOf,
    authorize,
  }: {
    readonly ticket: string;
    readonly epoch: string;
    readonly revisionsOf: RevisionsOf;
    readonly authorize: Authorize;
  }) => RedeemOutcome;
  /** The call was cancelled: its live ticket, if any, answers `call_cancelled`. */
  readonly cancelCall: ({ sessionId, callId }: TicketCall) => void;
  /** The session ended: each of its live tickets answers `unknown_session`. */
  readonly endSession: ({ sessionId }: { readonly sessionId: string }) => void;
};

/** A call was issued a second ticket while its first is live. */
class TicketAlreadyIssuedError extends Error {
  constructor({ sessionId, callId }: TicketCall) {
    super(`Call ${callId} of session ${sessionId} already has a live ticket`);
    this.name = "TicketAlreadyIssuedError";
  }
}

/** Two tickets drew the same 256 random bits. */
class TicketCollisionError extends Error {
  constructor() {
    super("A new exec ticket collided with one already held");
    this.name = "TicketCollisionError";
  }
}

const retiredMessages = {
  ticket_used: "The ticket was already redeemed",
  call_cancelled: "The ticket's call was cancelled",
  stale_revision:
    "The session's policy or posture revision changed since the call began",
  unknown_session: "The ticket's session has ended",
} as const satisfies Record<RetiredTicket["code"], string>;

const invalidMessage =
  "No live ticket matches: it is unknown, expired, or from another daemon start";

function refused({
  code,
  message,
  call,
}: {
  readonly code: RedeemCode;
  readonly message: string;
  readonly call: TicketCall | undefined;
}): RedeemOutcome {
  return {
    ok: false,
    code,
    message,
    call:
      call === undefined
        ? undefined
        : { sessionId: call.sessionId, callId: call.callId },
  };
}

/**
 * The ticket store of one daemon start. `now` is a monotonic clock in
 * milliseconds; a ticket is redeemable for `ttlMs` after it is issued, and a
 * retired one is remembered for `ttlMs` after it retires. Expired entries are
 * swept on every issue and redeem, so no timer outlives anything.
 */
export function createTicketStore({
  epoch,
  ttlMs,
  now,
}: {
  readonly epoch: string;
  readonly ttlMs: number;
  readonly now: () => number;
}): TicketStore {
  const live = new Map<string, LiveTicket>();
  const retired = new Map<string, RetiredTicket>();

  const sweep = ({ at }: { readonly at: number }) => {
    for (const [ticket, entry] of live)
      if (at >= entry.expiresAt) live.delete(ticket);
    for (const [ticket, entry] of retired)
      if (at >= entry.forgetAt) retired.delete(ticket);
  };

  const retire = ({
    ticket,
    call,
    code,
  }: {
    readonly ticket: string;
    readonly call: TicketCall;
    readonly code: RetiredTicket["code"];
  }) => {
    live.delete(ticket);
    const { sessionId, callId } = call;
    retired.set(ticket, { sessionId, callId, code, forgetAt: now() + ttlMs });
    // Map order is insertion order: the first entry is the oldest.
    const oldest = retired.keys().next();
    if (retired.size > maxRetiredTickets && oldest.done !== true)
      retired.delete(oldest.value);
  };

  const retireWhere = ({
    matches,
    code,
  }: {
    readonly matches: ({ entry }: { readonly entry: LiveTicket }) => boolean;
    readonly code: RetiredTicket["code"];
  }) => {
    for (const [ticket, entry] of live)
      if (matches({ entry })) retire({ ticket, call: entry, code });
  };

  const issue: TicketStore["issue"] = (grant) => {
    const at = now();
    sweep({ at });
    for (const entry of live.values())
      if (entry.sessionId === grant.sessionId && entry.callId === grant.callId)
        throw new TicketAlreadyIssuedError(grant);
    const ticket = randomBytes(ticketBytes).toString("hex");
    if (live.has(ticket) || retired.has(ticket))
      throw new TicketCollisionError();
    const { sessionId, callId, spec, revisions } = grant;
    live.set(ticket, {
      sessionId,
      callId,
      spec,
      revisions,
      epoch,
      expiresAt: at + ttlMs,
    });
    return ticket;
  };

  const redeem: TicketStore["redeem"] = ({
    ticket,
    epoch: expectedEpoch,
    revisionsOf,
    authorize,
  }) => {
    sweep({ at: now() });
    const gone = retired.get(ticket);
    if (gone !== undefined) {
      const { code } = gone;
      return refused({ code, message: retiredMessages[code], call: gone });
    }
    const entry = live.get(ticket);
    if (entry === undefined || entry.epoch !== expectedEpoch)
      return refused({
        code: "ticket_invalid",
        message: invalidMessage,
        call: undefined,
      });
    const current = revisionsOf({ sessionId: entry.sessionId });
    const code =
      current === undefined
        ? "unknown_session"
        : sameRevisions({ held: entry.revisions, current })
          ? undefined
          : "stale_revision";
    if (code !== undefined) {
      retire({ ticket, call: entry, code });
      return refused({ code, message: retiredMessages[code], call: entry });
    }
    const unauthorized = authorize({ sessionId: entry.sessionId });
    if (unauthorized !== undefined)
      return refused({
        code: "peer_not_authorized",
        message: unauthorized,
        call: entry,
      });
    retire({ ticket, call: entry, code: "ticket_used" });
    const { sessionId, callId, spec, revisions } = entry;
    return { ok: true, grant: { sessionId, callId, spec, revisions } };
  };

  return {
    issue,
    redeem,
    cancelCall: ({ sessionId, callId }) =>
      retireWhere({
        matches: ({ entry }) =>
          entry.sessionId === sessionId && entry.callId === callId,
        code: "call_cancelled",
      }),
    endSession: ({ sessionId }) =>
      retireWhere({
        matches: ({ entry }) => entry.sessionId === sessionId,
        code: "unknown_session",
      }),
  };
}
