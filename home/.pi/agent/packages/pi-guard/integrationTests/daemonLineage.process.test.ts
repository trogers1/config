import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog } from "../daemon/auditLog";
import { registerSession } from "../daemon/registerSession";
import { parseOrThrow } from "../modules/policyHelpers";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import {
  parseMessage,
  protocolMethods,
  type MethodName,
  type MethodResult,
} from "../modules/protocol.lib";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { eventually } from "./support/eventually";
import {
  importSource,
  startDevDaemon,
  teamPolicySource,
  teamProfile,
  type DevDaemon,
} from "./support/devDaemon";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { requestMessage } from "./support/protocolSamples";
import {
  spawnVias,
  startSessionProcessTree,
  type ProcessPath,
  type SessionProcessTree,
} from "./support/sessionProcess";

// D30: a session's parent comes from the kernel's process ancestry. The trees
// are real processes (see support/sessionProcess.ts) connecting to a real dev
// daemon. One test substitutes the ancestry walk, for `lineage_unavailable`:
// the kernel races that make a real walk throw (an ancestor exiting or its pid
// being reused mid-walk) cannot be produced on demand. The real walk stays
// covered by every tree test, and the substitute is narrow: the handler,
// registry and store around it are real. What it does not show is that the
// real addon's failures take that path; peerIdentity.process.test.ts covers
// the addon's own errors.

const method = "session.register" satisfies MethodName;
const root: ProcessPath = [];

let daemon: DevDaemon | undefined;

function running(): DevDaemon {
  if (daemon === undefined) throw new Error("No daemon is running");
  return daemon;
}
const trees: SessionProcessTree[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const tree of trees.splice(0)) tree.dispose();
  await daemon?.dispose();
  daemon = undefined;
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

function newTree(): SessionProcessTree {
  const tree = startSessionProcessTree({ socketPath: running().requestSocket });
  trees.push(tree);
  return tree;
}

type Registered = MethodResult<typeof method>;

const registeredSchema = protocolMethods[method].result;

/** Register a process and return the successful result, parsed as the protocol does. */
async function registerAt({
  tree,
  at,
  startupCwd,
  posture,
}: {
  readonly tree: SessionProcessTree;
  readonly at: ProcessPath;
  readonly startupCwd: string;
  readonly posture?: Parameters<SessionProcessTree["register"]>[0]["posture"];
}): Promise<Registered> {
  const response = parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await tree.register({ path: at, startupCwd, posture }),
    outstandingRequests: new Map<number, typeof method>([[0, method]]),
  });
  if (response.type !== "response" || !response.ok)
    throw new Error(`Registration failed: ${JSON.stringify(response)}`);
  return parseOrThrow({
    unverifiedData: response.result,
    schema: registeredSchema,
    message: "a session.register result",
  });
}

async function spawnAt({
  tree,
  at,
  via,
}: {
  readonly tree: SessionProcessTree;
  readonly at: ProcessPath;
  readonly via: (typeof spawnVias)[keyof typeof spawnVias];
}): Promise<ProcessPath> {
  return [...at, await tree.spawnChild({ path: at, via })];
}

