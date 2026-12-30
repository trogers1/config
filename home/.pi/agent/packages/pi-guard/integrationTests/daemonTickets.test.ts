import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { defaultLimits } from "../daemon/limits";
import {
  createTicketStore,
  maxRetiredTickets,
  type TicketGrant,
} from "../daemon/tickets";
import { execTicketSchema, newEpoch } from "../modules/protocol.lib";
import { epoch, execSpec, sessionView } from "./support/protocolSamples";

// The exec ticket store (D32, Q-3) through its public API, with a clock the
// test advances. The daemon's `exec.redeem` handler and its real peers are
// tested in daemonRedeem.process.test.ts; this file pins each property of
// the store on its own, because no wire method issues tickets yet.

const ttlMs = defaultLimits.execTicketTtlMs;
const otherSessionId = `${sessionView.sessionId}-other`;

const grant = {
  sessionId: sessionView.sessionId,
  callId: "call-1",
  spec: execSpec,
  revisions: sessionView.revisions,
} satisfies TicketGrant;

/** A store on a clock that moves only when the test says so. */
function storeWithClock() {
  let time = 0;
  const store = createTicketStore({ epoch, ttlMs, now: () => time });
  return {
    store,
    advance: ({ ms }: { readonly ms: number }) => {
      time += ms;
    },
  };
}

/** Redeem as a live session whose revisions are the grant's, from a peer it authorizes. */
function redeemAsOwner({
  store,
  ticket,
}: {
  readonly store: ReturnType<typeof createTicketStore>;
  readonly ticket: string;
}) {
  return store.redeem({
    ticket,
    epoch,
    revisionsOf: () => grant.revisions,
    authorize: () => undefined,
  });
}

const anyMessage: unknown = expect.any(String);

/** A refusal naming `call`, or the grant's call when `call` is not given. */
const refusal = (expected: {
  readonly code: string;
  readonly call?: { readonly sessionId: string; readonly callId: string };
}) => ({
  ok: false,
  code: expected.code,
  message: anyMessage,
  call:
    "call" in expected
      ? expected.call
      : { sessionId: grant.sessionId, callId: grant.callId },
});

describe("issuing", () => {
  it("issues 256 random bits as hex, different each time", () => {
    const { store } = storeWithClock();
    const first = store.issue(grant);
    const second = store.issue({ ...grant, callId: "call-2" });
    expect(Value.Check(execTicketSchema, first)).toBe(true);
    expect(Value.Check(execTicketSchema, second)).toBe(true);
    expect(first).not.toBe(second);
  });

  it("refuses a second ticket for a call whose ticket is live", () => {
    const { store } = storeWithClock();
    store.issue(grant);
    expect(() => store.issue(grant)).toThrow(/already has a live ticket/);
  });
});

describe("redeeming once", () => {
  it("hands back the grant the ticket was issued for", () => {
    const { store } = storeWithClock();
    const ticket = store.issue(grant);
    expect(redeemAsOwner({ store, ticket })).toEqual({ ok: true, grant });
  });

  it("answers ticket_used to a second redeem", () => {
    const { store } = storeWithClock();
    const ticket = store.issue(grant);
    redeemAsOwner({ store, ticket });
    expect(redeemAsOwner({ store, ticket })).toEqual(
      refusal({ code: "ticket_used" }),
    );
  });

  it("answers ticket_invalid, naming no call, to a ticket it never issued", () => {
    const { store } = storeWithClock();
    const ticket = store.issue(grant);
    const unknown = ticket.replace(/^./, (digit) =>
      digit === "0" ? "1" : "0",
    );
    expect(redeemAsOwner({ store, ticket: unknown })).toEqual(
      refusal({ code: "ticket_invalid", call: undefined }),
    );
  });

  it("answers ticket_invalid under another epoch, and keeps the ticket", () => {
    const { store } = storeWithClock();
    const ticket = store.issue(grant);
    expect(
      store.redeem({
        ticket,
        epoch: newEpoch(),
        revisionsOf: () => grant.revisions,
        authorize: () => undefined,
      }),
    ).toEqual(refusal({ code: "ticket_invalid", call: undefined }));
    expect(redeemAsOwner({ store, ticket })).toEqual({ ok: true, grant });
  });
});

