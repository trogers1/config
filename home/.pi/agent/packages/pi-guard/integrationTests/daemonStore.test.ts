import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { permissionBits, privateFileMode } from "../daemon/durableFiles";
import {
  GuardStoreBackupMissingError,
  GuardStoreFailedError,
  GuardStorePathError,
  GuardStoreSourceTooLargeError,
  GuardStoreStateChangedError,
  openGuardStore,
  storeManifestSchema,
  storeManifestVersion,
  unsafeSourceSuffix,
  type GuardStoreFailureCode,
  type GuardStoreState,
} from "../daemon/guardStore";
import { defaultLimits } from "../daemon/limits";
import { PrivateFileError } from "../daemon/privateFile";
import { ensurePrivateDirectory } from "../daemon/runDirectory";
import {
  StateFileError,
  readStateFile,
  writeStateFile,
} from "../daemon/stateFiles";
import {
  ProfileConfigConflictError,
  ProfileConfigLoadError,
  ProfileSourceReplacedError,
  applyProfileAuthoringCommit,
  applyProfileRuleChanges,
  createProfileAuthoringDraft,
  editProfileDraft,
  profileSourceRevision,
} from "../modules/core.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { currentProfileConfigVersion } from "../modules/policyHelpers";
import { loadProfileConfig } from "../modules/profileConfig";
import { makeStateRoot } from "./support/devDaemon";
import { groupReadableMode } from "./support/fileModes";
import { plantFifo, refusedBeforeWriter } from "./support/fifo";
import { thrownBy } from "./support/thrownBy";

// D21, D22, D31: the daemon's profile store, on a real filesystem, with the
// core's real commit functions and the daemon's real durable writer. Nothing is
// substituted. Durability against power loss (APFS drive caches) is not
// observable here, and two daemons on one store are excluded by the live-socket
// refusal, not by the store.

const builder = "builder";
const importedSource = `// Team profiles, edited by hand
{
  "defaultProfile": "${builder}",
  "profiles": {
    // the profile the team builds with
    "${builder}": { "description": "Builds the project", "extends": ["builtin:default"] }
  }
}
`;
const otherSource = importedSource.replace("Builds the project", "Ships it");
const externalEdit = `${importedSource}// someone edited this outside Guard\n`;
const bashChange = {
  kind: "bash",
  pattern: "echo store-commit",
  decision: "allow",
} as const;
const code = {
  changed: "source_changed",
  missing: "source_missing",
  unmanaged: "source_unmanaged",
  unreadable: "source_unreadable",
  futureManifest: "manifest_future_version",
  invalidManifest: "manifest_invalid",
} as const satisfies Record<string, GuardStoreFailureCode>;
const runtimeInputs = piRuntimeInputs({});

const stateRoots: string[] = [];

afterEach(() => {
  for (const stateRoot of stateRoots.splice(0))
    fs.rmSync(stateRoot, { recursive: true, force: true });
});

/** A real state root with the store and state directories the daemon makes. */
function newLayout() {
  const stateRoot = makeStateRoot();
  stateRoots.push(stateRoot);
  const layout = guardLayoutFor({ stateRoot });
  ensurePrivateDirectory({ directory: layout.storeDirectory });
  ensurePrivateDirectory({ directory: layout.stateDirectory });
  return layout;
}

type Layout = ReturnType<typeof newLayout>;

/** Open the store; calling it again on a layout is a daemon restart. */
function openStore({
  layout,
  limits,
}: {
  readonly layout: Layout;
  readonly limits?: Partial<typeof defaultLimits>;
}) {
  return openGuardStore({
    stateRoot: layout.stateRoot,
    limits: { ...defaultLimits, ...limits },
  });
}

type Store = ReturnType<typeof openStore>;

function readManifest({ layout }: { readonly layout: Layout }) {
  return readStateFile({
    filePath: layout.storeManifest,
    version: storeManifestVersion,
    schema: storeManifestSchema,
    maxBytes: defaultLimits.stateFileBytes,
  });
}

