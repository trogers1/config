import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog, type AuditLog } from "../daemon/auditLog";
import { handleCallRequest } from "../daemon/calls";
import { type HandlerConnection } from "../daemon/handler";
import { registerSession } from "../daemon/registerSession";
import { type Operation } from "../modules/core.lib";
import { type EventMessage } from "../modules/protocol.lib";
import { eventually } from "./support/eventually";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { requestMessage } from "./support/protocolSamples";

// A pending call's `call.resolved` that cannot be sent, through the real
// call.request handler, session engine, ASK broker and audit log in this
// process. Test double: the connection's `sendEvent` throws. Over the wire
// the only send failure is a frame past the cap, which the request bound
// keeps a call.resolved from reaching, so it is substituted here.

/** A tool no rule names: the engine decides it as an ASK. */
const askedOperation = {
  kind: "customTool",
  toolName: "unruled_tool",
  input: { value: 1 },
} as const satisfies Operation;
const { attestation } = requestMessage({
  method: "ask.decide",
  requestId: 0,
}).params;

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

describe("a pending call whose call.resolved cannot be sent", () => {
  it("keeps the approver's allow as recorded, and sends no deny after it", async () => {
    const real = await inProcessAdapterConnection({ directories });
    audits.push(real.audit);
    const attempted: EventMessage[] = [];
    const connection: HandlerConnection = {
      ...real.connection,
      sendEvent: ({ message }) => {
        attempted.push(message);
        throw new Error("The event could not be sent");
      },
    };
    const sample = requestMessage({ method: "session.register", requestId: 0 });
    const registered = registerSession({
      request: {
        ...sample,
        params: { ...sample.params, startupCwd: real.stateRoot },
      },
      connection,
    });
    if (!registered.ok) throw new Error(JSON.stringify(registered));
    const call = requestMessage({ method: "call.request", requestId: 1 });
    const answer = await handleCallRequest({
      request: {
        ...call,
        params: { callId: "c1", operation: askedOperation, owner: "guard" },
      },
      connection,
    });
    if (!answer.ok || answer.result.state !== "pending")
      throw new Error(`Not pending: ${JSON.stringify(answer)}`);

    connection.services.asks.decide({
      askId: answer.result.askId,
      viewRevision: 0,
      choice: { kind: "allowOnce" },
      attestation,
    });

    await eventually({
      description: "the call.resolved attempt",
      probe: () => Promise.resolve(attempted.length > 0 || undefined),
    });
    // Anything sent after the failed send would be by the next macrotask.
    await new Promise((resolve) => setImmediate(resolve));
    expect(attempted).toMatchObject([
      { event: "call.resolved", data: { callId: "c1", decision: "allow" } },
    ]);
    const { records } = readAuditLog({
      directory: real.layout.auditDirectory,
    });
    expect(
      records.filter((record) => record.kind === "call.decided"),
    ).toMatchObject([{ callId: "c1", decision: "allow" }]);
  });
});

// Test double: the broker's `open` throws, standing in for any failure
// while a call is being decided; no request over the wire produces one.
describe("a call whose deciding fails", () => {
  it("is denied, and the deny is recorded", async () => {
    const real = await inProcessAdapterConnection({ directories });
    audits.push(real.audit);
    const failure = new Error("The ASK could not be opened");
    const connection: HandlerConnection = {
      ...real.connection,
      services: {
        ...real.connection.services,
        asks: {
          ...real.connection.services.asks,
          open: () => {
            throw failure;
          },
        },
      },
    };
    const sample = requestMessage({ method: "session.register", requestId: 0 });
    const registered = registerSession({
      request: {
        ...sample,
        params: { ...sample.params, startupCwd: real.stateRoot },
      },
      connection,
    });
    if (!registered.ok) throw new Error(JSON.stringify(registered));
    const call = requestMessage({ method: "call.request", requestId: 1 });

    await expect(
      handleCallRequest({
        request: {
          ...call,
          params: { callId: "c1", operation: askedOperation, owner: "guard" },
        },
        connection,
      }),
    ).rejects.toBe(failure);

    const { records } = readAuditLog({
      directory: real.layout.auditDirectory,
    });
    expect(
      records.filter((record) => record.kind === "call.decided"),
    ).toMatchObject([
      { callId: "c1", decision: "deny", operationKind: askedOperation.kind },
    ]);
  });
});
