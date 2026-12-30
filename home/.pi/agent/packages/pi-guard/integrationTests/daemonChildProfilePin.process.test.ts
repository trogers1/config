import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type GuardStoreFailureCode } from "../daemon/guardStore";
import { parentProfileUnavailableReasons } from "../daemon/registerSession";
import { missingProfileMessage } from "../modules/engine.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import { type RequestMessage } from "../modules/protocol.lib";
import {
  importSource,
  startTestDaemon,
  teamProfile,
} from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";
import {
  spawnVias,
  startSessionProcessTree,
  type ProcessPath,
  type SessionProcessTree,
} from "./support/sessionProcess";

// D30: a child session inherits the profile its parent is under when the
// child registers, not the one its own root would select, and keeps it when
// the engine re-selects: after a store import, and after the store fails and
// recovers. A root session follows the store. Real daemon process, real
// session process tree, real store. Test doubles: none.

const parentProfile = "parent";
/** A command the parent's profile denies and the team's allows. */
const probeCommand = "probe-team run";
const { defaultProfile } = builtinPolicyConfig({
  runtime: piRuntimeInputs({}),
});
const sourceChanged = "source_changed" satisfies GuardStoreFailureCode;
/**
 * Each test starts a daemon and two or three session processes, each a
 * `node --import tsx` process that transpiles on start, and makes several
 * calls and store imports: about 8 s alone, past the default 30 s when the
 * daemon suites run in parallel.
 */
const slowTestTimeoutMs = 120_000;

const trees: SessionProcessTree[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const tree of trees.splice(0)) tree.dispose();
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

/**
 * Profiles that select `parent` in one directory and `team` in another;
 * without `parent` once it is `removed`.
 */
function profilesSource({
  parentDirectory,
  teamDirectory,
  revisionNote,
  removed = false,
}: {
  readonly parentDirectory: string;
  readonly teamDirectory: string;
  /** Changes the source, so an import makes a new revision. */
  readonly revisionNote: string;
  readonly removed?: boolean;
}): string {
  const profile = ({
    directory,
    decision,
  }: {
    readonly directory: string;
    readonly decision: "allow" | "deny";
  }) => ({
    description: `Decides the probe: ${decision} (${revisionNote})`,
    extends: [defaultProfile],
    directoryGlobs: [directory],
    tools: { bash: [{ pattern: "probe-team *", decision }] },
  });
  return JSON.stringify({
    defaultProfile,
    profiles: {
      ...(!removed && {
        [parentProfile]: profile({
          directory: parentDirectory,
          decision: "deny",
        }),
      }),
      [teamProfile]: profile({ directory: teamDirectory, decision: "allow" }),
    },
  });
}

/** What the child's session reports and how it decides the probe. */
async function childView({
  tree,
  child,
  callId,
}: {
  readonly tree: SessionProcessTree;
  readonly child: ProcessPath;
  readonly callId: string;
}) {
  const call: RequestMessage<"call.request"> = {
    ...requestMessage({ method: "call.request", requestId: 1 }),
    params: {
      callId,
      operation: { kind: "shell", command: probeCommand },
      owner: "guard",
    },
  };
  const decision = await tree.request({ path: child, message: call });
  const status = await tree.request({
    path: child,
    message: requestMessage({ method: "session.status", requestId: 2 }),
  });
  return { decision, status };
}

const namingParentProfile: unknown = expect.stringContaining(parentProfile);
/** The child's view while it is decided under the parent's profile. */
const underParentProfile = {
  decision: { ok: true, result: { decision: "deny" } },
  status: { ok: true, result: { statusLine: namingParentProfile } },
};

/** A session under the parent profile, and its child, whose root selects team. */
async function childOfParentProfile() {
  const target = await startTestDaemon();
  const parentDirectory = projectDirectory();
  const teamDirectory = projectDirectory();
  const sourceFor = (
    options: Omit<
      Parameters<typeof profilesSource>[0],
      "parentDirectory" | "teamDirectory"
    >,
  ) => profilesSource({ parentDirectory, teamDirectory, ...options });
  importSource({
    stateRoot: target.stateRoot,
    source: sourceFor({ revisionNote: "first" }),
  });
  const tree = startSessionProcessTree({ socketPath: target.requestSocket });
  trees.push(tree);
  expect(
    await tree.register({ path: [], startupCwd: parentDirectory }),
  ).toMatchObject({ ok: true, result: { profile: parentProfile } });
  const child = [await tree.spawnChild({ path: [], via: spawnVias.direct })];
  // On its own, the child's root would select the team profile.
  expect(
    await tree.register({ path: child, startupCwd: teamDirectory }),
  ).toMatchObject({ ok: true, result: { profile: parentProfile } });
  expect(await childView({ tree, child, callId: "c1" })).toMatchObject(
    underParentProfile,
  );
  return { target, tree, child, sourceFor, teamDirectory };
}