function writeManifest({
  layout,
  source,
}: {
  readonly layout: Layout;
  readonly source: string | undefined;
}): void {
  writeStateFile({
    filePath: layout.storeManifest,
    version: storeManifestVersion,
    schema: storeManifestSchema,
    data: { revision: profileSourceRevision({ source }) },
    maxBytes: defaultLimits.stateFileBytes,
  });
}

function readText({ filePath }: { readonly filePath: string }): string {
  return fs.readFileSync(filePath, "utf8");
}

function modeOf({ target }: { readonly target: string }): number {
  return fs.lstatSync(target).mode & permissionBits;
}

/** The unsafe sources the store renamed aside, by path. */
function setAsideSources({ layout }: { readonly layout: Layout }): string[] {
  const prefix = `${path.basename(layout.profilesFile)}${unsafeSourceSuffix}`;
  return fs
    .readdirSync(layout.storeDirectory)
    .filter((name) => name.startsWith(prefix))
    .map((name) => path.join(layout.storeDirectory, name));
}

function usableState({ store }: { readonly store: Store }) {
  const state = store.state();
  if (state.status !== "usable")
    throw new Error(`The store is failed: ${JSON.stringify(state)}`);
  return state;
}

function failedState({ store }: { readonly store: Store }) {
  const state = store.state();
  if (state.status !== "failed")
    throw new Error(`The store is usable: ${JSON.stringify(state)}`);
  return state;
}

/** A store holding `importedSource`, as an import leaves it. */
function importedStore({ layout }: { readonly layout: Layout }): Store {
  const store = openStore({ layout });
  store.replaceFromImport({
    source: importedSource,
    runtimeInputs,
    expectedState: store.state(),
  });
  return store;
}

function addBashRule({
  store,
  expectedRevision,
}: {
  readonly store: Store;
  readonly expectedRevision?: string;
}): void {
  store.commit({
    apply: ({ configPath, writer }) =>
      applyProfileRuleChanges({
        writer,
        runtimeInputs,
        configPath,
        expectedRevision,
        target: { mode: "update", profile: builder },
        changes: [bashChange],
      }),
  });
}

/** The draft of the first profile, as a fresh install saves it. */
function firstProfileDraft() {
  const created = createProfileAuthoringDraft({
    activeProfile: "builtin:default",
    startupCwd: runtimeInputs.sessionRoot,
    existingNames: new Set(),
  });
  return editProfileDraft({
    draft: created,
    definition: { ...created.definition, description: "The first profile" },
  });
}

function builderAllowsBashRule({
  layout,
}: {
  readonly layout: Layout;
}): boolean {
  const tools = loadProfileConfig({
    configPath: layout.profilesFile,
    runtimeInputs,
  }).profiles[builder]?.policy.tools;
  return (
    tools?.bash?.some(({ pattern }) => pattern === bashChange.pattern) ?? false
  );
}

describe("the first run", () => {
  it("is usable with no source, and writes nothing until a commit", () => {
    const layout = newLayout();
    const store = openStore({ layout });

    expect(store.state()).toEqual({
      status: "usable",
      revision: profileSourceRevision({ source: undefined }),
    });
    expect(store.verifiedSource()).toEqual({
      source: undefined,
      revision: profileSourceRevision({ source: undefined }),
    });
    expect(fs.readdirSync(layout.storeDirectory)).toEqual([]);
    expect(fs.readdirSync(layout.stateDirectory)).toEqual([]);
  });

  it("creates the source and the manifest on the first commit, and no backup", () => {
    const layout = newLayout();
    const store = openStore({ layout });
    expect(readManifest({ layout })).toEqual({ found: false });
    const draft = firstProfileDraft();

    store.commit({
      apply: ({ configPath, writer }) =>
        applyProfileAuthoringCommit({
          writer,
          runtimeInputs,
          configPath,
          draft,
        }),
    });

    const source = readText({ filePath: layout.profilesFile });
    expect(modeOf({ target: layout.profilesFile })).toBe(privateFileMode);
    expect(readManifest({ layout })).toEqual({
      found: true,
      data: { revision: profileSourceRevision({ source }) },
    });
    expect(fs.existsSync(layout.profilesBackup)).toBe(false);
    expect(store.verifiedSource().source).toBe(source);
  });
});