describe("session lineage", () => {
  it("makes a direct child's session a child of its parent's", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const tree = newTree();
    const parent = await registerAt({ tree, at: root, startupCwd: project });
    expect(parent.parentSessionId).toBeNull();
    const child = await spawnAt({ tree, at: root, via: spawnVias.direct });
    const registered = await registerAt({
      tree,
      at: child,
      startupCwd: project,
    });
    expect(registered.parentSessionId).toBe(parent.sessionId);
  });

  it("finds the parent through an intermediate shell", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const tree = newTree();
    const parent = await registerAt({ tree, at: root, startupCwd: project });
    const child = await spawnAt({ tree, at: root, via: spawnVias.shell });
    const registered = await registerAt({
      tree,
      at: child,
      startupCwd: project,
    });
    expect(registered.parentSessionId).toBe(parent.sessionId);
  });

  it("makes a grandchild a child of its nearest registered ancestor", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const tree = newTree();
    const grandparent = await registerAt({
      tree,
      at: root,
      startupCwd: project,
    });
    const child = await spawnAt({ tree, at: root, via: spawnVias.direct });
    // The middle process has no session yet: the walk passes through it.
    const grandchild = await spawnAt({ tree, at: child, via: spawnVias.shell });
    const first = await registerAt({
      tree,
      at: grandchild,
      startupCwd: project,
    });
    expect(first.parentSessionId).toBe(grandparent.sessionId);
  });

  it("makes the nearest session the parent once the middle process registers", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const tree = newTree();
    await registerAt({ tree, at: root, startupCwd: project });
    const child = await spawnAt({ tree, at: root, via: spawnVias.direct });
    const middle = await registerAt({ tree, at: child, startupCwd: project });
    const grandchild = await spawnAt({
      tree,
      at: child,
      via: spawnVias.direct,
    });
    const registered = await registerAt({
      tree,
      at: grandchild,
      startupCwd: project,
    });
    expect(registered.parentSessionId).toBe(middle.sessionId);
  });

  it("registers a child top-level once its parent's session has ended", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const tree = newTree();
    await registerAt({ tree, at: root, startupCwd: project });
    const child = await spawnAt({ tree, at: root, via: spawnVias.direct });
    tree.disconnect({ path: root });
    // The daemon notices the close asynchronously. A child that registers
    // too early is still a child, so end its session and try again.
    const registered = await eventually({
      description: "the parent's session to end",
      probe: async () => {
        const result = await registerAt({
          tree,
          at: child,
          startupCwd: project,
        }).catch(() => undefined);
        if (result?.parentSessionId === null) return result;
        tree.disconnect({ path: child });
        return undefined;
      },
    });
    expect(registered.parentSessionId).toBeNull();
  });

  it("keeps two unrelated trees apart", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const first = newTree();
    const second = newTree();
    const firstParent = await registerAt({
      tree: first,
      at: root,
      startupCwd: project,
    });
    const secondParent = await registerAt({
      tree: second,
      at: root,
      startupCwd: project,
    });
    const firstChild = await spawnAt({
      tree: first,
      at: root,
      via: spawnVias.direct,
    });
    const secondChild = await spawnAt({
      tree: second,
      at: root,
      via: spawnVias.direct,
    });
    const firstResult = await registerAt({
      tree: first,
      at: firstChild,
      startupCwd: project,
    });
    const secondResult = await registerAt({
      tree: second,
      at: secondChild,
      startupCwd: project,
    });
    expect(firstResult.parentSessionId).toBe(firstParent.sessionId);
    expect(secondResult.parentSessionId).toBe(secondParent.sessionId);
    expect(secondParent.parentSessionId).toBeNull();
  });

  it("gives a child its parent's profile even where a directory glob picks another", async () => {
    daemon = await startDevDaemon();
    const teamDirectory = projectDirectory();
    const elsewhere = projectDirectory();
    importSource({
      stateRoot: running().stateRoot,
      source: teamPolicySource({ directory: teamDirectory }),
    });
    const tree = newTree();
    const parent = await registerAt({ tree, at: root, startupCwd: elsewhere });
    expect(parent.profile).not.toBe(teamProfile);
    const child = await spawnAt({ tree, at: root, via: spawnVias.direct });
    // On its own, this root would select the team profile.
    const registered = await registerAt({
      tree,
      at: child,
      startupCwd: teamDirectory,
    });
    expect(registered.profile).toBe(parent.profile);
  });

  it("refuses a child whose parent's profile the store no longer defines", async () => {
    daemon = await startDevDaemon();
    const teamDirectory = projectDirectory();
    const { stateRoot } = running();
    importSource({
      stateRoot,
      source: teamPolicySource({ directory: teamDirectory }),
    });
    const tree = newTree();
    const parent = await registerAt({
      tree,
      at: root,
      startupCwd: teamDirectory,
    });
    expect(parent.profile).toBe(teamProfile);
    const { defaultProfile } = builtinPolicyConfig({
      runtime: piRuntimeInputs({}),
    });
    importSource({
      stateRoot,
      source: JSON.stringify({ defaultProfile, profiles: {} }),
    });
    const child = await spawnAt({ tree, at: root, via: spawnVias.direct });

    const response = parseMessage({
      direction: "fromDaemon",
      role: "adapter",
      unverifiedMessage: await tree.register({
        path: child,
        startupCwd: teamDirectory,
      }),
      outstandingRequests: new Map<number, typeof method>([[0, method]]),
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: "store_unavailable" },
    });
  });

  it("refuses a second session from the same process", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const tree = newTree();
    await registerAt({ tree, at: root, startupCwd: project });
    const second = parseMessage({
      direction: "fromDaemon",
      role: "adapter",
      unverifiedMessage: await tree.register({
        path: root,
        startupCwd: project,
      }),
      outstandingRequests: new Map<number, typeof method>([[0, method]]),
    });
    expect(second).toMatchObject({
      ok: false,
      error: { code: "session_already_registered" },
    });
  });

  // RESIDUAL (D30): a descendant whose parent has exited is reparented to
  // launchd, so no live session is among its ancestors and it registers as
  // top-level. A cooperative agent does not do this; a hostile one can. This
  // test pins the behavior so a change to it is deliberate.
  it("registers a reparented descendant as top-level (known residual)", async () => {
    daemon = await startDevDaemon();
    const project = projectDirectory();
    const tree = newTree();
    await registerAt({ tree, at: root, startupCwd: project });
    const orphan = await spawnAt({ tree, at: root, via: spawnVias.orphan });
    const registered = await registerAt({
      tree,
      at: orphan,
      startupCwd: project,
    });
    expect(registered.parentSessionId).toBeNull();
  });
});

