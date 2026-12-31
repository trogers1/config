import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { baseEnvironment, execSpecSchema } from "../modules/core.lib";
import { guardExecBinaryPath, nativeRoot } from "../modules/nativeArtifacts";
import { parseOrThrow } from "../modules/policyHelpers";
import {
  ProtocolError,
  commonResponseErrorCodes,
  connectionErrorCodes,
  connectionErrorFrame,
  encodeFrame,
  maxFrameBytes,
  parseHello,
  parseMessage,
  protocolMethods,
  protocolVersion,
  type ProtocolErrorCode,
} from "../modules/protocol.lib";
import {
  frameHeader,
  framedConnection,
  rawFrame,
  type DaemonClient,
} from "./support/daemonClient";
import {
  makeStateRoot,
  startDevDaemon,
  type DevDaemon,
} from "./support/devDaemon";
import { failureCode, runGuardExec } from "./support/guardExec";
import {
  execSpec,
  execTicket,
  failureMessage,
  methodSamples,
  welcome,
} from "./support/protocolSamples";

// `guard-exec --ticket <ticket> --socket <path>` (D32), the installed release
// binary, over real Unix sockets.
//
// Against the real daemon (`startDevDaemon`) the tests pin what it answers an
// exec client with a ticket it never issued (`ticket_invalid`), and the
// connection-level refusals. Test doubles: none there. Redeeming a ticket
// the daemon issued, from real peers, is in daemonRedeem.process.test.ts.
//
// TEST DOUBLE: daemon misbehavior and the full set of failure codes need a
// daemon that sends what the real daemon does not on demand, and the success
// path here needs a spec chosen per test, so those tests run against
// `scriptedDaemon` below: a real
// `net.Server` on a real socket whose frames are read and written with
// protocol.lib's own codec. It substitutes the daemon's answers only;
// guard-exec, its sockets, spec parsing, the sandbox and the command stay
// real. It proves guard-exec against the protocol as this codec describes it,
// not against a daemon that redeems tickets. M7 adds the real
// daemon-to-guard-exec test.
//
// Not covered here: guard-exec's 10 s redeem deadline (a silent daemon). The
// deadline is a constant, so a test would take 10 s of the default run; the
// guard-client crate tests it with a short deadline. A request frame of
// exactly the cap, or over it, cannot be sent through guard-exec: its only
// variable input is the ticket on argv, and a ticket that large exceeds the
// OS argument limit. The send-side cap is tested in the guard-client crate.
// Run outside any other Seatbelt sandbox: the sandbox does not nest.

/** The codes guard-exec reports for failures that are its own, not the daemon's. */
const guardExecCodes = {
  daemonUnreachable: "daemon_unreachable",
  daemonClosed: "daemon_closed",
  socketPathInvalid: "socket_path_invalid",
  specMalformed: "spec_malformed",
} as const;
const guardExecClientName = "guard-exec";
const redeemMethod = "exec.redeem";
const redeemRole = "exec";
const firstRequestId = 0;

const guardExecCrateVersion = (() => {
  const manifest = fs.readFileSync(
    path.join(nativeRoot, "crates/guard-exec/Cargo.toml"),
    "utf8",
  );
  const version = /^version = "([^"]+)"$/m.exec(manifest)?.[1];
  if (version === undefined)
    throw new Error("guard-exec's Cargo.toml has no package version");
  return version;
})();

type ScriptedDaemon<Outcome> = {
  readonly socketPath: string;
  /** What the script returned; throws what it threw. Waits for the connection. */
  readonly outcome: () => Promise<Outcome>;
  readonly dispose: () => void;
};

/**
 * A test double of the daemon (see the header): serves one connection with
 * `script`, then closes it.
 */