describe("a commit", () => {
  it("keeps the source's comments, makes the previous source the backup and records the new revision", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    expect(fs.existsSync(layout.profilesBackup)).toBe(false);

    addBashRule({ store });

    const committed = readText({ filePath: layout.profilesFile });
    expect(committed).toContain("// Team profiles, edited by hand");
    expect(committed).toContain("// the profile the team builds with");
    expect(builderAllowsBashRule({ layout })).toBe(true);
    expect(readText({ filePath: layout.profilesBackup })).toBe(importedSource);
    expect(modeOf({ target: layout.profilesBackup })).toBe(privateFileMode);
    expect(readManifest({ layout })).toEqual({
      found: true,
      data: { revision: profileSourceRevision({ source: committed }) },
    });
    expect(store.verifiedSource()).toEqual({
      source: committed,
      revision: profileSourceRevision({ source: committed }),
    });
  });

  it("refuses a stale revision and leaves the source, backup and manifest as they were", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    const before = {
      source: readText({ filePath: layout.profilesFile }),
      manifest: readManifest({ layout }),
    };

    const error = thrownBy({
      run: () =>
        addBashRule({
          store,
          expectedRevision: profileSourceRevision({ source: otherSource }),
        }),
    });

    expect(error).toBeInstanceOf(ProfileConfigConflictError);
    expect(readText({ filePath: layout.profilesFile })).toBe(before.source);
    expect(readManifest({ layout })).toEqual(before.manifest);
    expect(fs.existsSync(layout.profilesBackup)).toBe(false);
    expect(store.state().status).toBe("usable");
  });

  it("refuses a path that is not the store's own", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    const elsewhere = path.join(layout.stateRoot, "elsewhere.jsonc");

    const error = thrownBy({
      run: () =>
        store.commit({
          apply: ({ writer }) =>
            applyProfileRuleChanges({
              writer,
              runtimeInputs,
              configPath: elsewhere,
              target: { mode: "update", profile: builder },
              changes: [bashChange],
            }),
        }),
    });

    expect(error).toBeInstanceOf(GuardStorePathError);
    expect(fs.existsSync(elsewhere)).toBe(false);
  });

  it("leaves a source with no manifest behind when the manifest cannot be written", () => {
    const layout = newLayout();
    // A manifest is about 90 bytes: this limit fails the write, for real.
    const store = openStore({ layout, limits: { stateFileBytes: 10 } });
    const draft = firstProfileDraft();

    const error = thrownBy({
      run: () =>
        store.commit({
          apply: ({ configPath, writer }) =>
            applyProfileAuthoringCommit({
              writer,
              runtimeInputs,
              configPath,
              draft,
            }),
        }),
    });

    expect(error).toBeInstanceOf(ProfileSourceReplacedError);
    if (!(error instanceof ProfileSourceReplacedError))
      throw new Error(
        "Expected the commit to throw ProfileSourceReplacedError",
      );
    expect(error.cause).toBeInstanceOf(StateFileError);
    // The source is there but the daemon cannot vouch for it: fail closed.
    expect(failedState({ store }).code).toBe(code.unmanaged);
  });

  it("says the source may be replaced when a failed write cannot be read back", () => {
    const layout = newLayout();
    const store = openGuardStore({
      stateRoot: layout.stateRoot,
      limits: defaultLimits,
      audit: {
        // Runs just before the write: the directory then refuses both it and
        // the read that would tell what is on disk, for real.
        append: () => {
          fs.chmodSync(layout.storeDirectory, 0);
        },
      },
    });

    const commit = () =>
      store.commit({
        apply: ({ configPath, writer }) =>
          applyProfileAuthoringCommit({
            writer,
            runtimeInputs,
            configPath,
            draft: firstProfileDraft(),
          }),
      });
    let error: unknown;
    try {
      error = thrownBy({ run: commit });
    } finally {
      // Before `afterEach`, which has to remove the state root.
      fs.chmodSync(layout.storeDirectory, 0o700);
    }

    expect(error).toBeInstanceOf(ProfileSourceReplacedError);
    expect(error).toMatchObject({ cause: { code: "EACCES" } });
  });

  it("keeps the prompt file the replaced source references when the manifest cannot be written", () => {
    const layout = newLayout();
    const store = openStore({ layout, limits: { stateFileBytes: 10 } });
    const promptPath = path.join(layout.storeDirectory, "first-prompt.md");
    const created = firstProfileDraft();
    const draft = {
      ...created,
      definition: { ...created.definition, promptFile: promptPath },
    };

    const error = thrownBy({
      run: () =>
        store.commit({
          apply: ({ configPath, writer }) =>
            applyProfileAuthoringCommit({
              writer,
              runtimeInputs,
              configPath,
              draft,
            }),
        }),
    });

    expect(error).toBeInstanceOf(ProfileSourceReplacedError);
    expect(readText({ filePath: layout.profilesFile })).toContain(promptPath);
    expect(fs.existsSync(promptPath)).toBe(true);
  });

  it("removes the prompt file it created when the source was never replaced", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    const promptPath = path.join(layout.storeDirectory, "second-prompt.md");
    const created = firstProfileDraft();
    const draft = {
      ...created,
      name: "second",
      definition: { ...created.definition, promptFile: promptPath },
    };
    // The backup cannot be written: the source is untouched.
    fs.mkdirSync(layout.profilesBackup);

    const error = thrownBy({
      run: () =>
        store.commit({
          apply: ({ configPath, writer }) =>
            applyProfileAuthoringCommit({
              writer,
              runtimeInputs,
              configPath,
              draft,
            }),
        }),
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ProfileSourceReplacedError);
    expect(fs.existsSync(promptPath)).toBe(false);
  });
});

