import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  FrameDecoder,
  encodeFrame,
  frameHeaderBytes,
  maxFrameBytes,
  protocolVersion,
  type ProtocolErrorCode,
} from "../modules/protocol.lib";
import {
  connectClient,
  handshake,
  helloFor,
  rawFrame,
  type DaemonClient,
} from "./support/daemonClient";
import { startDevDaemon, type DevDaemon } from "./support/devDaemon";
import { eventually } from "./support/eventually";
import packageJson from "../package.json";

// D24, D25: the hello exchange and the kernel's view of the peer, through the
// real daemon process and real Unix sockets. Test doubles: none. The test
// process is the peer, so it always runs as the daemon's uid. Two cases are
// not exercised: a peer of another uid, and a connecting process that execs
// another program between connect and hello (a different process writing the
// hello is covered, by the /bin/sh case below).

const shortHandshakeTimeoutMs = 300;
/** Few slots, so a connection that leaked its slot is seen as a refusal. */
const scarceRequestConnections = 2;
const connectAndExitClients = 20;
/** Connects, and exits the moment it is connected, without a hello. */
const connectAndExitScript = `require("node:net").connect(process.argv[1]).on("connect", () => process.exit(0));`;

const daemons: DevDaemon[] = [];
const clients: DaemonClient[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  for (const client of clients.splice(0)) client.destroy();
  for (const daemon of daemons.splice(0)) await daemon.dispose();
});

async function started({
  approveThisProcess = false,
  handshakeTimeoutMs,
  requestConnections,
}: {
  readonly approveThisProcess?: boolean;
  readonly handshakeTimeoutMs?: number;
  readonly requestConnections?: number;
} = {}): Promise<DevDaemon> {
  const daemon = await startDevDaemon({
    overrides: {
      approvers: approveThisProcess
        ? [{ executablePath: fs.realpathSync(process.execPath) }]
        : [],
      limits: {
        ...(handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs }),
        ...(requestConnections === undefined ? {} : { requestConnections }),
      },
    },
  });
  daemons.push(daemon);
  return daemon;
}

async function connected({
  socketPath,
}: {
  readonly socketPath: string;
}): Promise<DaemonClient> {
  const client = await connectClient({ socketPath });
  clients.push(client);
  return client;
}

/** Expect an error frame with `code`, then the connection to close. */
async function expectRefusal({
  client,
  code,
}: {
  readonly client: DaemonClient;
  readonly code: ProtocolErrorCode;
}) {
  expect(await client.nextFrame()).toMatchObject({
    type: "error",
    error: { code },
  });
  await client.closed;
}

