import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog } from "../daemon/auditLog";
import { registerSession } from "../daemon/registerSession";
import { agentDirectoryFor } from "../daemon/harnesses";
import { guardLayoutFor } from "../modules/guardLayout";
import { parseMessage, type MethodName } from "../modules/protocol.lib";
import { handshake, type DaemonClient } from "./support/daemonClient";
import { startDevDaemon, type DevDaemon } from "./support/devDaemon";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { requestMessage } from "./support/protocolSamples";

// P-1: `session.register`'s optional `agentDir` is the client's own agent
// directory. It becomes a deny-only runtime input; the derived agent
// directory stays the allow-side value. The first test goes through the real
// daemon process. The others call the handler in this process over the
// daemon's real store, audit log and registry, because no public view shows
// a session's runtime inputs before call.request exists; that the floor
// denies a reported directory's credentials is shown through the engine in
// engine.test.ts.

const method = "session.register" satisfies MethodName;

let daemon: DevDaemon | undefined;
const clients: DaemonClient[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await daemon?.dispose();
  daemon = undefined;
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

/** A registration request from the protocol sample, with these params. */
function registerRequest({
  startupCwd,
  agentDir,
}: {
  readonly startupCwd: string;
  readonly agentDir: string;
}) {
  const sample = requestMessage({ method, requestId: 0 });
  return { ...sample, params: { ...sample.params, startupCwd, agentDir } };
}

/** Register through the handler in this process; return the stored session. */
async function registerInProcess({
  agentDir,
}: {
  readonly agentDir: ({ home }: { readonly home: string }) => string;
}) {
  const { connection, registry, audit, stateRoot } =
    await inProcessAdapterConnection({ directories });
  const home = connection.services.home;
  const response = registerSession({
    request: registerRequest({
      startupCwd: stateRoot,
      agentDir: agentDir({ home }),
    }),
    connection,
  });
  audit.close();
  expect(response).toMatchObject({ ok: true });
  const session = registry.sessionOfProcess({
    process: connection.peer.identity,
  });
  if (session === undefined) throw new Error("No session was registered");
  return { session, home };
}

/** The agent directory the daemon derives for the sample's harness. */
const derivedAgentDir = ({ home }: { readonly home: string }) =>
  agentDirectoryFor({
    harness: requestMessage({ method, requestId: 0 }).params.harness,
    home,
  });

describe("a reported agent directory on session.register", () => {
  it("registers through the daemon process", async () => {
    daemon = await startDevDaemon();
    const { client } = await handshake({
      socketPath: daemon.requestSocket,
      role: "adapter",
    });
    clients.push(client);
    client.send({
      message: registerRequest({
        startupCwd: daemon.stateRoot,
        agentDir: path.join(daemon.stateRoot, "client-agent"),
      }),
    });

    const response = parseMessage({
      direction: "fromDaemon",
      role: "adapter",
      unverifiedMessage: await client.nextFrame(),
      outstandingRequests: new Map<number, typeof method>([[0, method]]),
    });

    expect(response).toMatchObject({
      ok: true,
      result: { root: daemon.stateRoot, parentSessionId: null },
    });
  });

  // Current behaviour, pinned: an unresolvable directory is refused as an
  // `internal_error`, not a dedicated code (deferred). What matters is that
  // no session is registered: the audit log has no `session.registered`
  // record.
  it("refuses an unresolvable one and registers no session", async () => {
    daemon = await startDevDaemon();
    const loop = path.join(daemon.stateRoot, "agent-loop");
    fs.symlinkSync(loop, loop);
    const { client } = await handshake({
      socketPath: daemon.requestSocket,
      role: "adapter",
    });
    clients.push(client);
    client.send({
      message: registerRequest({
        startupCwd: daemon.stateRoot,
        agentDir: loop,
      }),
    });
    const refused = parseMessage({
      direction: "fromDaemon",
      role: "adapter",
      unverifiedMessage: await client.nextFrame(),
      outstandingRequests: new Map<number, typeof method>([[0, method]]),
    });
    expect(refused).toMatchObject({
      type: "error",
      requestId: 0,
      error: { code: "internal_error" },
    });
    const audit = readAuditLog({
      directory: guardLayoutFor({ stateRoot: daemon.stateRoot }).auditDirectory,
    });
    expect(audit.problems).toEqual([]);
    expect(
      audit.records.filter((record) => record.kind === "session.registered"),
    ).toEqual([]);
  });

  it("is kept as a deny-only input beside the derived agent directory", async () => {
    const { session, home } = await registerInProcess({
      agentDir: ({ home: clientHome }) => path.join(clientHome, "client-agent"),
    });

    expect(session.runtimeInputs).toMatchObject({
      agentDir: derivedAgentDir({ home }),
      reportedAgentDirs: [path.join(home, "client-agent")],
    });
  });

  it("adds nothing when it is the derived agent directory", async () => {
    const { session, home } = await registerInProcess({
      agentDir: derivedAgentDir,
    });

    expect(session.runtimeInputs).toMatchObject({
      agentDir: derivedAgentDir({ home }),
      reportedAgentDirs: [],
    });
  });
});
