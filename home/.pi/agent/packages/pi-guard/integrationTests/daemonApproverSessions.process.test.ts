import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { usableStatus } from "./support/auditedStore";
import { handshake, type DaemonClient } from "./support/daemonClient";
import { startDevDaemon, type DevDaemon } from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";
import {
  spawnVias,
  startSessionProcessTree,
  type SessionProcessTree,
} from "./support/sessionProcess";

// What approvers are told about sessions: the snapshot on connect, then
// session.added and session.ended as they happen, with adapters never seeing
// any of it. Everything is real: the daemon, its sockets, and the session
// processes. The approver is this test process, which the daemon is
// configured to accept.

const root = [] as const;
/** Any string: the values these tests do not choose. */
const anyString: unknown = expect.any(String);

let daemon: DevDaemon | undefined;
const clients: DaemonClient[] = [];
const trees: SessionProcessTree[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  for (const tree of trees.splice(0)) tree.dispose();
  await daemon?.dispose();
  daemon = undefined;
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

async function start(): Promise<DevDaemon> {
  daemon = await startDevDaemon({
    overrides: {
      approvers: [{ executablePath: fs.realpathSync(process.execPath) }],
    },
  });
  return daemon;
}

function projectDirectory(): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  directories.push(directory);
  return directory;
}

function newTree({ target }: { readonly target: DevDaemon }) {
  const tree = startSessionProcessTree({ socketPath: target.requestSocket });
  trees.push(tree);
  return tree;
}

async function connectApprover({ target }: { readonly target: DevDaemon }) {
  const { client } = await handshake({
    socketPath: target.adminSocket,
    role: "approver",
  });
  clients.push(client);
  return client;
}

/** The session id from a session.register response the process reported. */
function sessionIdOf({ response }: { readonly response: unknown }): string {
  if (
    typeof response !== "object" ||
    response === null ||
    !("result" in response) ||
    typeof response.result !== "object" ||
    response.result === null ||
    !("sessionId" in response.result) ||
    typeof response.result.sessionId !== "string"
  )
    throw new Error(`Not a registration: ${JSON.stringify(response)}`);
  return response.result.sessionId;
}

describe("approver session events", () => {
  it("lists the live sessions in the snapshot, without the daemon's own bookkeeping", async () => {
    const target = await start();
    const tree = newTree({ target });
    const sessionId = sessionIdOf({
      response: await tree.register({
        path: root,
        startupCwd: projectDirectory(),
      }),
    });
    const approver = await connectApprover({ target });
    // Exactly the session view (strict equality): no peer identity, no
    // runtime inputs.
    expect(await approver.nextFrame()).toStrictEqual({
      type: "event",
      event: "approver.snapshot",
      data: {
        asks: [],
        sessions: [
          {
            sessionId,
            root: anyString,
            parentSessionId: null,
            harness: anyString,
            harnessVersion: anyString,
            profile: anyString,
            posture: null,
            revisions: { policy: anyString, posture: "0" },
            promptUnavailable: false,
          },
        ],
        store: usableStatus({ source: undefined }),
        sandbox: { status: "usable" },
      },
    });
  });

  it("announces a session that registers after the approver connected, with its parent", async () => {
    const target = await start();
    const approver = await connectApprover({ target });
    expect(await approver.nextFrame()).toMatchObject({
      event: "approver.snapshot",
      data: { sessions: [] },
    });
    const project = projectDirectory();
    const tree = newTree({ target });
    const parentId = sessionIdOf({
      response: await tree.register({ path: root, startupCwd: project }),
    });
    expect(await approver.nextFrame()).toMatchObject({
      type: "event",
      event: "session.added",
      data: { session: { sessionId: parentId, parentSessionId: null } },
    });
    const child = [
      await tree.spawnChild({ path: root, via: spawnVias.direct }),
    ];
    const childId = sessionIdOf({
      response: await tree.register({ path: child, startupCwd: project }),
    });
    expect(await approver.nextFrame()).toMatchObject({
      event: "session.added",
      data: { session: { sessionId: childId, parentSessionId: parentId } },
    });
  });

  it("announces the end of a session when its connection closes, and when its process dies", async () => {
    const target = await start();
    const approver = await connectApprover({ target });
    await approver.nextFrame();
    const project = projectDirectory();
    const tree = newTree({ target });
    const closedId = sessionIdOf({
      response: await tree.register({ path: root, startupCwd: project }),
    });
    const child = [
      await tree.spawnChild({ path: root, via: spawnVias.direct }),
    ];
    const diedId = sessionIdOf({
      response: await tree.register({ path: child, startupCwd: project }),
    });
    await approver.nextFrame();
    await approver.nextFrame();
    // The child's process exits: the kernel closes its connection.
    tree.stop({ path: child });
    expect(await approver.nextFrame()).toEqual({
      type: "event",
      event: "session.ended",
      data: { sessionId: diedId },
    });
    // The parent stays running but closes its connection.
    tree.disconnect({ path: root });
    expect(await approver.nextFrame()).toEqual({
      type: "event",
      event: "session.ended",
      data: { sessionId: closedId },
    });
  });

  it("does not send an adapter any approver event", async () => {
    const target = await start();
    const approver = await connectApprover({ target });
    await approver.nextFrame();
    const { client: adapter } = await handshake({
      socketPath: target.requestSocket,
      role: "adapter",
    });
    clients.push(adapter);
    const tree = newTree({ target });
    const sessionId = sessionIdOf({
      response: await tree.register({
        path: root,
        startupCwd: projectDirectory(),
      }),
    });
    // The event was published: the approver has it.
    expect(await approver.nextFrame()).toMatchObject({
      event: "session.added",
      data: { session: { sessionId } },
    });
    tree.disconnect({ path: root });
    expect(await approver.nextFrame()).toMatchObject({
      event: "session.ended",
    });
    // Frames reach the adapter in order, so if an event had been sent to it,
    // it would come before the answer to this request.
    adapter.send({
      message: requestMessage({ method: "session.status", requestId: 1 }),
    });
    expect(await adapter.nextFrame()).toMatchObject({
      type: "response",
      requestId: 1,
    });
  });
});
