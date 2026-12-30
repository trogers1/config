import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  reservedSessionViewBytes,
  sessionViewAllowanceBytes,
} from "../daemon/limits";
import { initialPostureRevision } from "../daemon/sessions";
import {
  parseMessage,
  type MethodErrorCode,
  type MethodName,
  type RequestMessage,
} from "../modules/protocol.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import { handshake, rawFrame, type DaemonClient } from "./support/daemonClient";
import {
  configArguments,
  importSource,
  launchDaemon,
  startDevDaemon,
  teamPolicySource,
  teamProfile,
  type DevDaemon,
} from "./support/devDaemon";
import { requestMessage, sessionView } from "./support/protocolSamples";
import {
  startSessionProcessTree,
  type SessionProcessTree,
} from "./support/sessionProcess";

// D18, D30: `session.register` through the real daemon process, real sockets
// and a real store on disk. Test doubles: none. The profile source is written
// through the daemon's own store implementation, opened on the same state
// root, which is how an operator's import reaches the store.

const method = "session.register" satisfies MethodName;
/** The catalog's default, which the team source also names. */
const { defaultProfile } = builtinPolicyConfig({
  runtime: piRuntimeInputs({}),
});

let daemon: DevDaemon;
const clients: DaemonClient[] = [];
const directories: string[] = [];
const trees: SessionProcessTree[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  for (const tree of trees.splice(0)) tree.dispose();
  await daemon.dispose();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function projectDirectory(): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  directories.push(directory);
  return directory;
}

async function adapter({
  socketPath = daemon.requestSocket,
}: { readonly socketPath?: string } = {}): Promise<DaemonClient> {
  const { client, reply } = await handshake({ socketPath, role: "adapter" });
  clients.push(client);
  expect(reply.type).toBe("welcome");
  return client;
}

function registerRequest({
  requestId,
  startupCwd,
  harness,
}: {
  readonly requestId: number;
  readonly startupCwd: string;
  readonly harness?: string;
}): RequestMessage<typeof method> {
  const sample = requestMessage({ method, requestId });
  return {
    ...sample,
    params: {
      ...sample.params,
      startupCwd,
      ...(harness === undefined ? {} : { harness }),
    },
  };
}

/** Register and return the response, parsed under the protocol's own rules. */
async function register({
  client,
  requestId = 0,
  startupCwd,
  harness,
}: {
  readonly client: DaemonClient;
  readonly requestId?: number;
  readonly startupCwd: string;
  readonly harness?: string;
}) {
  client.send({
    message: registerRequest({ requestId, startupCwd, harness }),
  });
  return parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await client.nextFrame(),
    outstandingRequests: new Map<number, typeof method>([[requestId, method]]),
  });
}

/**
 * Register from a different process than this one. A process has one session
 * (D30), so a second session in these tests comes from a real second process.
 */
async function registerFromAnotherProcess({
  startupCwd,
}: {
  readonly startupCwd: string;
}) {
  const tree = startSessionProcessTree({ socketPath: daemon.requestSocket });
  trees.push(tree);
  return parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await tree.register({ path: [], startupCwd }),
    outstandingRequests: new Map<number, typeof method>([[0, method]]),
  });
}

function expectFailure({
  response,
  code,
}: {
  readonly response: Awaited<ReturnType<typeof register>>;
  readonly code: MethodErrorCode<typeof method>;
}) {
  expect(response).toMatchObject({ ok: false, error: { code } });
}