describe("daemon handshake", () => {
  it.each(["adapter", "exec"] as const)(
    "welcomes a %s on the request socket",
    async (role) => {
      const daemon = await started();
      const { client, reply } = await handshake({
        socketPath: daemon.requestSocket,
        role,
      });
      clients.push(client);
      expect(reply).toEqual({
        type: "welcome",
        protocol: protocolVersion,
        epoch: daemon.epoch,
        daemon: { version: packageJson.version, mode: "dev" },
      });
    },
  );

  it("welcomes an approver on the admin socket when its executable is configured", async () => {
    const daemon = await started({ approveThisProcess: true });
    const { client, reply } = await handshake({
      socketPath: daemon.adminSocket,
      role: "approver",
    });
    clients.push(client);
    expect(reply).toMatchObject({ type: "welcome", epoch: daemon.epoch });
  });

  it("refuses an admin peer that is not a configured approver before any frame", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.adminSocket });
    await expectRefusal({ client, code: "peer_not_authorized" });
  });

  it("refuses a role the socket does not admit", async () => {
    const daemon = await started({ approveThisProcess: true });
    const client = await connected({ socketPath: daemon.adminSocket });
    client.send({ message: helloFor({ role: "adapter" }) });
    await expectRefusal({ client, code: "role_not_allowed" });

    const requestClient = await connected({ socketPath: daemon.requestSocket });
    requestClient.send({ message: helloFor({ role: "approver" }) });
    await expectRefusal({ client: requestClient, code: "role_not_allowed" });
  });

  it("refuses another protocol major", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({
      bytes: rawFrame({
        body: Buffer.from(
          JSON.stringify({
            ...helloFor({ role: "adapter" }),
            protocol: protocolVersion + 1,
          }),
        ),
      }),
    });
    await expectRefusal({ client, code: "protocol_mismatch" });
  });

  it("refuses a first frame that is not a hello", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({
      bytes: rawFrame({
        body: Buffer.from(JSON.stringify({ type: "request" })),
      }),
    });
    await expectRefusal({ client, code: "handshake_required" });
  });

  it("refuses an invalid hello", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({
      bytes: rawFrame({
        body: Buffer.from(
          JSON.stringify({ ...helloFor({ role: "adapter" }), extra: true }),
        ),
      }),
    });
    await expectRefusal({ client, code: "invalid_message" });
  });

  it("refuses a frame that is not JSON", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({ bytes: rawFrame({ body: Buffer.from("not json") }) });
    await expectRefusal({ client, code: "malformed_frame" });
  });

  it("refuses a frame that declares more than the cap, without reading its body", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    const header = Buffer.alloc(frameHeaderBytes);
    header.writeUInt32BE(maxFrameBytes + 1);
    client.sendRaw({ bytes: header });
    await expectRefusal({ client, code: "frame_too_large" });
  });

  it("closes a connection that sends no hello in time", async () => {
    const daemon = await started({
      handshakeTimeoutMs: shortHandshakeTimeoutMs,
    });
    const client = await connected({ socketPath: daemon.requestSocket });
    await expectRefusal({ client, code: "handshake_required" });
  });

  it("keeps serving other connections after refusing one", async () => {
    const daemon = await started();
    const bad = await connected({ socketPath: daemon.requestSocket });
    bad.sendRaw({ bytes: rawFrame({ body: Buffer.from("not json") }) });
    await expectRefusal({ client: bad, code: "malformed_frame" });
    const { client, reply } = await handshake({
      socketPath: daemon.requestSocket,
      role: "adapter",
    });
    clients.push(client);
    expect(reply.type).toBe("welcome");
  });
});

/** A hello frame as a faulty client sends it: any body, framed. */
function helloFrameWith({ hello }: { readonly hello: object }): Buffer {
  return rawFrame({ body: Buffer.from(JSON.stringify(hello)) });
}

/** The bytes as a `printf` format that writes them: every byte an octal escape. */
function printfFormatFor({ bytes }: { readonly bytes: Buffer }): string {
  return Array.from(
    bytes,
    (byte) => `\\${byte.toString(8).padStart(3, "0")}`,
  ).join("");
}

/** The child's exit code, once it has exited and its output is read. */
function exitCodeOf({
  child,
}: {
  readonly child: ChildProcess;
}): Promise<number | null> {
  return new Promise((resolve) => child.once("close", resolve));
}

/** Expect the connection to end without another frame. */
async function expectNothingMore({
  client,
}: {
  readonly client: DaemonClient;
}) {
  await client.closed;
  await expect(client.nextFrame()).rejects.toThrow();
}