// D14 (P-2): a child gets the stricter of its parent's and its requested
// posture, so a child never loosens its parent.
describe("session lineage posture", () => {
  it.each([
    { parentPosture: "deny", childPosture: "off", effective: "deny" },
    { parentPosture: "off", childPosture: "deny", effective: "deny" },
    { parentPosture: "deny", childPosture: undefined, effective: "deny" },
  ] as const)(
    "gives a child of a $parentPosture parent that asks for $childPosture the $effective posture",
    async ({ parentPosture, childPosture, effective }) => {
      daemon = await startDevDaemon();
      const project = projectDirectory();
      const tree = newTree();
      const parent = await registerAt({
        tree,
        at: root,
        startupCwd: project,
        posture: parentPosture,
      });
      const child = await spawnAt({ tree, at: root, via: spawnVias.direct });
      const registered = await registerAt({
        tree,
        at: child,
        startupCwd: project,
        posture: childPosture,
      });
      expect(registered).toMatchObject({
        parentSessionId: parent.sessionId,
        posture: effective,
      });
    },
  );
});

describe("lineage_unavailable", () => {
  it("refuses registration and registers nothing when the ancestry cannot be read", async () => {
    const { connection, registry, audit, layout, stateRoot } =
      await inProcessAdapterConnection({ directories });
    const sample = requestMessage({ method, requestId: 0 });
    const response = registerSession({
      request: {
        ...sample,
        params: { ...sample.params, startupCwd: stateRoot },
      },
      connection,
      ancestry: () => {
        throw new Error("the ancestor vanished");
      },
    });
    expect(response).toMatchObject({
      ok: false,
      error: { code: "lineage_unavailable" },
    });
    expect(
      registry.sessionOfProcess({ process: connection.peer.identity }),
    ).toBeUndefined();
    audit.close();
    // Only the log's own end marker: the refused registration recorded nothing.
    expect(
      readAuditLog({ directory: layout.auditDirectory }).records.map(
        ({ kind }) => kind,
      ),
    ).toEqual(["audit.closed"]);
  });
});