describe("an external edit", () => {
  it("fails the store closed, refuses commits, and survives a restart", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    fs.writeFileSync(layout.profilesFile, externalEdit);

    expect(failedState({ store }).code).toBe(code.changed);
    expect(thrownBy({ run: () => store.verifiedSource() })).toBeInstanceOf(
      GuardStoreFailedError,
    );
    const error = thrownBy({ run: () => addBashRule({ store }) });
    expect(error).toBeInstanceOf(GuardStoreFailedError);
    expect(error).toMatchObject({ code: code.changed });
    expect(readText({ filePath: layout.profilesFile })).toBe(externalEdit);

    const restarted = openStore({ layout });
    expect(failedState({ store: restarted }).code).toBe(code.changed);
    expect(restarted.state()).toEqual(store.state());
  });

  it("clears when the source is put back byte for byte", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    fs.writeFileSync(layout.profilesFile, externalEdit);
    expect(store.state().status).toBe("failed");

    fs.writeFileSync(layout.profilesFile, importedSource);

    expect(store.state().status).toBe("usable");
    expect(openStore({ layout }).state().status).toBe("usable");
  });

  it("is not adopted from a source the daemon never wrote", () => {
    const layout = newLayout();
    fs.writeFileSync(layout.profilesFile, importedSource, {
      mode: privateFileMode,
    });

    const store = openStore({ layout });

    expect(failedState({ store }).code).toBe(code.unmanaged);
    expect(thrownBy({ run: () => addBashRule({ store }) })).toBeInstanceOf(
      GuardStoreFailedError,
    );
  });
});