describe("a child session's inherited profile", () => {
  it(
    "survives a store import",
    async () => {
      const { target, tree, child, sourceFor } = await childOfParentProfile();

      importSource({
        stateRoot: target.stateRoot,
        source: sourceFor({ revisionNote: "second" }),
      });

      expect(await childView({ tree, child, callId: "c2" })).toMatchObject(
        underParentProfile,
      );
    },
    slowTestTimeoutMs,
  );

  it(
    "survives a store failure and recovery",
    async () => {
      const { target, tree, child } = await childOfParentProfile();
      const { profilesFile } = guardLayoutFor({ stateRoot: target.stateRoot });
      const committed = fs.readFileSync(profilesFile);
      fs.appendFileSync(profilesFile, "\n");
      const namingStoreFailure: unknown =
        expect.stringContaining(sourceChanged);
      expect(await childView({ tree, child, callId: "c3" })).toMatchObject({
        decision: {
          ok: true,
          result: { decision: "deny", message: namingStoreFailure },
        },
      });
      fs.writeFileSync(profilesFile, committed);
      expect(await childView({ tree, child, callId: "c4" })).toMatchObject(
        underParentProfile,
      );
    },
    slowTestTimeoutMs,
  );

  it(
    "blocks the child once the store no longer defines its profile, and decides it under that profile once the store defines it again",
    async () => {
      const { target, tree, child, sourceFor } = await childOfParentProfile();

      importSource({
        stateRoot: target.stateRoot,
        source: sourceFor({ revisionNote: "second", removed: true }),
      });

      const namingGoneProfile: unknown = expect.stringContaining(
        missingProfileMessage({ profile: parentProfile }),
      );
      const blocked = {
        decision: {
          ok: true,
          result: { decision: "deny", message: namingGoneProfile },
        },
      };
      // Every later call stays blocked, not only the first after the import,
      // and the session reports neither profile it could have fallen back to.
      for (const callId of ["c2", "c3", "c4"]) {
        const view = await childView({ tree, child, callId });
        expect(view).toMatchObject(blocked);
        expect(view.status).toMatchObject({ ok: true });
        const status = JSON.stringify(view.status);
        expect(status).not.toContain(teamProfile);
        expect(status).not.toContain(defaultProfile);
      }

      // Once the store defines it again, the child is decided under it.
      importSource({
        stateRoot: target.stateRoot,
        source: sourceFor({ revisionNote: "third" }),
      });
      expect(await childView({ tree, child, callId: "c5" })).toMatchObject(
        underParentProfile,
      );
    },
    slowTestTimeoutMs,
  );

  it(
    "is inherited by a grandchild, which keeps it through a store import",
    async () => {
      const { target, tree, child, sourceFor, teamDirectory } =
        await childOfParentProfile();
      const grandchild = [
        ...child,
        await tree.spawnChild({ path: child, via: spawnVias.direct }),
      ];
      // Its own root would select team, as the child's would.
      expect(
        await tree.register({
          path: grandchild,
          startupCwd: teamDirectory,
        }),
      ).toMatchObject({ ok: true, result: { profile: parentProfile } });
      expect(
        await childView({ tree, child: grandchild, callId: "g1" }),
      ).toMatchObject(underParentProfile);

      importSource({
        stateRoot: target.stateRoot,
        source: sourceFor({ revisionNote: "second" }),
      });

      expect(
        await childView({ tree, child: grandchild, callId: "g2" }),
      ).toMatchObject(underParentProfile);
    },
    slowTestTimeoutMs,
  );
});

const namingTeamProfile: unknown = expect.stringContaining(teamProfile);
/** A session's view while it is decided under the team profile. */
const underTeamProfile = {
  decision: { ok: true, result: { decision: "allow" } },
  status: { ok: true, result: { statusLine: namingTeamProfile } },
};

