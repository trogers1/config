import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeFrame,
  maxRequestId,
  parseMessage,
  type MethodName,
  type ProtocolErrorCode,
  type ProtocolRole,
} from "../modules/protocol.lib";
import { handshake, rawFrame, type DaemonClient } from "./support/daemonClient";
import { startDevDaemon, type DevDaemon } from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";

// D25: the request loop, through the real daemon process and real sockets.
// Every method is built, so each test sends a request its method refuses
// without a session, ticket or ASK. Test doubles: none.

const manyRequests = 50;

let daemon: DevDaemon;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await daemon.dispose();
});

async function startDaemon(): Promise<void> {
  daemon = await startDevDaemon({
    overrides: {
      approvers: [{ executablePath: fs.realpathSync(process.execPath) }],
    },
  });
}

/** A welcomed client of `role` on the socket that role uses. */
async function clientOf({
  role,
}: {
  readonly role: ProtocolRole;
}): Promise<DaemonClient> {
  const { client, reply } = await handshake({
    socketPath: role === "approver" ? daemon.adminSocket : daemon.requestSocket,
    role,
  });
  clients.push(client);
  expect(reply.type).toBe("welcome");
  // An approver is sent the (empty, in M3) snapshot right after the welcome.
  if (role === "approver")
    expect(await client.nextFrame()).toMatchObject({
      type: "event",
      event: "approver.snapshot",
    });
  return client;
}

/** Read the next frame as the response to `method`'s request `requestId`. */
async function nextResponse({
  client,
  role,
  method,
  requestId,
}: {
  readonly client: DaemonClient;
  readonly role: ProtocolRole;
  readonly method: MethodName;
  readonly requestId: number;
}) {
  return parseMessage({
    direction: "fromDaemon",
    role,
    unverifiedMessage: await client.nextFrame(),
    outstandingRequests: new Map([[requestId, method]]),
  });
}

function body({ value }: { readonly value: unknown }): Buffer {
  return rawFrame({ body: Buffer.from(JSON.stringify(value)) });
}

async function expectRefusal({
  client,
  code,
  requestId,
}: {
  readonly client: DaemonClient;
  readonly code: ProtocolErrorCode;
  readonly requestId?: number;
}) {
  expect(await client.nextFrame()).toMatchObject({
    type: "error",
    error: { code },
    ...(requestId === undefined ? {} : { requestId }),
  });
  await client.closed;
}

