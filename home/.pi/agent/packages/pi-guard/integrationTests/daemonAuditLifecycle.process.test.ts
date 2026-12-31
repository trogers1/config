import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { minAuditSegmentBytes, readAuditLog } from "../daemon/auditLog";
import { openGuardStore } from "../daemon/guardStore";
import { defaultLimits } from "../daemon/limits";
import { guardLayoutFor } from "../modules/guardLayout";
import type { RequestMessage } from "../modules/protocol.lib";
import { handshake, type DaemonClient } from "./support/daemonClient";
import { startDevDaemon, type DevDaemon } from "./support/devDaemon";
import { eventually } from "./support/eventually";
import { requestMessage } from "./support/protocolSamples";
import {
  spawnVias,
  startSessionProcessTree,
  type SessionProcessTree,
} from "./support/sessionProcess";
import { importInto } from "./support/storeReplacement";

// D21, D31: what the daemon records at startup, shutdown, and as sessions
// come and go. The daemon, its sockets, the audit log and the session
// processes are all real. The failure of the log itself is forced with a real
// limit: a segment smaller than the record to write.

const method = "session.register";
const root = [] as const;
const secretVersion = "1.0 API_TOKEN=hunter2 Bearer abc.def.ghi";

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

function running(): DevDaemon {
  if (daemon === undefined) throw new Error("No daemon is running");
  return daemon;
}

/** The audit records so far. */
function records() {
  const read = readAuditLog({
    directory: guardLayoutFor({ stateRoot: running().stateRoot })
      .auditDirectory,
  });
  expect(read.problems).toEqual([]);
  return read.records;
}

function registered() {
  return records().flatMap((record) =>
    record.kind === "session.registered" ? [record] : [],
  );
}

function endedIds() {
  return records().flatMap((record) =>
    record.kind === "session.ended" ? [record.sessionId] : [],
  );
}

function projectDirectory(): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  directories.push(directory);
  return directory;
}

function newTree() {
  const tree = startSessionProcessTree({
    socketPath: running().requestSocket,
  });
  trees.push(tree);
  return tree;
}

/** Register this test process's session on a new connection. */
async function registerHere({
  startupCwd,
  harnessVersion,
  posture,
}: {
  readonly startupCwd: string;
  readonly harnessVersion?: string;
  readonly posture?: RequestMessage<typeof method>["params"]["posture"];
}) {
  const { client } = await handshake({
    socketPath: running().requestSocket,
    role: "adapter",
  });
  clients.push(client);
  const request = requestMessage({ method, requestId: 0 });
  client.send({
    message: {
      ...request,
      params: {
        ...request.params,
        startupCwd,
        ...(harnessVersion === undefined ? {} : { harnessVersion }),
        ...(posture === undefined ? {} : { posture }),
      },
    },
  });
  return { client, reply: await client.nextFrame() };
}

describe("daemon lifecycle records", () => {
  it("records the start, and the stop after the sessions it ended", async () => {
    daemon = await startDevDaemon();
    const tree = newTree();
    await tree.register({ path: root, startupCwd: projectDirectory() });
    await running().stop();
    expect(records()[0]).toMatchObject({
      kind: "daemon.started",
      mode: "dev",
    });
    // Closing the sockets ended the session, and that comes before the stop.
    expect(records().map(({ kind }) => kind)).toEqual([
      "daemon.started",
      "sandbox.check_passed",
      "session.registered",
      "session.ended",
      "daemon.stopped",
      "audit.closed",
    ]);
  });

  it("records a session's registration with its parent, and its end", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const tree = newTree();
    await tree.register({ path: root, startupCwd: project });
    const child = [
      await tree.spawnChild({ path: root, via: spawnVias.direct }),
    ];
    await tree.register({ path: child, startupCwd: project });
    tree.stop({ path: child });
    tree.disconnect({ path: root });
    await eventually({
      description: "both sessions to end",
      probe: () => Promise.resolve(endedIds().length === 2 || undefined),
    });
    const [parent, registeredChild] = registered();
    expect(parent).toMatchObject({ parentSessionId: null, root: project });
    expect(registeredChild).toMatchObject({
      parentSessionId: parent?.sessionId,
      root: project,
    });
    expect(endedIds().sort()).toEqual(
      registered()
        .map(({ sessionId }) => sessionId)
        .sort(),
    );
  });

  it("records the session's posture as registered", async () => {
    daemon = await startDevDaemon();
    const { reply } = await registerHere({ startupCwd: projectDirectory() });
    expect(reply).toMatchObject({ ok: true, result: { posture: null } });
    expect(registered()).toEqual([expect.objectContaining({ posture: null })]);
  });

  it("records a requested deny posture", async () => {
    daemon = await startDevDaemon();
    const { reply } = await registerHere({
      startupCwd: projectDirectory(),
      posture: "deny",
    });
    expect(reply).toMatchObject({ ok: true, result: { posture: "deny" } });
    expect(registered()).toEqual([
      expect.objectContaining({ posture: "deny" }),
    ]);
  });

  it("keeps a client's secrets out of the records", async () => {
    daemon = await startDevDaemon();
    const { reply } = await registerHere({
      startupCwd: projectDirectory(),
      harnessVersion: secretVersion,
    });
    expect(reply).toMatchObject({ ok: true });
    const text = JSON.stringify(records());
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("abc.def.ghi");
    expect(text).toContain("[redacted]");
  });

  it("records the store failing and recovering as the daemon sees it", async () => {
    daemon = await startDevDaemon();
    const { stateRoot } = running();
    const layout = guardLayoutFor({ stateRoot });
    const source = `{ "defaultProfile": "builtin:default", "profiles": {} }\n`;
    // An operator's import, from outside the daemon: not the daemon's record.
    const operator = openGuardStore({ stateRoot, limits: defaultLimits });
    importInto({ store: operator, source });
    fs.writeFileSync(layout.profilesFile, `${source}// edited\n`);
    const refused = await registerHere({ startupCwd: projectDirectory() });
    expect(refused.reply).toMatchObject({
      ok: false,
      error: { code: "store_unavailable" },
    });
    fs.writeFileSync(layout.profilesFile, source);
    const accepted = await registerHere({ startupCwd: projectDirectory() });
    expect(accepted.reply).toMatchObject({ ok: true });
    expect(records().map(({ kind }) => kind)).toEqual([
      "daemon.started",
      "sandbox.check_passed",
      "store.failed",
      "store.recovered",
      "session.registered",
    ]);
  });

  it("fails registration and creates no session when the record cannot be written", async () => {
    daemon = await startDevDaemon({
      overrides: { limits: { auditSegmentBytes: minAuditSegmentBytes } },
    });
    // A long real path makes the registration record bigger than a segment.
    let long = projectDirectory();
    for (const name of ["a", "b", "c", "d"]) {
      long = path.join(long, name.repeat(200));
      fs.mkdirSync(long);
    }
    const failing = await registerHere({
      startupCwd: long,
      harnessVersion: "v".repeat(250),
    });
    expect(failing.reply).toMatchObject({
      type: "error",
      error: { code: "internal_error" },
    });
    await failing.client.closed;
    expect(records().map(({ kind }) => kind)).toEqual([
      "daemon.started",
      "sandbox.check_passed",
    ]);
    // The process has no session: the same process registers on a short path.
    const retry = await registerHere({ startupCwd: projectDirectory() });
    expect(retry.reply).toMatchObject({ type: "response", ok: true });
  });
});
