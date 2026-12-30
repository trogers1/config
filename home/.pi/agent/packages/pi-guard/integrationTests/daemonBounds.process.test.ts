import { afterEach, describe, expect, it } from "vitest";
import { encodeFrame, parseMessage } from "../modules/protocol.lib";
import { type DaemonConfig } from "../daemon/config";
import {
  connectClient,
  handshake,
  helloFor,
  rawFrame,
  type DaemonClient,
} from "./support/daemonClient";
import { startDevDaemon, type DevDaemon } from "./support/devDaemon";
import { eventually } from "./support/eventually";
import { requestMessage } from "./support/protocolSamples";

// D25: the daemon's resource bounds and the isolation of one client from
// another, through the real daemon process and real sockets. Test doubles:
// none. The limits are lowered through `daemon.json`, as an operator would.

const requestRole = "adapter" as const;
const method = "call.cancel";
const connectionCap = 3;
/** Small enough that a few hundred unread responses pass it. */
const unsentOutputBytes = 16 * 1024;
const floodRequests = 5000;
const concurrentClients = 40;

let daemon: DevDaemon;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await daemon.dispose();
});

async function startDaemon({
  limits,
}: {
  readonly limits?: Partial<DaemonConfig["limits"]>;
} = {}): Promise<void> {
  daemon = await startDevDaemon({ overrides: { limits } });
}

async function welcomed() {
  const { client, reply } = await handshake({
    socketPath: daemon.requestSocket,
    role: requestRole,
  });
  clients.push(client);
  return { client, reply };
}

async function answered({
  client,
  requestId,
}: {
  readonly client: DaemonClient;
  readonly requestId: number;
}) {
  client.send({ message: requestMessage({ method, requestId }) });
  return parseMessage({
    direction: "fromDaemon",
    role: requestRole,
    unverifiedMessage: await client.nextFrame(),
    outstandingRequests: new Map<number, typeof method>([[requestId, method]]),
  });
}

/** The answer to `method` on a connection that registered no session. */
const expectAnswer = ({
  response,
  requestId,
}: {
  readonly response: unknown;
  readonly requestId: number;
}) =>
  expect(response).toMatchObject({
    type: "response",
    requestId,
    error: { code: "unknown_session" },
  });