describe("daemon handshake: malformed and hostile first frames", () => {
  const adapterHello = helloFor({ role: "adapter" });
  const helloWithoutRole = {
    type: adapterHello.type,
    protocol: adapterHello.protocol,
    client: adapterHello.client,
  };
  const helloWithoutProtocol = {
    type: adapterHello.type,
    role: adapterHello.role,
    client: adapterHello.client,
  };

  it.each([
    { label: 'the string "1"', protocol: String(protocolVersion) },
    { label: "missing", protocol: undefined },
  ])(
    "refuses a hello whose protocol is $label as a mismatch",
    async ({ protocol }) => {
      const daemon = await started();
      const client = await connected({ socketPath: daemon.requestSocket });
      client.sendRaw({
        bytes: helloFrameWith({
          hello:
            protocol === undefined
              ? helloWithoutProtocol
              : { ...helloFor({ role: "adapter" }), protocol },
        }),
      });
      await expectRefusal({ client, code: "protocol_mismatch" });
    },
  );

  it("refuses a hello with no role as an invalid message", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({ bytes: helloFrameWith({ hello: helloWithoutRole }) });
    await expectRefusal({ client, code: "invalid_message" });
  });

  it("refuses a zero-length body as malformed", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({ bytes: rawFrame({ body: Buffer.alloc(0) }) });
    await expectRefusal({ client, code: "malformed_frame" });
  });

  it.each(["42", '"hello"', "null", "true", "[]"])(
    "refuses the JSON value %s, which is not a hello",
    async (json) => {
      const daemon = await started();
      const client = await connected({ socketPath: daemon.requestSocket });
      client.sendRaw({ bytes: rawFrame({ body: Buffer.from(json) }) });
      await expectRefusal({ client, code: "handshake_required" });
    },
  );

  it.each([
    { label: "a lone continuation byte", bytes: [0xff, 0xfe] },
    { label: "an overlong encoding", bytes: [0xc0, 0x80] },
    { label: "a truncated multi-byte sequence", bytes: [0xe2, 0x82] },
  ])("refuses a body that is not valid UTF-8: $label", async ({ bytes }) => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({ bytes: rawFrame({ body: Buffer.from(bytes) }) });
    await expectRefusal({ client, code: "malformed_frame" });
  });

  it('refuses a hello that carries a "__proto__" key', async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    // JSON text, because an object literal's __proto__ would set a prototype.
    const text = JSON.stringify(helloFor({ role: "adapter" })).replace(
      /^\{/,
      '{"__proto__":{},',
    );
    client.sendRaw({ bytes: rawFrame({ body: Buffer.from(text) }) });
    await expectRefusal({ client, code: "invalid_message" });
  });

  it("keeps serving after a client sends part of a frame and disconnects, freeing its slot", async () => {
    const daemon = await started({
      requestConnections: scarceRequestConnections,
    });
    const declaredBody = 100;
    const sentBody = 10;
    const header = Buffer.alloc(frameHeaderBytes);
    header.writeUInt32BE(declaredBody);
    for (let count = 0; count < scarceRequestConnections * 2; count += 1) {
      const truncated = await connected({ socketPath: daemon.requestSocket });
      truncated.sendRaw({
        bytes: Buffer.concat([header, Buffer.alloc(sentBody)]),
      });
      truncated.socket.end();
      await truncated.closed;
    }
    const { client, reply } = await eventually({
      description: "a free request slot after truncated frames",
      probe: async () => {
        const attempt = await handshake({
          socketPath: daemon.requestSocket,
          role: "adapter",
        });
        clients.push(attempt.client);
        if (attempt.reply.type === "welcome") return attempt;
        await attempt.client.closed;
        return undefined;
      },
    });
    expect(client).toBeDefined();
    expect(reply.type).toBe("welcome");
  });

  it("accepts a hello whose body is exactly the frame cap", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    const json = JSON.stringify(helloFor({ role: "adapter" }));
    // Whitespace around JSON is legal, so it pads the body to the cap.
    const body = Buffer.from(
      json + " ".repeat(maxFrameBytes - Buffer.byteLength(json)),
    );
    expect(body.length).toBe(maxFrameBytes);
    client.sendRaw({ bytes: rawFrame({ body }) });
    expect(await client.nextFrame()).toMatchObject({
      type: "welcome",
      epoch: daemon.epoch,
    });
  });

  it("does not process bytes that follow a bad frame in the same write", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({
      bytes: Buffer.concat([
        rawFrame({ body: Buffer.from("not json") }),
        encodeFrame({ message: helloFor({ role: "adapter" }) }),
      ]),
    });
    await expectRefusal({ client, code: "malformed_frame" });
    await expectNothingMore({ client });
  });

  it("does not process bytes sent after the error frame", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({ bytes: rawFrame({ body: Buffer.from("not json") }) });
    expect(await client.nextFrame()).toMatchObject({
      type: "error",
      error: { code: "malformed_frame" satisfies ProtocolErrorCode },
    });
    client.send({ message: helloFor({ role: "adapter" }) });
    await expectNothingMore({ client });
  });

  it("fails the whole chunk when a bad frame follows a good hello in it", async () => {
    const daemon = await started();
    const client = await connected({ socketPath: daemon.requestSocket });
    client.sendRaw({
      bytes: Buffer.concat([
        encodeFrame({ message: helloFor({ role: "adapter" }) }),
        rawFrame({ body: Buffer.from("not json") }),
      ]),
    });
    // The first frame the client sees is the refusal: no welcome for the hello.
    await expectRefusal({ client, code: "malformed_frame" });
    await expectNothingMore({ client });
  });
});