async function scriptedDaemon<Outcome>({
  script,
}: {
  readonly script: (options: {
    readonly connection: DaemonClient;
  }) => Promise<Outcome>;
}): Promise<ScriptedDaemon<Outcome>> {
  const directory = makeStateRoot();
  const socketPath = path.join(directory, "request.sock");
  const sockets: net.Socket[] = [];
  const server = net.createServer();
  let settle: (
    result:
      | { readonly ok: true; readonly value: Outcome }
      | { readonly ok: false; readonly error: unknown },
  ) => void;
  const settled = new Promise<Parameters<typeof settle>[0]>((resolve) => {
    settle = resolve;
  });
  server.once("connection", (socket) => {
    sockets.push(socket);
    script({ connection: framedConnection({ socket }) }).then(
      (value) => {
        // Both directions, once what was sent is flushed, as when a daemon's
        // process ends. After `end` alone, macOS can leave a client that is
        // already waiting to read unaware of the close.
        socket.destroySoon();
        settle({ ok: true, value });
      },
      (error: unknown) => {
        socket.destroy();
        settle({ ok: false, error });
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    outcome: async () => {
      const result = await settled;
      if (!result.ok) throw result.error;
      return result.value;
    },
    dispose: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

const scriptedDaemons: ScriptedDaemon<unknown>[] = [];
afterEach(() => {
  for (const daemon of scriptedDaemons.splice(0)) daemon.dispose();
});

async function scripted<Outcome>({
  script,
}: {
  readonly script: (options: {
    readonly connection: DaemonClient;
  }) => Promise<Outcome>;
}): Promise<ScriptedDaemon<Outcome>> {
  const daemon = await scriptedDaemon({ script });
  scriptedDaemons.push(daemon);
  return daemon;
}

/** A daemon that welcomes the client, reads its request, and sends `reply`. */
function answering({ reply }: { readonly reply: () => Buffer }) {
  return scripted({
    script: async ({ connection }) => {
      const hello = await connection.nextFrame();
      connection.send({ message: welcome });
      const request = await connection.nextFrame();
      connection.sendRaw({ bytes: reply() });
      return { hello, request };
    },
  });
}

const redeemSample = methodSamples[redeemMethod];

describe("guard-exec against the real daemon", () => {
  let daemon: DevDaemon;
  beforeAll(async () => {
    daemon = await startDevDaemon();
  });
  afterAll(async () => {
    await daemon.dispose();
  });

  it("is refused a ticket the daemon never issued, and runs nothing", async () => {
    const result = await runGuardExec({ socketPath: daemon.requestSocket });
    expect(failureCode({ result })).toBe(
      "ticket_invalid" satisfies ProtocolErrorCode,
    );
  });

  it.each([
    { label: "one digit short", ticket: execTicket.slice(1) },
    { label: "not hexadecimal", ticket: "z".repeat(execTicket.length) },
  ])(
    "is refused as an invalid message for a ticket that is $label",
    async ({ ticket }) => {
      const result = await runGuardExec({
        socketPath: daemon.requestSocket,
        ticket,
      });
      expect(failureCode({ result })).toBe(
        "invalid_message" satisfies ProtocolErrorCode,
      );
    },
  );

  it("reports a missing socket as unreachable", async () => {
    const stopped = await startDevDaemon();
    const { requestSocket } = stopped;
    await stopped.dispose();
    const result = await runGuardExec({ socketPath: requestSocket });
    expect(failureCode({ result })).toBe(guardExecCodes.daemonUnreachable);
  });

  it("refuses a relative socket path before connecting", async () => {
    const result = await runGuardExec({
      socketPath: path.basename(daemon.requestSocket),
    });
    expect(failureCode({ result })).toBe(guardExecCodes.socketPathInvalid);
  });

  it("is refused on the admin socket as an unapproved peer", async () => {
    const result = await runGuardExec({ socketPath: daemon.adminSocket });
    expect(failureCode({ result })).toBe(
      "peer_not_authorized" satisfies ProtocolErrorCode,
    );
  });

  it("is refused on the admin socket for its role even when its executable is an approver", async () => {
    const approving = await startDevDaemon({
      overrides: {
        approvers: [{ executablePath: fs.realpathSync(guardExecBinaryPath) }],
      },
    });
    try {
      const result = await runGuardExec({ socketPath: approving.adminSocket });
      expect(failureCode({ result })).toBe(
        "role_not_allowed" satisfies ProtocolErrorCode,
      );
    } finally {
      await approving.dispose();
    }
  });
});

describe("what guard-exec sends, as the daemon's codec parses it", () => {
  it("sends a hello and a redeem request the protocol accepts", async () => {
    const daemon = await answering({
      reply: () =>
        encodeFrame({
          message: failureMessage({
            method: redeemMethod,
            requestId: firstRequestId,
            code: redeemSample.errorCode,
          }),
        }),
    });
    await runGuardExec({ socketPath: daemon.socketPath });
    const { hello, request } = await daemon.outcome();

    expect(parseHello({ socket: "request", unverifiedMessage: hello })).toEqual(
      {
        type: "hello",
        protocol: protocolVersion,
        role: redeemRole,
        client: { name: guardExecClientName, version: guardExecCrateVersion },
      },
    );
    expect(
      parseMessage({
        direction: "toDaemon",
        role: redeemRole,
        unverifiedMessage: request,
      }),
    ).toEqual({
      type: "request",
      requestId: firstRequestId,
      method: redeemMethod,
      params: { ticket: execTicket },
    });
  });
});

describe("guard-exec against a scripted daemon", () => {
  it("runs the redeemed spec's command in its cwd with its environment overlay", async () => {
    const workspace = fs.realpathSync(
      fs.mkdtempSync(path.join(makeStateRoot(), "workspace-")),
    );
    const spec = parseOrThrow({
      unverifiedData: {
        ...execSpec,
        argv: ["/bin/sh", "-c", 'pwd -P; echo "$TMPDIR"'],
        cwd: workspace,
        sessionRoot: workspace,
        home: workspace,
        env: baseEnvironment({ scratchDirectory: workspace }),
        filesystem: {
          readAllowRoots: [],
          readDenyRoots: [],
          writeAllowRoots: [workspace],
          writeDenyRoots: [],
        },
        allowMachLookup: [],
      },
      schema: execSpecSchema,
      message: "the exec spec the scripted daemon redeems",
    });
    const daemon = await answering({
      reply: () =>
        encodeFrame({
          message: {
            type: "response",
            requestId: firstRequestId,
            ok: true,
            result: spec,
          },
        }),
    });

    const result = await runGuardExec({ socketPath: daemon.socketPath });
    fs.rmSync(path.dirname(workspace), { recursive: true, force: true });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${workspace}\n${workspace}\n`);
    const { request } = await daemon.outcome();
    expect(request).toMatchObject({
      requestId: firstRequestId,
      method: redeemMethod,
      params: { ticket: execTicket },
    });
  });

  it("reads a response of exactly the frame cap, then refuses it as a spec", async () => {
    const response = (padding: number) =>
      Buffer.from(
        JSON.stringify({
          type: "response",
          requestId: firstRequestId,
          ok: true,
          result: "x".repeat(padding),
        }),
      );
    const body = response(maxFrameBytes - response(0).length);
    expect(body.length).toBe(maxFrameBytes);
    const daemon = await answering({ reply: () => rawFrame({ body }) });

    const result = await runGuardExec({ socketPath: daemon.socketPath });

    expect(failureCode({ result })).toBe(guardExecCodes.specMalformed);
    await daemon.outcome();
  });

  it("refuses a frame that declares one byte over the cap before its body arrives", async () => {
    const daemon = await answering({
      reply: () => frameHeader({ length: maxFrameBytes + 1 }),
    });

    const result = await runGuardExec({ socketPath: daemon.socketPath });

    expect(failureCode({ result })).toBe(
      "frame_too_large" satisfies ProtocolErrorCode,
    );
    await daemon.outcome();
  });

  it.each(connectionErrorCodes)(
    "reports the daemon's '%s' error frame in answer to the hello",
    async (code) => {
      const daemon = await scripted({
        script: async ({ connection }) => {
          await connection.nextFrame();
          connection.send({
            message: connectionErrorFrame({
              error: new ProtocolError({ code, message: "scripted refusal" }),
            }),
          });
        },
      });
      const result = await runGuardExec({ socketPath: daemon.socketPath });
      expect(failureCode({ result })).toBe(code);
      await daemon.outcome();
    },
  );

  it.each(connectionErrorCodes)(
    "reports the daemon's '%s' error frame in answer to the request",
    async (code) => {
      const daemon = await answering({
        reply: () =>
          encodeFrame({
            message: connectionErrorFrame({
              error: new ProtocolError({ code, message: "scripted refusal" }),
              requestId: firstRequestId,
            }),
          }),
      });
      const result = await runGuardExec({ socketPath: daemon.socketPath });
      expect(failureCode({ result })).toBe(code);
      await daemon.outcome();
    },
  );

  it.each([
    ...protocolMethods[redeemMethod].errorCodes,
    ...commonResponseErrorCodes,
  ])("reports a failed response with the code '%s'", async (code) => {
    const daemon = await answering({
      reply: () =>
        encodeFrame({
          message: {
            type: "response",
            requestId: firstRequestId,
            ok: false,
            error: { code, message: "scripted failure" },
          },
        }),
    });
    const result = await runGuardExec({ socketPath: daemon.socketPath });
    expect(failureCode({ result })).toBe(code);
    await daemon.outcome();
  });

  it("reports a daemon that closes before its welcome", async () => {
    const daemon = await scripted({
      script: async ({ connection }) => {
        await connection.nextFrame();
      },
    });
    const result = await runGuardExec({ socketPath: daemon.socketPath });
    expect(failureCode({ result })).toBe(guardExecCodes.daemonClosed);
    await daemon.outcome();
  });

  it("reports a daemon that closes in the middle of a frame", async () => {
    const declaredBody = 100;
    const sentBody = 10;
    const daemon = await answering({
      reply: () =>
        Buffer.concat([
          frameHeader({ length: declaredBody }),
          Buffer.alloc(sentBody),
        ]),
    });
    const result = await runGuardExec({ socketPath: daemon.socketPath });
    expect(failureCode({ result })).toBe(guardExecCodes.daemonClosed);
    await daemon.outcome();
  });

  it("refuses a welcome for another protocol major", async () => {
    const daemon = await scripted({
      script: async ({ connection }) => {
        await connection.nextFrame();
        connection.sendRaw({
          bytes: rawFrame({
            body: Buffer.from(
              JSON.stringify({ ...welcome, protocol: protocolVersion + 1 }),
            ),
          }),
        });
      },
    });
    const result = await runGuardExec({ socketPath: daemon.socketPath });
    expect(failureCode({ result })).toBe(
      "protocol_mismatch" satisfies ProtocolErrorCode,
    );
    await daemon.outcome();
  });
});