describe("daemon connection and output bounds", () => {
  it("refuses the connection beyond the cap, keeps the rest, and frees a slot on close", async () => {
    await startDaemon({ limits: { requestConnections: connectionCap } });
    const held: DaemonClient[] = [];
    for (let count = 0; count < connectionCap; count += 1)
      held.push((await welcomed()).client);

    const { reply } = await welcomed();
    expect(reply).toMatchObject({
      type: "error",
      error: { code: "too_many_connections" },
    });
    for (const [index, client] of held.entries())
      expectAnswer({
        response: await answered({ client, requestId: index }),
        requestId: index,
      });

    held[0]?.destroy();
    await eventually({
      description: "a freed request slot",
      probe: async () => {
        const { client, reply: next } = await welcomed();
        if (next.type === "welcome") return client;
        await client.closed;
        return undefined;
      },
    });
  });

  it("does not count refused connections against the cap", async () => {
    await startDaemon({ limits: { requestConnections: connectionCap } });
    for (let count = 0; count < connectionCap; count += 1) await welcomed();
    for (let count = 0; count < connectionCap * 2; count += 1) {
      const { client, reply } = await welcomed();
      expect(reply.type).toBe("error");
      await client.closed;
    }
    clients[0]?.destroy();
    await eventually({
      description: "a freed request slot after refusals",
      probe: async () => {
        const { reply } = await welcomed();
        return reply.type === "welcome" ? true : undefined;
      },
    });
  });

  it("answers many concurrent clients correctly", async () => {
    await startDaemon();
    const all = await Promise.all(
      Array.from({ length: concurrentClients }, welcomed),
    );
    const responses = await Promise.all(
      all.map(({ client }, requestId) => answered({ client, requestId })),
    );
    for (const [requestId, response] of responses.entries())
      expectAnswer({ response, requestId });
  });

  it("destroys a client that never reads while another stays responsive", async () => {
    await startDaemon({ limits: { unsentOutputBytes } });
    const { client: flooder } = await welcomed();
    flooder.socket.pause();
    flooder.sendRaw({
      bytes: Buffer.concat(
        Array.from({ length: floodRequests }, (_, requestId) =>
          encodeFrame({ message: requestMessage({ method, requestId }) }),
        ),
      ),
    });

    const { client: other } = await welcomed();
    expectAnswer({
      response: await answered({ client: other, requestId: 0 }),
      requestId: 0,
    });

    // Reading resumes only now: the daemon has already dropped the flooder,
    // so the client sees the bytes the kernel kept, then the close.
    flooder.socket.resume();
    let received = 0;
    // `nextFrame` rejects once the connection has closed; a daemon that
    // never dropped the flooder leaves this waiting until the test times out.
    for (;;) {
      try {
        await flooder.nextFrame();
        received += 1;
      } catch {
        break;
      }
    }
    expect(received).toBeLessThan(floodRequests);
    expectAnswer({
      response: await answered({ client: other, requestId: 1 }),
      requestId: 1,
    });
  });

  describe("isolation between clients", () => {
    it("gives two clients the same requestId and each its own response", async () => {
      await startDaemon();
      const [a, b] = await Promise.all([welcomed(), welcomed()]);
      const [first, second] = await Promise.all([
        answered({ client: a.client, requestId: 7 }),
        answered({ client: b.client, requestId: 7 }),
      ]);
      expectAnswer({ response: first, requestId: 7 });
      expectAnswer({ response: second, requestId: 7 });
    });

    it("decodes byte-by-byte writes from two clients interleaved", async () => {
      await startDaemon();
      const a = await connectClient({ socketPath: daemon.requestSocket });
      const b = await connectClient({ socketPath: daemon.requestSocket });
      clients.push(a, b);
      const script = (requestId: number) =>
        Buffer.concat([
          encodeFrame({ message: helloFor({ role: requestRole }) }),
          encodeFrame({ message: requestMessage({ method, requestId }) }),
        ]);
      const bytesA = script(1);
      const bytesB = script(2);
      for (let index = 0; index < bytesA.length; index += 1) {
        a.sendRaw({ bytes: bytesA.subarray(index, index + 1) });
        b.sendRaw({ bytes: bytesB.subarray(index, index + 1) });
        await new Promise((resolve) => setImmediate(resolve));
      }
      for (const [client, requestId] of [
        [a, 1],
        [b, 2],
      ] as const) {
        expect(await client.nextFrame()).toMatchObject({ type: "welcome" });
        expect(
          parseMessage({
            direction: "fromDaemon",
            role: requestRole,
            unverifiedMessage: await client.nextFrame(),
            outstandingRequests: new Map<number, typeof method>([
              [requestId, method],
            ]),
          }),
        ).toMatchObject({ requestId });
      }
    });

    it("keeps a client unaffected by another's malformed frame and duplicate id", async () => {
      await startDaemon();
      const [a, b] = await Promise.all([welcomed(), welcomed()]);
      a.client.sendRaw({ bytes: rawFrame({ body: Buffer.from("not json") }) });
      await a.client.closed;
      const duplicator = await welcomed();
      const message = requestMessage({ method, requestId: 5 });
      duplicator.client.sendRaw({
        bytes: Buffer.concat([
          encodeFrame({ message }),
          encodeFrame({ message }),
        ]),
      });
      await duplicator.client.closed;
      expectAnswer({
        response: await answered({ client: b.client, requestId: 5 }),
        requestId: 5,
      });
    });

    it("keeps a client connected when another closes, with the same epoch", async () => {
      await startDaemon();
      const [a, b] = await Promise.all([welcomed(), welcomed()]);
      expect(a.reply).toMatchObject({ type: "welcome", epoch: daemon.epoch });
      expect(b.reply).toMatchObject({ type: "welcome", epoch: daemon.epoch });
      a.client.destroy();
      await a.client.closed;
      expectAnswer({
        response: await answered({ client: b.client, requestId: 0 }),
        requestId: 0,
      });
    });
  });
});
