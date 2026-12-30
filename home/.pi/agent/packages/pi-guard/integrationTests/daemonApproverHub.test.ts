import { describe, expect, it } from "vitest";
import { createApproverHub } from "../daemon/approverHub";
import { type EventMessage } from "../modules/protocol.lib";
import { eventMessage } from "./support/protocolSamples";
import { recordingApprover } from "./support/recordingApprover";

// One approver whose event cannot be sent must not stop an ASK from
// opening or resolving, or keep the event from the approvers after it.
// Test doubles: the approver sinks, which stand in for approver
// connections; one throws as a send past the frame cap does.

describe("the approver hub", () => {
  it("ends only the approver whose send fails, and still sends to the rest", () => {
    const hub = createApproverHub();
    const before: EventMessage[] = [];
    const after: EventMessage[] = [];
    const failures: unknown[] = [];
    const sendFailure = new Error("Frame too large");
    hub.connect(recordingApprover({ events: before }));
    hub.connect({
      send: () => {
        throw sendFailure;
      },
      fail: ({ error }) => {
        failures.push(error);
      },
    });
    hub.connect(recordingApprover({ events: after }));
    const message = eventMessage({ event: "session.ended" });

    expect(() => hub.broadcast({ message })).not.toThrow();
    expect(before).toStrictEqual([message]);
    expect(after).toStrictEqual([message]);
    expect(failures).toStrictEqual([sendFailure]);
  });
});
