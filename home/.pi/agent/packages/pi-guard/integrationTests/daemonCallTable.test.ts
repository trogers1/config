import { describe, expect, it } from "vitest";
import {
  CallAlreadyExistsError,
  CallTableFullError,
  UnknownCallError,
  createCallTable,
  maxCallRecords,
} from "../daemon/callTable";
import { initialPostureRevision } from "../daemon/sessions";
import { requestMessage } from "./support/protocolSamples";

// A session's call table, through its own API: no wire method reaches it until
// call.request is built with the session engine. What these tests pin is the
// table's contract that the call handlers will rely on: a reused id is refused,
// the size is bounded without dropping an undecided call, and each step is
// allowed only from the states P5 allows it from.

const { operation } = requestMessage({
  method: "call.request",
  requestId: 0,
}).params;
const revisions = { policy: "policy-1", posture: initialPostureRevision };
/** A call as `call.request` reserves it, under the revisions in force. */
const reserved = { operation, reservedUnder: revisions };

function reservedTable({ callIds }: { readonly callIds: readonly string[] }) {
  const table = createCallTable();
  for (const callId of callIds) table.reserve({ callId, ...reserved });
  return table;
}

describe("a session's call table", () => {
  it("records a reserved call as deciding, with its operation and revisions", () => {
    const table = reservedTable({ callIds: ["c1"] });

    expect(table.record({ callId: "c1" })).toStrictEqual({
      callId: "c1",
      operation,
      state: "deciding",
      reservedUnder: revisions,
    });
  });

  it("refuses a reused id, while deciding and once decided, and keeps the first", () => {
    const table = reservedTable({ callIds: ["c1"] });
    expect(() => table.reserve({ callId: "c1", ...reserved })).toThrow(
      CallAlreadyExistsError,
    );
    table.markDecided({ callId: "c1", decision: "deny", revisions });
    expect(() => table.reserve({ callId: "c1", ...reserved })).toThrow(
      CallAlreadyExistsError,
    );
    expect(table.record({ callId: "c1" })).toMatchObject({
      state: "decided",
      decision: "deny",
    });
  });

  it("refuses an id it does not hold", () => {
    expect(() => createCallTable().record({ callId: "c1" })).toThrow(
      UnknownCallError,
    );
  });

  it("refuses a call past the bound while every record is undecided", () => {
    const callIds = Array.from(
      { length: maxCallRecords },
      (_, index) => `c${index}`,
    );
    const table = reservedTable({ callIds });

    expect(() => table.reserve({ callId: "extra", ...reserved })).toThrow(
      CallTableFullError,
    );
    // Nothing was dropped to make room.
    for (const callId of callIds)
      expect(table.record({ callId }).state).toBe("deciding");
  });

  it("makes room by dropping the oldest decided record, never an undecided one", () => {
    const callIds = Array.from(
      { length: maxCallRecords },
      (_, index) => `c${index}`,
    );
    const table = reservedTable({ callIds });
    table.markPending({ callId: "c0", askId: "a0" });
    table.markDecided({ callId: "c2", decision: "deny", revisions });
    table.markDecided({ callId: "c3", decision: "allow", revisions });

    table.reserve({ callId: "extra", ...reserved });

    expect(() => table.record({ callId: "c2" })).toThrow(UnknownCallError);
    expect(table.record({ callId: "c0" }).state).toBe("pending");
    expect(table.record({ callId: "c1" }).state).toBe("deciding");
    expect(table.record({ callId: "c3" }).state).toBe("decided");
    expect(table.record({ callId: "extra" }).state).toBe("deciding");
  });

  it("cancels a deciding or pending call, and leaves a decided one alone", () => {
    const table = reservedTable({ callIds: ["deciding", "pending", "done"] });
    table.markPending({ callId: "pending", askId: "a1" });
    table.markDecided({ callId: "done", decision: "allow", revisions });

    expect(table.cancel({ callId: "deciding" })).toBe("cancelled");
    expect(table.cancel({ callId: "pending" })).toBe("cancelled");
    expect(table.cancel({ callId: "done" })).toBe("alreadyResolved");
    // Idempotent once cancelled.
    expect(table.cancel({ callId: "pending" })).toBe("alreadyResolved");
    expect(table.record({ callId: "pending" }).state).toBe("cancelled");
    expect(table.record({ callId: "done" }).state).toBe("decided");
  });

  it("does not decide a cancelled call", () => {
    const table = reservedTable({ callIds: ["c1"] });
    table.cancel({ callId: "c1" });

    expect(() =>
      table.markDecided({ callId: "c1", decision: "allow", revisions }),
    ).toThrow("cannot be decided from state 'cancelled'");
  });

  it("begins only an allowed call, and only once", () => {
    const table = reservedTable({ callIds: ["allowed", "denied"] });
    table.markDecided({ callId: "allowed", decision: "allow", revisions });
    table.markDecided({ callId: "denied", decision: "deny", revisions });

    expect(() => table.markBegun({ callId: "denied" })).toThrow("cannot begin");
    table.markBegun({ callId: "allowed" });
    expect(table.record({ callId: "allowed" })).toStrictEqual({
      callId: "allowed",
      operation,
      state: "begun",
      revisions,
    });
    expect(() => table.markBegun({ callId: "allowed" })).toThrow(
      "cannot begin",
    );
  });

  it("finishes only a begun call, and only once", () => {
    const table = reservedTable({ callIds: ["c1"] });
    table.markDecided({ callId: "c1", decision: "allow", revisions });
    expect(() => table.markFinished({ callId: "c1" })).toThrow("cannot finish");
    table.markBegun({ callId: "c1", logTag: "tag" });
    table.markFinished({ callId: "c1" });
    expect(table.record({ callId: "c1" }).state).toBe("finished");
    expect(() => table.markFinished({ callId: "c1" })).toThrow("cannot finish");
  });

  it("returns the begun call it drops, so its denials can be dropped too", () => {
    const table = createCallTable();
    expect(table.reserve({ callId: "begun", ...reserved })).toBeUndefined();
    table.markDecided({ callId: "begun", decision: "allow", revisions });
    table.markBegun({ callId: "begun", logTag: "tag" });
    for (let count = 1; count < maxCallRecords; count++)
      table.reserve({ callId: `c${count}`, ...reserved });

    expect(table.reserve({ callId: "extra", ...reserved })).toMatchObject({
      callId: "begun",
      logTag: "tag",
    });
  });
});