describe("session.register", () => {
  it("registers a session at the real path of a symlinked startupCwd", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const link = path.join(project, "link");
    fs.mkdirSync(path.join(project, "real"));
    fs.symlinkSync(path.join(project, "real"), link);
    const response = await register({
      client: await adapter(),
      startupCwd: link,
    });
    expect(response).toMatchObject({
      ok: true,
      result: {
        root: path.join(project, "real"),
        parentSessionId: null,
        profile: defaultProfile,
        posture: null,
        revisions: { posture: initialPostureRevision },
      },
    });
  });

  it("gives each session its own id", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const first = await register({
      client: await adapter(),
      startupCwd: project,
    });
    const second = await registerFromAnotherProcess({ startupCwd: project });
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: true });
    // The second process is a child of this one, so its parent differs
    // too; the ids differ regardless.
    expect(second).not.toEqual(first);
  });

  it("selects the profile whose directory glob contains the root", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    importSource({
      stateRoot: daemon.stateRoot,
      source: teamPolicySource({ directory: project }),
    });
    const inside = path.join(project, "src");
    fs.mkdirSync(inside);
    // First, while this process has no session: a session started from it
    // afterwards would be its child and take its profile (D30).
    const unmatched = await registerFromAnotherProcess({
      startupCwd: projectDirectory(),
    });
    expect(unmatched).toMatchObject({
      ok: true,
      result: { profile: defaultProfile },
    });
    const matched = await register({
      client: await adapter(),
      startupCwd: inside,
    });
    expect(matched).toMatchObject({
      ok: true,
      result: { profile: teamProfile },
    });
  });

  it("refuses a nonexistent path and a file as session_root_invalid", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const file = path.join(project, "file.txt");
    fs.writeFileSync(file, "");
    for (const startupCwd of [path.join(project, "missing"), file]) {
      expectFailure({
        response: await register({
          client: await adapter(),
          startupCwd,
        }),
        code: "session_root_invalid",
      });
    }
  });

  it("refuses a symlink loop as session_root_invalid", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const first = path.join(project, "first");
    const second = path.join(project, "second");
    fs.symlinkSync(second, first);
    fs.symlinkSync(first, second);
    expectFailure({
      response: await register({
        client: await adapter(),
        startupCwd: first,
      }),
      code: "session_root_invalid",
    });
  });

  // A root of control characters, each escaped to six bytes in JSON, so its
  // view outgrows the allowance while the path stays within the OS limits.
  // A long or non-ASCII root alone cannot: the OS caps a path below
  // `maxStartupCwdLength` bytes, and JSON keeps non-ASCII as UTF-8.
  it("refuses a root whose view would outgrow a session's snapshot allowance as session_root_invalid, and creates no session", async () => {
    daemon = await startDevDaemon();
    // Under the 255-byte limit on one path component.
    const nameBytes = 250;
    const component = "\u0001".repeat(nameBytes);
    const root = path.join(projectDirectory(), component, component, component);
    fs.mkdirSync(root, { recursive: true });
    expect(Buffer.byteLength(JSON.stringify(root))).toBeGreaterThan(
      sessionViewAllowanceBytes,
    );
    expectFailure({
      response: await register({ client: await adapter(), startupCwd: root }),
      code: "session_root_invalid",
    });
    expect(
      await register({
        client: await adapter(),
        startupCwd: projectDirectory(),
      }),
    ).toMatchObject({ ok: true, result: { parentSessionId: null } });
  });

  // A root session's profile follows the store, so registration reserves
  // the longest profile name: this root fits the allowance with the
  // session's own profile, by about a thousand bytes, but not with that.
  it("refuses a root whose view leaves no room for the longest profile name as session_root_invalid", async () => {
    daemon = await startDevDaemon();
    // Two components of these, each escaped to six bytes: about 1.6 KiB.
    const componentCharacters = 135;
    const component = "\u0001".repeat(componentCharacters);
    const root = path.join(projectDirectory(), component, component);
    fs.mkdirSync(root, { recursive: true });
    const view = { ...sessionView, root };
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThan(
      sessionViewAllowanceBytes,
    );
    expect(reservedSessionViewBytes({ view })).toBeGreaterThan(
      sessionViewAllowanceBytes,
    );
    expectFailure({
      response: await register({ client: await adapter(), startupCwd: root }),
      code: "session_root_invalid",
    });
  });

  it("refuses a path it may not search as session_root_invalid", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const sealed = path.join(project, "sealed");
    const inside = path.join(sealed, "inside");
    fs.mkdirSync(inside, { recursive: true });
    fs.chmodSync(sealed, 0);
    try {
      expectFailure({
        response: await register({
          client: await adapter(),
          startupCwd: inside,
        }),
        code: "session_root_invalid",
      });
    } finally {
      // So the afterEach cleanup can remove it.
      fs.chmodSync(sealed, 0o700);
    }
  });

  it("refuses an unknown harness as harness_unsupported", async () => {
    daemon = await startDevDaemon();
    expectFailure({
      response: await register({
        client: await adapter(),
        startupCwd: projectDirectory(),
        harness: "no-such-harness",
      }),
      code: "harness_unsupported",
    });
  });

  it("answers store_unavailable once the source is edited outside Guard", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const client = await adapter();
    // The daemon is already running: the edit lands after it started.
    fs.writeFileSync(
      guardLayoutFor({ stateRoot: daemon.stateRoot }).profilesFile,
      teamPolicySource({ directory: project }),
    );
    expectFailure({
      response: await register({ client, startupCwd: project }),
      code: "store_unavailable",
    });
  });

  it("refuses a second registration on one connection", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const client = await adapter();
    expect(await register({ client, startupCwd: project })).toMatchObject({
      ok: true,
    });
    expectFailure({
      response: await register({ client, requestId: 1, startupCwd: project }),
      code: "session_already_registered",
    });
  });

  it("closes the connection on a relative startupCwd", async () => {
    daemon = await startDevDaemon();
    const client = await adapter();
    client.sendRaw({
      bytes: rawFrame({
        body: Buffer.from(
          JSON.stringify({
            ...registerRequest({ requestId: 0, startupCwd: "/" }),
            params: { harness: "pi", harnessVersion: "1", startupCwd: "src" },
          }),
        ),
      }),
    });
    expect(await client.nextFrame()).toMatchObject({
      type: "error",
      error: { code: "invalid_message" },
    });
    await client.closed;
  });

  it("starts a restarted daemon with a new epoch and no sessions", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const first = await register({
      client: await adapter(),
      startupCwd: project,
    });
    const { epoch, stateRoot, configPath } = daemon;
    await daemon.stop();
    const relaunched = launchDaemon({
      args: configArguments({ configPath }),
      stateRoot,
    });
    const ready = await relaunched.ready();
    try {
      expect(ready.epoch).not.toBe(epoch);
      // The old connection is gone with the old daemon, and a new connection
      // may register again: the registry is memory only.
      const second = await register({
        client: await adapter({ socketPath: ready.requestSocket }),
        startupCwd: project,
      });
      expect(second).toMatchObject({ ok: true });
      expect(second).not.toEqual(first);
    } finally {
      for (const client of clients.splice(0)) client.destroy();
      await relaunched.stop();
    }
  });
});