describe("lifetime", () => {
  it("redeems a ticket until its lifetime ends", () => {
    const { store, advance } = storeWithClock();
    const ticket = store.issue(grant);
    advance({ ms: ttlMs - 1 });
    expect(redeemAsOwner({ store, ticket })).toEqual({ ok: true, grant });
  });

  it("answers ticket_invalid once its lifetime has ended", () => {
    const { store, advance } = storeWithClock();
    const ticket = store.issue(grant);
    advance({ ms: ttlMs });
    expect(redeemAsOwner({ store, ticket })).toEqual(
      refusal({ code: "ticket_invalid", call: undefined }),
    );
  });

  it("lets its call be issued a ticket again once the first expired", () => {
    const { store, advance } = storeWithClock();
    store.issue(grant);
    advance({ ms: ttlMs });
    expect(Value.Check(execTicketSchema, store.issue(grant))).toBe(true);
  });

  it("remembers a used ticket for a lifetime, then forgets it", () => {
    const { store, advance } = storeWithClock();
    const ticket = store.issue(grant);
    redeemAsOwner({ store, ticket });
    advance({ ms: ttlMs - 1 });
    expect(redeemAsOwner({ store, ticket })).toEqual(
      refusal({ code: "ticket_used" }),
    );
    advance({ ms: 1 });
    expect(redeemAsOwner({ store, ticket })).toEqual(
      refusal({ code: "ticket_invalid", call: undefined }),
    );
  });

  it("forgets the oldest retired ticket past its bound", () => {
    const { store } = storeWithClock();
    const tickets = Array.from({ length: maxRetiredTickets + 1 }, (_, index) =>
      store.issue({ ...grant, callId: `call-${index}` }),
    );
    for (const ticket of tickets) redeemAsOwner({ store, ticket });
    const [oldest, next] = tickets;
    if (oldest === undefined || next === undefined)
      throw new Error("No tickets were issued");
    expect(redeemAsOwner({ store, ticket: oldest })).toEqual(
      refusal({ code: "ticket_invalid", call: undefined }),
    );
    expect(redeemAsOwner({ store, ticket: next })).toEqual(
      refusal({
        code: "ticket_used",
        call: { sessionId: grant.sessionId, callId: "call-1" },
      }),
    );
  });
});

describe("the redeeming peer", () => {
  it("refuses a peer its session does not authorize, and keeps the ticket", () => {
    const { store } = storeWithClock();
    const ticket = store.issue(grant);
    const asOtherSessionsPeer = () =>
      store.redeem({
        ticket,
        epoch,
        revisionsOf: () => grant.revisions,
        authorize: ({ sessionId }) =>
          sessionId === otherSessionId
            ? undefined
            : `Not a descendant of ${sessionId}`,
      });
    expect(asOtherSessionsPeer()).toEqual({
      ...refusal({ code: "peer_not_authorized" }),
      message: `Not a descendant of ${grant.sessionId}`,
    });
    expect(asOtherSessionsPeer()).toEqual(
      refusal({ code: "peer_not_authorized" }),
    );
    expect(redeemAsOwner({ store, ticket })).toEqual({ ok: true, grant });
  });
});

describe("invalidation", () => {
  it.each([
    { changed: "policy", revisions: { ...grant.revisions, policy: "later" } },
    { changed: "posture", revisions: { ...grant.revisions, posture: "later" } },
  ])(
    "answers stale_revision, for good, once the $changed revision changed",
    ({ revisions }) => {
      const { store } = storeWithClock();
      const ticket = store.issue(grant);
      const redeemUnder = ({
        current,
      }: {
        readonly current: TicketGrant["revisions"];
      }) =>
        store.redeem({
          ticket,
          epoch,
          revisionsOf: () => current,
          authorize: () => undefined,
        });
      expect(redeemUnder({ current: revisions })).toEqual(
        refusal({ code: "stale_revision" }),
      );
      expect(redeemUnder({ current: grant.revisions })).toEqual(
        refusal({ code: "stale_revision" }),
      );
    },
  );

  it("answers call_cancelled for a cancelled call, and only that call", () => {
    const { store } = storeWithClock();
    const ticket = store.issue(grant);
    const sibling = { ...grant, callId: "call-2" };
    const siblingTicket = store.issue(sibling);
    store.cancelCall({ sessionId: grant.sessionId, callId: grant.callId });
    expect(redeemAsOwner({ store, ticket })).toEqual(
      refusal({ code: "call_cancelled" }),
    );
    expect(redeemAsOwner({ store, ticket: siblingTicket })).toEqual({
      ok: true,
      grant: sibling,
    });
  });

  it("answers ticket_used, not call_cancelled, for a call cancelled after its redeem", () => {
    const { store } = storeWithClock();
    const ticket = store.issue(grant);
    redeemAsOwner({ store, ticket });
    store.cancelCall({ sessionId: grant.sessionId, callId: grant.callId });
    expect(redeemAsOwner({ store, ticket })).toEqual(
      refusal({ code: "ticket_used" }),
    );
  });

  it("answers unknown_session for every ticket of an ended session, and only those", () => {
    const { store } = storeWithClock();
    const tickets = [grant, { ...grant, callId: "call-2" }].map((each) =>
      store.issue(each),
    );
    const other = { ...grant, sessionId: otherSessionId };
    const otherTicket = store.issue(other);
    store.endSession({ sessionId: grant.sessionId });
    for (const [index, ticket] of tickets.entries())
      expect(redeemAsOwner({ store, ticket })).toEqual(
        refusal({
          code: "unknown_session",
          call: { sessionId: grant.sessionId, callId: `call-${index + 1}` },
        }),
      );
    expect(redeemAsOwner({ store, ticket: otherTicket })).toEqual({
      ok: true,
      grant: other,
    });
  });

  it("answers unknown_session, for good, when the session is gone at redeem", () => {
    const { store } = storeWithClock();
    const ticket = store.issue(grant);
    expect(
      store.redeem({
        ticket,
        epoch,
        revisionsOf: () => undefined,
        authorize: () => undefined,
      }),
    ).toEqual(refusal({ code: "unknown_session" }));
    expect(redeemAsOwner({ store, ticket })).toEqual(
      refusal({ code: "unknown_session" }),
    );
  });
});