describe("daemon request loop", () => {
  it("answers ticket_invalid to a ticket it never issued, and keeps the connection open", async () => {
    await startDaemon();
    const client = await clientOf({ role: "exec" });
    for (const requestId of [0, 1]) {
      client.send({
        message: requestMessage({ method: "exec.redeem", requestId }),
      });
      const response = await nextResponse({
        client,
        role: "exec",
        method: "exec.redeem",
        requestId,
      });
      expect(response).toMatchObject({
        type: "response",
        requestId,
        ok: false,
        error: { code: "ticket_invalid" },
      });
    }
  });

  it("answers ask.decide for an ASK it never had unknown_ask and keeps the connection open", async () => {
    await startDaemon();
    const client = await clientOf({ role: "approver" });
    for (const requestId of [0, 1]) {
      client.send({
        message: requestMessage({ method: "ask.decide", requestId }),
      });
      const response = await nextResponse({
        client,
        role: "approver",
        method: "ask.decide",
        requestId,
      });
      expect(response).toMatchObject({
        requestId,
        ok: false,
        error: { code: "unknown_ask" },
      });
    }
  });

  it("answers session.openUi from a connection without a session unknown_session and keeps the connection open", async () => {
    await startDaemon();
    const client = await clientOf({ role: "adapter" });
    for (const requestId of [0, 1]) {
      client.send({
        message: requestMessage({ method: "session.openUi", requestId }),
      });
      const response = await nextResponse({
        client,
        role: "adapter",
        method: "session.openUi",
        requestId,
      });
      expect(response).toMatchObject({
        requestId,
        ok: false,
        error: { code: "unknown_session" },
      });
    }
  });

  it("refuses a malformed ticket", async () => {
    await startDaemon();
    const client = await clientOf({ role: "exec" });
    client.sendRaw({
      bytes: body({
        value: {
          ...requestMessage({ method: "exec.redeem", requestId: 0 }),
          params: { ticket: "short" },
        },
      }),
    });
    await expectRefusal({ client, code: "invalid_message" });
  });

  it.each([
    { role: "adapter", method: "ask.decide" },
    { role: "adapter", method: "exec.redeem" },
    { role: "exec", method: "call.request" },
    { role: "exec", method: "ask.decide" },
  ] as const)("refuses $method from a $role", async ({ role, method }) => {
    await startDaemon();
    const client = await clientOf({ role });
    client.send({ message: requestMessage({ method, requestId: 0 }) });
    await expectRefusal({ client, code: "role_not_allowed" });
  });

  const sampleRequest = requestMessage({ method: "call.cancel", requestId: 0 });
  it.each([
    {
      label: "an unknown method",
      value: { ...sampleRequest, method: "call.explode" },
      code: "unknown_method",
    },
    {
      label: "a missing params",
      value: { type: "request", requestId: 0, method: "call.cancel" },
      code: "invalid_message",
    },
    {
      label: "a negative requestId",
      value: { ...sampleRequest, requestId: -1 },
      code: "invalid_message",
    },
    {
      label: "a fractional requestId",
      value: { ...sampleRequest, requestId: 1.5 },
      code: "invalid_message",
    },
    {
      label: "a requestId above the safe integer range",
      value: { ...sampleRequest, requestId: maxRequestId + 1 },
      code: "invalid_message",
    },
    {
      label: "an extra envelope field",
      value: { ...sampleRequest, extra: true },
      code: "invalid_message",
    },
  ] as const)("refuses $label", async ({ value, code }) => {
    await startDaemon();
    const client = await clientOf({ role: "adapter" });
    client.sendRaw({ bytes: body({ value }) });
    await expectRefusal({ client, code });
  });

  it("refuses a __proto__ key in params", async () => {
    await startDaemon();
    const client = await clientOf({ role: "adapter" });
    const json = JSON.stringify(sampleRequest).replace(
      '"params":{',
      '"params":{"__proto__":{},',
    );
    client.sendRaw({ bytes: rawFrame({ body: Buffer.from(json) }) });
    await expectRefusal({ client, code: "invalid_message" });
  });

  it("refuses an id that is still outstanding, naming it, and closes", async () => {
    await startDaemon();
    const client = await clientOf({ role: "adapter" });
    const message = requestMessage({ method: "call.cancel", requestId: 3 });
    // One write: the chunk is decoded before any handler settles.
    client.sendRaw({
      bytes: Buffer.concat([
        encodeFrame({ message }),
        encodeFrame({ message }),
      ]),
    });
    await expectRefusal({
      client,
      code: "duplicate_request_id",
      requestId: 3,
    });
  });

  it("accepts an id again once its response was written", async () => {
    await startDaemon();
    const client = await clientOf({ role: "adapter" });
    const method = "call.cancel";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      client.send({ message: requestMessage({ method, requestId: 3 }) });
      const response = await nextResponse({
        client,
        role: "adapter",
        method,
        requestId: 3,
      });
      expect(response).toMatchObject({ type: "response", requestId: 3 });
    }
  });

  it("answers many requests sent in one write, in order", async () => {
    await startDaemon();
    const client = await clientOf({ role: "adapter" });
    const method = "call.cancel";
    const ids = Array.from({ length: manyRequests }, (_, index) => index);
    client.sendRaw({
      bytes: Buffer.concat(
        ids.map((requestId) =>
          encodeFrame({ message: requestMessage({ method, requestId }) }),
        ),
      ),
    });
    for (const requestId of ids) {
      const response = await nextResponse({
        client,
        role: "adapter",
        method,
        requestId,
      });
      expect(response).toMatchObject({ type: "response", requestId });
    }
  });

  it("stays healthy after a half-close and after an abrupt close with a request in flight", async () => {
    await startDaemon();
    const half = await clientOf({ role: "adapter" });
    half.send({
      message: requestMessage({ method: "call.cancel", requestId: 0 }),
    });
    half.socket.end();
    await half.closed;

    const reset = await clientOf({ role: "adapter" });
    reset.send({
      message: requestMessage({ method: "call.cancel", requestId: 0 }),
    });
    // `resetAndDestroy` is TCP-only; destroy is the abrupt close a Unix
    // socket has.
    reset.destroy();
    await reset.closed;

    // A later client may reuse the same id and gets its own answer.
    const client = await clientOf({ role: "adapter" });
    client.send({
      message: requestMessage({ method: "call.cancel", requestId: 0 }),
    });
    expect(
      await nextResponse({
        client,
        role: "adapter",
        method: "call.cancel",
        requestId: 0,
      }),
    ).toMatchObject({ type: "response", requestId: 0 });
  });
});