/** A root session under `parent` in its own directory; `elsewhere` selects team. */
async function rootUnderParentProfile() {
  const target = await startTestDaemon();
  const rootDirectory = projectDirectory();
  const elsewhere = projectDirectory();
  importSource({
    stateRoot: target.stateRoot,
    source: profilesSource({
      parentDirectory: rootDirectory,
      teamDirectory: elsewhere,
      revisionNote: "first",
    }),
  });
  const tree = startSessionProcessTree({ socketPath: target.requestSocket });
  trees.push(tree);
  expect(
    await tree.register({ path: [], startupCwd: rootDirectory }),
  ).toMatchObject({ ok: true, result: { profile: parentProfile } });
  return { target, tree, rootDirectory, elsewhere };
}

/** A store import that maps `parent` to `elsewhere` and team to the root's. */
function swapDirectories({
  target,
  rootDirectory,
  elsewhere,
  revisionNote,
}: Awaited<ReturnType<typeof rootUnderParentProfile>> & {
  readonly revisionNote: string;
}): void {
  importSource({
    stateRoot: target.stateRoot,
    source: profilesSource({
      parentDirectory: elsewhere,
      teamDirectory: rootDirectory,
      revisionNote,
    }),
  });
}

describe("a root session's profile", () => {
  it(
    "follows a store import, and a child registered afterwards inherits it and keeps it",
    async () => {
      const started = await rootUnderParentProfile();
      const { tree, elsewhere } = started;
      swapDirectories({ ...started, revisionNote: "second" });
      // The root re-selects by its directory, as registration would now.
      expect(await childView({ tree, child: [], callId: "r1" })).toMatchObject(
        underTeamProfile,
      );

      // The child's own directory, and the root's registration, say parent.
      const child = [
        await tree.spawnChild({ path: [], via: spawnVias.direct }),
      ];
      expect(
        await tree.register({ path: child, startupCwd: elsewhere }),
      ).toMatchObject({ ok: true, result: { profile: teamProfile } });
      expect(await childView({ tree, child, callId: "c1" })).toMatchObject(
        underTeamProfile,
      );

      // An unpinned session would re-select parent by its directory here.
      swapDirectories({ ...started, revisionNote: "third" });
      expect(await childView({ tree, child, callId: "c2" })).toMatchObject(
        underTeamProfile,
      );
    },
    slowTestTimeoutMs,
  );

  it(
    "is not inherited while the root's configuration is invalid",
    async () => {
      const { target, tree, elsewhere } = await rootUnderParentProfile();
      const { profilesFile } = guardLayoutFor({ stateRoot: target.stateRoot });
      const committed = fs.readFileSync(profilesFile);
      fs.appendFileSync(profilesFile, "\n");
      const namingStoreFailure: unknown =
        expect.stringContaining(sourceChanged);
      expect(await childView({ tree, child: [], callId: "r1" })).toMatchObject({
        decision: {
          ok: true,
          result: { decision: "deny", message: namingStoreFailure },
        },
      });
      // The store recovers; the root's engine stays failed until its next call.
      fs.writeFileSync(profilesFile, committed);

      const child = [
        await tree.spawnChild({ path: [], via: spawnVias.direct }),
      ];
      const namingNoProfile: unknown = expect.stringContaining(
        parentProfileUnavailableReasons.invalid,
      );
      expect(
        await tree.register({ path: child, startupCwd: elsewhere }),
      ).toMatchObject({
        ok: false,
        error: { code: "store_unavailable", message: namingNoProfile },
      });
    },
    slowTestTimeoutMs,
  );

  it(
    "is not inherited before the root adopts a store change",
    async () => {
      const started = await rootUnderParentProfile();
      const { tree, elsewhere } = started;
      swapDirectories({ ...started, revisionNote: "second" });

      const early = [
        await tree.spawnChild({ path: [], via: spawnVias.direct }),
      ];
      const namingNotAdopted: unknown = expect.stringContaining(
        parentProfileUnavailableReasons.notAdopted,
      );
      expect(
        await tree.register({ path: early, startupCwd: elsewhere }),
      ).toMatchObject({
        ok: false,
        error: { code: "store_unavailable", message: namingNotAdopted },
      });
      // After the root's next call, a child inherits what the root adopted.
      expect(await childView({ tree, child: [], callId: "r1" })).toMatchObject(
        underTeamProfile,
      );
      const later = [
        await tree.spawnChild({ path: [], via: spawnVias.direct }),
      ];
      expect(
        await tree.register({ path: later, startupCwd: elsewhere }),
      ).toMatchObject({ ok: true, result: { profile: teamProfile } });
    },
    slowTestTimeoutMs,
  );
});
