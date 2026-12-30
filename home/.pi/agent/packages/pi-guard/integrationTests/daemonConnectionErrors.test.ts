import { describe, expect, it } from "vitest";
import { toProtocolError } from "../daemon/connection";
import {
  ProtocolError,
  connectionErrorCodes,
  connectionErrorFrame,
  type ProtocolErrorCode,
} from "../modules/protocol.lib";

// What the daemon sends when something fails while serving a connection. No
// method is built yet, so a handler that fails with a method's own error code
// cannot be driven through a socket: the mapping is tested where it lives.
// Nothing is substituted.

/** A code that belongs to a method's response, not to an error frame. */
const methodErrorCode = "unknown_session" satisfies ProtocolErrorCode;

describe("toProtocolError", () => {
  it.each(connectionErrorCodes)("keeps a %s protocol error", (code) => {
    const error = new ProtocolError({ code, message: "as raised" });
    expect(toProtocolError({ error })).toBe(error);
  });

  it("wraps a method's own error code as internal_error, keeping the cause", () => {
    expect(connectionErrorCodes).not.toContain(methodErrorCode);
    const error = new ProtocolError({
      code: methodErrorCode,
      message: "a handler's error",
    });
    const mapped = toProtocolError({ error });
    expect(mapped.code).toBe("internal_error");
    expect(mapped.cause).toBe(error);
    expect(connectionErrorFrame({ error: mapped })).toMatchObject({
      type: "error",
      error: { code: "internal_error" },
    });
  });

  it("wraps a non-protocol failure as internal_error, keeping the cause", () => {
    const error = new Error("a bug");
    const mapped = toProtocolError({ error });
    expect(mapped.code).toBe("internal_error");
    expect(mapped.cause).toBe(error);
  });
});