describe("an absent source and an empty one", () => {
  it("are told apart by the manifest, although they share a revision", () => {
    expect(profileSourceRevision({ source: undefined })).toBe(
      profileSourceRevision({ source: "" }),
    );
    const layout = newLayout();
    // No manifest: an absent source is the first run, an empty one is unmanaged.
    expect(openStore({ layout }).verifiedSource().source).toBeUndefined();
    fs.writeFileSync(layout.profilesFile, "", { mode: privateFileMode });
    expect(failedState({ store: openStore({ layout }) }).code).toBe(
      code.unmanaged,
    );
    fs.rmSync(layout.profilesFile);

    // A manifest for the revision both share: only the manifest knows a
    // source should exist, so a missing one fails and an empty one does not.
    writeManifest({ layout, source: "" });
    const store = openStore({ layout });
    expect(failedState({ store }).code).toBe(code.missing);
    fs.writeFileSync(layout.profilesFile, "", { mode: privateFileMode });
    expect(store.verifiedSource().source).toBe("");
  });

  it("fails a committed source that was deleted", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    fs.rmSync(layout.profilesFile);

    expect(failedState({ store }).code).toBe(code.missing);
    expect(openStore({ layout }).state()).toEqual(store.state());
  });
});

describe("a manifest the store cannot trust", () => {
  it("fails closed on a version from a newer Guard (D22)", () => {
    const layout = newLayout();
    importedStore({ layout });
    fs.writeFileSync(
      layout.storeManifest,
      JSON.stringify({
        version: storeManifestVersion + 1,
        data: { revision: "newer" },
      }),
      { mode: privateFileMode },
    );

    expect(failedState({ store: openStore({ layout }) }).code).toBe(
      code.futureManifest,
    );
  });

  it("fails closed on a FIFO without waiting for a writer", () => {
    const layout = newLayout();
    importedStore({ layout });
    fs.rmSync(layout.storeManifest);
    plantFifo({ filePath: layout.storeManifest });
    const store = openStore({ layout });

    const { beforeWriter, result } = refusedBeforeWriter({
      filePath: layout.storeManifest,
      run: () => store.state(),
    });

    expect(beforeWriter).toBe(true);
    expect(result).toMatchObject({
      status: "failed",
      code: code.invalidManifest,
    });
  });

  it.each([
    { label: "malformed JSON", content: "{ not json", mode: privateFileMode },
    {
      label: "a mode that is not 0600",
      content: JSON.stringify({
        version: storeManifestVersion,
        data: { revision: "x" },
      }),
      mode: groupReadableMode,
    },
  ])("fails closed on $label", ({ content, mode }) => {
    const layout = newLayout();
    importedStore({ layout });
    fs.rmSync(layout.storeManifest);
    fs.writeFileSync(layout.storeManifest, content);
    fs.chmodSync(layout.storeManifest, mode);

    expect(failedState({ store: openStore({ layout }) }).code).toBe(
      code.invalidManifest,
    );
  });
});