describe("daemon handshake: the peer and the connection set", () => {
  it("refuses a hello written by a different process than the one that connected", async () => {
    const daemon = await started();
    const replaced = await connected({ socketPath: daemon.requestSocket });
    // A full handshake on a second connection proves the daemon has accepted
    // (and identified the peer of) the first, which connected earlier.
    const { client: later } = await handshake({
      socketPath: daemon.requestSocket,
      role: "adapter",
    });
    clients.push(later);
    const helloBytes = encodeFrame({ message: helloFor({ role: "adapter" }) });
    // /bin/sh inherits the connected socket as stdin and stdout and writes
    // the hello, so the socket's last user is no longer this process. Node
    // stops reading a socket it hands to a child, so the shell copies the
    // daemon's reply to its stderr, which this test reads.
    const shell = spawn(
      "/bin/sh",
      [
        "-c",
        'printf "$1"; cat >&2',
        "sh",
        printfFormatFor({ bytes: helloBytes }),
      ],
      { stdio: [replaced.socket, replaced.socket, "pipe"] },
    );
    children.push(shell);
    // Close this process's copy of the descriptor; the shell keeps the connection.
    replaced.destroy();
    const decoder = new FrameDecoder();
    const received: unknown[] = [];
    shell.stderr?.on("data", (chunk: Buffer) => {
      received.push(...decoder.push({ chunk }));
    });
    expect(await exitCodeOf({ child: shell })).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      type: "error",
      error: { code: "peer_not_authorized" satisfies ProtocolErrorCode },
    });
  });

  it("stays healthy and frees every slot after clients that connect and exit at once", async () => {
    const daemon = await started({
      requestConnections: scarceRequestConnections,
    });
    await Promise.all(
      Array.from({ length: connectAndExitClients }, async () => {
        const child = spawn(
          process.execPath,
          ["-e", connectAndExitScript, daemon.requestSocket],
          { stdio: "ignore" },
        );
        children.push(child);
        expect(await exitCodeOf({ child })).toBe(0);
      }),
    );
    const { reply } = await eventually({
      description: "a free request slot after the clients that exited",
      probe: async () => {
        const attempt = await handshake({
          socketPath: daemon.requestSocket,
          role: "adapter",
        });
        clients.push(attempt.client);
        if (attempt.reply.type === "welcome") return attempt;
        await attempt.client.closed;
        return undefined;
      },
    });
    expect(reply).toMatchObject({ type: "welcome", epoch: daemon.epoch });
  });

  it("gives every connection of one start the same epoch, on both sockets", async () => {
    const daemon = await started({ approveThisProcess: true });
    const connections = [
      { socketPath: daemon.requestSocket, role: "adapter" },
      { socketPath: daemon.requestSocket, role: "exec" },
      { socketPath: daemon.requestSocket, role: "adapter" },
      { socketPath: daemon.adminSocket, role: "approver" },
    ] as const;
    const replies = await Promise.all(
      connections.map(async (connection) => {
        const { client, reply } = await handshake(connection);
        clients.push(client);
        return reply;
      }),
    );
    expect(replies).toHaveLength(connections.length);
    for (const reply of replies)
      expect(reply).toMatchObject({ type: "welcome", epoch: daemon.epoch });
  });
});