describe("session.register posture (D14)", () => {
  /** Register asking for `posture`, parsed under the protocol's own rules. */
  async function registerWithPosture({
    client,
    requestId = 0,
    posture,
  }: {
    readonly client: DaemonClient;
    readonly requestId?: number;
    readonly posture: RequestMessage<typeof method>["params"]["posture"];
  }) {
    const request = registerRequest({
      requestId,
      startupCwd: projectDirectory(),
    });
    client.send({
      message: { ...request, params: { ...request.params, posture } },
    });
    return parseMessage({
      direction: "fromDaemon",
      role: "adapter",
      unverifiedMessage: await client.nextFrame(),
      outstandingRequests: new Map<number, typeof method>([
        [requestId, method],
      ]),
    });
  }

  it.each([
    { requested: "deny", posture: "deny" },
    { requested: "off", posture: null },
  ] as const)(
    "registers a requested $requested posture as $posture",
    async ({ requested, posture }) => {
      daemon = await startDevDaemon();
      const response = await registerWithPosture({
        client: await adapter(),
        posture: requested,
      });
      expect(response).toMatchObject({ ok: true, result: { posture } });
    },
  );

  it("refuses allow as posture_not_permitted and creates no session", async () => {
    daemon = await startDevDaemon();
    const client = await adapter();
    expectFailure({
      response: await registerWithPosture({ client, posture: "allow" }),
      code: "posture_not_permitted",
    });
    // A session for this process would refuse this as
    // session_already_registered.
    expect(
      await registerWithPosture({ client, requestId: 1, posture: "deny" }),
    ).toMatchObject({ ok: true, result: { posture: "deny" } });
  });
});