describe("a source the store cannot read safely", () => {
  it("fails closed on a symlink", () => {
    const layout = newLayout();
    importedStore({ layout });
    const target = path.join(layout.stateRoot, "target.jsonc");
    fs.writeFileSync(target, importedSource);
    fs.rmSync(layout.profilesFile);
    fs.symlinkSync(target, layout.profilesFile);

    expect(failedState({ store: openStore({ layout }) }).code).toBe(
      code.unreadable,
    );
  });

  it("fails closed on a FIFO without waiting for a writer", () => {
    const layout = newLayout();
    importedStore({ layout });
    fs.rmSync(layout.profilesFile);
    plantFifo({ filePath: layout.profilesFile });
    const store = openStore({ layout });

    const { beforeWriter, result } = refusedBeforeWriter({
      filePath: layout.profilesFile,
      run: () => store.state(),
    });

    expect(beforeWriter).toBe(true);
    expect(result).toMatchObject({ status: "failed", code: code.unreadable });
  });

  it("fails closed on a source that is not mode 0600", () => {
    const layout = newLayout();
    importedStore({ layout });
    fs.chmodSync(layout.profilesFile, groupReadableMode);

    expect(failedState({ store: openStore({ layout }) }).code).toBe(
      code.unreadable,
    );
  });

  it("keeps the private-file problem that made a source unreadable as the cause", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    fs.chmodSync(layout.profilesFile, groupReadableMode);

    const error = thrownBy({ run: () => store.verifiedSource() });

    expect(error).toBeInstanceOf(GuardStoreFailedError);
    const refusal = error instanceof Error ? error.cause : undefined;
    expect(refusal).toBeInstanceOf(Error);
    const problem = refusal instanceof Error ? refusal.cause : undefined;
    expect(problem).toBeInstanceOf(PrivateFileError);
    expect(problem).toMatchObject({ problem: "wrong_mode" });
  });

  it("fails closed on a source over the size cap", () => {
    const layout = newLayout();
    importedStore({ layout });

    const store = openStore({
      layout,
      limits: { storeSourceBytes: Buffer.byteLength(importedSource) - 1 },
    });

    expect(failedState({ store }).code).toBe(code.unreadable);
  });

  it("refuses an import over the size cap before writing anything", () => {
    const layout = newLayout();
    const store = openStore({
      layout,
      limits: { storeSourceBytes: Buffer.byteLength(importedSource) - 1 },
    });

    const error = thrownBy({
      run: () =>
        store.replaceFromImport({
          source: importedSource,
          runtimeInputs,
          expectedState: store.state(),
        }),
    });

    expect(error).toBeInstanceOf(GuardStoreSourceTooLargeError);
    expect(fs.existsSync(layout.profilesFile)).toBe(false);
    expect(fs.existsSync(layout.storeManifest)).toBe(false);
  });
});

describe("replacing the source from an import", () => {
  it("recovers a failed store, keeping the external edit as the backup", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    fs.writeFileSync(layout.profilesFile, externalEdit);
    const failed = failedState({ store });

    store.replaceFromImport({
      source: otherSource,
      runtimeInputs,
      expectedState: failed,
    });

    expect(readText({ filePath: layout.profilesFile })).toBe(otherSource);
    expect(readText({ filePath: layout.profilesBackup })).toBe(externalEdit);
    expect(usableState({ store }).revision).toBe(
      profileSourceRevision({ source: otherSource }),
    );
    expect(openStore({ layout }).state()).toEqual(store.state());
  });

  it.each([
    { label: "malformed JSONC", source: "{ not json" },
    {
      label: "a profile file from a newer Guard (D22)",
      source: JSON.stringify({
        version: currentProfileConfigVersion + 1,
        profiles: {},
      }),
    },
  ])("refuses $label and changes nothing", ({ source }) => {
    const layout = newLayout();
    const store = importedStore({ layout });
    const before = store.state();

    const error = thrownBy({
      run: () =>
        store.replaceFromImport({
          source,
          runtimeInputs,
          expectedState: before,
        }),
    });

    expect(error).toBeInstanceOf(ProfileConfigLoadError);
    expect(readText({ filePath: layout.profilesFile })).toBe(importedSource);
    expect(store.state()).toEqual(before);
  });

  it("refuses when the store is not in the state that was reviewed", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    const reviewed: GuardStoreState = store.state();
    addBashRule({ store });
    const committed = readText({ filePath: layout.profilesFile });

    const error = thrownBy({
      run: () =>
        store.replaceFromImport({
          source: otherSource,
          runtimeInputs,
          expectedState: reviewed,
        }),
    });

    expect(error).toBeInstanceOf(GuardStoreStateChangedError);
    expect(readText({ filePath: layout.profilesFile })).toBe(committed);
  });

  it("recovers from a source it cannot read safely by setting it aside unread", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    const target = path.join(layout.stateRoot, "target.jsonc");
    fs.writeFileSync(target, importedSource);
    fs.rmSync(layout.profilesFile);
    fs.symlinkSync(target, layout.profilesFile);
    const failed = failedState({ store });
    expect(failed.code).toBe(code.unreadable);

    store.replaceFromImport({
      source: otherSource,
      runtimeInputs,
      expectedState: failed,
    });

    expect(readText({ filePath: layout.profilesFile })).toBe(otherSource);
    expect(usableState({ store }).revision).toBe(
      profileSourceRevision({ source: otherSource }),
    );
    const [aside, ...others] = setAsideSources({ layout });
    expect(others).toEqual([]);
    expect(aside).toBeDefined();
    if (aside === undefined) throw new Error("Expected a set-aside source");
    expect(fs.lstatSync(aside).isSymbolicLink()).toBe(true);
    expect(readText({ filePath: target })).toBe(importedSource);
  });

  it("recovers from a FIFO source without waiting for a writer", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    fs.rmSync(layout.profilesFile);
    plantFifo({ filePath: layout.profilesFile });
    const failed = failedState({ store });

    const { beforeWriter } = refusedBeforeWriter({
      filePath: layout.profilesFile,
      run: () =>
        store.replaceFromImport({
          source: otherSource,
          runtimeInputs,
          expectedState: failed,
        }),
    });

    expect(beforeWriter).toBe(true);
    expect(readText({ filePath: layout.profilesFile })).toBe(otherSource);
    expect(setAsideSources({ layout })).toHaveLength(1);
  });

  it("leaves the backup as it is when it sets a source aside", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    addBashRule({ store });
    const backup = readText({ filePath: layout.profilesBackup });
    fs.rmSync(layout.profilesFile);
    fs.symlinkSync(layout.profilesBackup, layout.profilesFile);

    store.replaceFromImport({
      source: otherSource,
      runtimeInputs,
      expectedState: store.state(),
    });

    expect(readText({ filePath: layout.profilesBackup })).toBe(backup);
  });

  it("keeps a stale backup when the source is missing, because it may be the only copy", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    addBashRule({ store });
    const backup = readText({ filePath: layout.profilesBackup });
    fs.rmSync(layout.profilesFile);
    const failed = failedState({ store });
    expect(failed.code).toBe(code.missing);

    store.replaceFromImport({
      source: otherSource,
      runtimeInputs,
      expectedState: failed,
    });

    expect(readText({ filePath: layout.profilesBackup })).toBe(backup);
    expect(readText({ filePath: layout.profilesFile })).toBe(otherSource);
  });
});

