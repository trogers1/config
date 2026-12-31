import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultLimits } from "../daemon/limits";
import { type ProtocolErrorCode } from "../modules/protocol.lib";
import { usableStatus } from "./support/auditedStore";
import {
  connectClient,
  handshake,
  type DaemonClient,
} from "./support/daemonClient";
import { startDevDaemon, type DevDaemon } from "./support/devDaemon";
import { eventually } from "./support/eventually";

// D29: who may connect to the admin socket. The peer is the test process
// (Node), so the configured approver paths decide the outcome through the
// kernel's executable path for the peer. Test doubles: none. A peer of another
// uid is not exercised; the test process always runs as the daemon's uid.

const shellPath = "/bin/sh";
const defaultApproverConnections = defaultLimits.approverConnections;

let daemon: DevDaemon | undefined;
let scratch: string | undefined;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await daemon?.dispose();
  daemon = undefined;
  if (scratch !== undefined)
    fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

const thisExecutable = () => fs.realpathSync(process.execPath);

async function startWithApprovers({
  executablePaths,
}: {
  readonly executablePaths: readonly string[];
}): Promise<DevDaemon> {
  daemon = await startDevDaemon({
    overrides: {
      approvers: executablePaths.map((executablePath) => ({ executablePath })),
    },
  });
  return daemon;
}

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

async function approver({ target }: { readonly target: DevDaemon }) {
  const result = await handshake({
    socketPath: target.adminSocket,
    role: "approver",
  });
  clients.push(result.client);
  return result;
}

describe("daemon admin socket", () => {
  it("welcomes a configured approver and sends an empty snapshot", async () => {
    const target = await startWithApprovers({
      executablePaths: [thisExecutable()],
    });
    const { client, reply } = await approver({ target });
    expect(reply).toMatchObject({ type: "welcome", epoch: target.epoch });
    expect(await client.nextFrame()).toEqual({
      type: "event",
      event: "approver.snapshot",
      data: {
        asks: [],
        sessions: [],
        store: usableStatus({ source: undefined }),
        sandbox: { status: "usable" },
      },
    });
  });

  it("refuses a Node peer when only /bin/sh is approved, before any hello", async () => {
    const target = await startWithApprovers({ executablePaths: [shellPath] });
    const client = await connectClient({ socketPath: target.adminSocket });
    clients.push(client);
    await expectRefusal({ client, code: "peer_not_authorized" });
  });

  it("authorizes the approved binary through a symlink", async () => {
    scratch = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "pg-link-")),
    );
    const link = path.join(scratch, "approver");
    fs.symlinkSync(thisExecutable(), link);
    const target = await startWithApprovers({ executablePaths: [link] });
    const { reply } = await approver({ target });
    expect(reply.type).toBe("welcome");
  });

  it("refuses when the approver path does not exist and keeps serving", async () => {
    scratch = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "pg-missing-")),
    );
    const target = await startWithApprovers({
      executablePaths: [path.join(scratch, "no-such-approver")],
    });
    const client = await connectClient({ socketPath: target.adminSocket });
    clients.push(client);
    await expectRefusal({ client, code: "peer_not_authorized" });
    const { reply } = await handshake({
      socketPath: target.requestSocket,
      role: "adapter",
    });
    expect(reply.type).toBe("welcome");
  });

  it("refuses the approver beyond the cap, and admits one after a slot frees", async () => {
    const target = await startWithApprovers({
      executablePaths: [thisExecutable()],
    });
    const admitted: DaemonClient[] = [];
    for (let count = 0; count < defaultApproverConnections; count += 1) {
      const { client, reply } = await approver({ target });
      expect(reply.type).toBe("welcome");
      admitted.push(client);
    }
    const overflow = await approver({ target });
    expect(overflow.reply).toMatchObject({
      type: "error",
      error: { code: "too_many_approvers" },
    });

    admitted[0]?.destroy();
    const replacement = await eventually({
      description: "a freed approver slot",
      probe: async () => {
        const { client, reply } = await approver({ target });
        if (reply.type === "welcome") return client;
        await client.closed;
        return undefined;
      },
    });
    expect(replacement).toBeDefined();
  });

  it("leaves request-socket clients unaffected by a full admin socket", async () => {
    const target = await startWithApprovers({
      executablePaths: [thisExecutable()],
    });
    for (let count = 0; count < defaultApproverConnections; count += 1)
      await approver({ target });
    const { client, reply } = await handshake({
      socketPath: target.requestSocket,
      role: "adapter",
    });
    clients.push(client);
    expect(reply.type).toBe("welcome");
  });
});