describe("restoring the backup", () => {
  it("returns to the previous source and makes the one it replaces the backup", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    addBashRule({ store });
    const committed = readText({ filePath: layout.profilesFile });

    store.restoreBackup({ runtimeInputs, expectedState: store.state() });

    expect(readText({ filePath: layout.profilesFile })).toBe(importedSource);
    expect(readText({ filePath: layout.profilesBackup })).toBe(committed);
    expect(usableState({ store }).revision).toBe(
      profileSourceRevision({ source: importedSource }),
    );
    expect(builderAllowsBashRule({ layout })).toBe(false);
  });

  it("recovers a failed store, keeping the external edit as the backup", () => {
    const layout = newLayout();
    const store = importedStore({ layout });
    addBashRule({ store });
    const committed = readText({ filePath: layout.profilesFile });
    fs.writeFileSync(layout.profilesFile, externalEdit);
    const failed = failedState({ store });

    store.restoreBackup({ runtimeInputs, expectedState: failed });

    expect(readText({ filePath: layout.profilesFile })).toBe(importedSource);
    expect(readText({ filePath: layout.profilesBackup })).toBe(externalEdit);
    expect(committed).not.toBe(externalEdit);
    expect(openStore({ layout }).state().status).toBe("usable");
  });

  it("refuses when there is no backup", () => {
    const layout = newLayout();
    const store = importedStore({ layout });

    const error = thrownBy({
      run: () =>
        store.restoreBackup({ runtimeInputs, expectedState: store.state() }),
    });

    expect(error).toBeInstanceOf(GuardStoreBackupMissingError);
    expect(readText({ filePath: layout.profilesFile })).toBe(importedSource);
  });
});
