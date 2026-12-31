import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AuditLog } from "../daemon/auditLog";
import { storeManifestVersion } from "../daemon/guardStore";
import { unsafeSourceSuffix } from "../daemon/storeFiles";
import {
  GuardStoreSourceMovedError,
  GuardStoreSourceNotWellFormedError,
  GuardStoreStateChangedError,
} from "../daemon/guardStoreErrors";
import { profileSourceRevision } from "../modules/core.lib";
import {
  auditLogFullMessage,
  auditedStore,
  usableStatus,
} from "./support/auditedStore";
import {
  diskFullError,
  failRenameTo,
  failWriteOf,
  renameError,
} from "./support/failingFiles";
import { importInto, restoreInto } from "./support/storeReplacement";
import { thrownBy } from "./support/thrownBy";

// What an import or a restore leaves when it fails part way, and what it
// refuses because it is not what was reviewed. Real files, the real store and
// a real audit log. Test doubles: a hook ahead of the audit log's `append`
// changes the store's files between two of its steps, and `fs.writeFileSync`
// or `fs.renameSync` fails for one file, as a full or failing disk would
// make it: neither can be arranged from outside.

const builder = "builder";
const firstSource = `{
  "defaultProfile": "${builder}",
  "profiles": {
    "${builder}": { "description": "First", "extends": ["builtin:default"] }
  }
}
`;
const secondSource = firstSource.replace("First", "Second");
const thirdSource = firstSource.replace("First", "Third");

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const newStore = () => auditedStore({ directories, audits, profile: builder });
type ReplacedStore = ReturnType<typeof newStore>;

const read = ({ filePath }: { readonly filePath: string }) =>
  fs.readFileSync(filePath, "utf8");

/** A store serving `secondSource`, with `firstSource` as its backup. */
function storeWithBackup() {
  const replaced = newStore();
  replaced.importSource({ source: firstSource });
  replaced.importSource({ source: secondSource });
  return replaced;
}

/** Everything in `store/`, so a file left behind shows. */
const storeFiles = ({ layout }: Pick<ReplacedStore, "layout">) =>
  fs.readdirSync(layout.storeDirectory).sort();
const sourceAndBackup = ({ layout }: Pick<ReplacedStore, "layout">) =>
  [layout.profilesFile, layout.profilesBackup].map((filePath) =>
    path.basename(filePath),
  );

/** Put a symlink in the source's place, which the store never reads. */
function plantSymlink({ layout }: Pick<ReplacedStore, "layout">): string {
  const target = path.join(layout.stateRoot, "target.jsonc");
  fs.writeFileSync(target, secondSource);
  fs.rmSync(layout.profilesFile, { force: true });
  fs.symlinkSync(target, layout.profilesFile);
  return target;
}

const sourceWriteFailures = [
  {
    label: "the disk is full",
    failure: diskFullError,
    fail: ({ source }: { readonly source: string }) =>
      failWriteOf({ content: source }),
  },
  {
    label: "the disk fills before its manifest is written",
    failure: diskFullError,
    fail: ({ source }: { readonly source: string }) =>
      failWriteOf({
        content: JSON.stringify({
          version: storeManifestVersion,
          data: { revision: profileSourceRevision({ source }) },
        }),
      }),
  },
  {
    label: "the rename fails",
    failure: renameError,
    fail: ({ layout }: Pick<ReplacedStore, "layout">) =>
      failRenameTo({ filePath: layout.profilesFile }),
  },
] satisfies {
  label: string;
  failure: Error;
  fail: (
    input: Pick<ReplacedStore, "layout"> & { readonly source: string },
  ) => unknown;
}[];

describe.each(sourceWriteFailures)(
  "a source that cannot be written because $label",
  ({ fail, failure }) => {
    it("leaves a restore's backup and source as they were (A2)", () => {
      const replaced = storeWithBackup();
      const { layout, store } = replaced;
      const before = store.state();
      fail({ layout, source: firstSource });

      expect(thrownBy({ run: () => restoreInto({ store }) })).toBe(failure);

      expect(read({ filePath: layout.profilesBackup })).toBe(firstSource);
      expect(read({ filePath: layout.profilesFile })).toBe(secondSource);
      expect(storeFiles({ layout })).toEqual(sourceAndBackup({ layout }));
      expect(store.state()).toEqual(before);
    });

    it("leaves an import's backup and source as they were (A2)", () => {
      const { layout, importSource } = storeWithBackup();
      fail({ layout, source: thirdSource });

      expect(
        thrownBy({ run: () => importSource({ source: thirdSource }) }),
      ).toBe(failure);

      expect(read({ filePath: layout.profilesBackup })).toBe(firstSource);
      expect(read({ filePath: layout.profilesFile })).toBe(secondSource);
      expect(storeFiles({ layout })).toEqual(sourceAndBackup({ layout }));
    });

    it("does not turn a failed store with no manifest into a first run (A3)", () => {
      const { layout, store, importSource } = newStore();
      plantSymlink({ layout });
      expect(store.state().status).toBe("failed");
      fail({ layout, source: firstSource });

      const error = thrownBy({
        run: () => importSource({ source: firstSource }),
      });
      expect(
        error instanceof GuardStoreSourceMovedError ? error.cause : error,
      ).toBe(failure);

      expect(store.state().status).toBe("failed");
    });
  },
);

describe("a completed change", () => {
  it("leaves only the source and its backup in the store", () => {
    const { layout, importSource } = storeWithBackup();

    importSource({ source: thirdSource });

    expect(storeFiles({ layout })).toEqual(sourceAndBackup({ layout }));
    expect(read({ filePath: layout.profilesFile })).toBe(thirdSource);
    expect(read({ filePath: layout.profilesBackup })).toBe(secondSource);
  });

  it("sets aside a directory in the backup's place, and keeps the source it replaces", () => {
    const { layout, store, importSource } = newStore();
    importSource({ source: firstSource });
    fs.mkdirSync(layout.profilesBackup);
    fs.writeFileSync(path.join(layout.profilesBackup, "kept"), "");

    importSource({ source: secondSource });

    expect(store.state()).toEqual(usableStatus({ source: secondSource }));
    expect(read({ filePath: layout.profilesBackup })).toBe(firstSource);
    const [aside] = storeFiles({ layout }).filter((name) =>
      name.startsWith(
        `${path.basename(layout.profilesBackup)}${unsafeSourceSuffix}`,
      ),
    );
    if (aside === undefined) throw new Error("The directory was not kept");
    expect(fs.readdirSync(path.join(layout.storeDirectory, aside))).toEqual([
      "kept",
    ]);
  });
});

describe("an undone change", () => {
  const revision = profileSourceRevision({ source: thirdSource });

  it("is recorded as undone, after the record of the intent", () => {
    const { layout, importSource, records } = storeWithBackup();
    failRenameTo({ filePath: layout.profilesFile });

    thrownBy({ run: () => importSource({ source: thirdSource }) });

    expect(records().slice(-2)).toMatchObject([
      { kind: "store.imported", revision },
      { kind: "store.change_undone", revision, complete: true },
    ]);
  });

  it("keeps its own error when the undoing cannot be recorded", () => {
    const { layout, importSource, interceptAppend } = storeWithBackup();
    failRenameTo({ filePath: layout.profilesFile });
    const kinds: string[] = [];
    interceptAppend(({ event }) => {
      kinds.push(event.kind);
      if (kinds.length > 1) throw new Error(auditLogFullMessage);
    });
    const logged: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      logged.push(String(text));
      return true;
    });

    expect(thrownBy({ run: () => importSource({ source: thirdSource }) })).toBe(
      renameError,
    );

    expect(kinds).toEqual(["store.imported", "store.change_undone"]);
    expect(logged.join("")).toContain(auditLogFullMessage);
    expect(read({ filePath: layout.profilesFile })).toBe(secondSource);
  });

  it("puts an unreadable source back, with no manifest", () => {
    const { layout, store, importSource } = newStore();
    const target = plantSymlink({ layout });
    const before = store.state();
    failRenameTo({ filePath: layout.profilesFile, firstOnly: true });

    thrownBy({ run: () => importSource({ source: thirdSource }) });

    expect(fs.readlinkSync(layout.profilesFile)).toBe(target);
    expect(storeFiles({ layout })).toEqual([
      path.basename(layout.profilesFile),
    ]);
    expect(fs.existsSync(layout.storeManifest)).toBe(false);
    expect(store.state()).toEqual(before);
  });

  it("keeps the old backup when the new one cannot be put in place", () => {
    const { layout, store, importSource } = storeWithBackup();
    failRenameTo({ filePath: layout.profilesBackup, firstOnly: true });

    expect(thrownBy({ run: () => importSource({ source: thirdSource }) })).toBe(
      renameError,
    );

    expect(read({ filePath: layout.profilesBackup })).toBe(firstSource);
    expect(storeFiles({ layout })).toEqual(sourceAndBackup({ layout }));
    expect(store.state()).toEqual(usableStatus({ source: secondSource }));
  });

  it("stays failed, and says so in its record, when an undo step fails", () => {
    const { layout, store, importSource, records } = newStore();
    const target = plantSymlink({ layout });
    failRenameTo({ filePath: layout.profilesFile });

    thrownBy({ run: () => importSource({ source: thirdSource }) });

    // The source could not be put back, so the manifest that keeps the
    // store from reading as a first run must stay.
    expect(fs.existsSync(layout.storeManifest)).toBe(true);
    expect(store.state()).toEqual({
      status: "failed",
      code: "source_missing",
    });
    const [aside, ...others] = storeFiles({ layout });
    expect(others).toEqual([]);
    expect(fs.readlinkSync(path.join(layout.storeDirectory, aside ?? ""))).toBe(
      target,
    );
    expect(records()).toContainEqual(
      expect.objectContaining({
        kind: "store.change_undone",
        revision,
        complete: false,
      }),
    );
  });
});

describe("the store as it is reviewed", () => {
  it("pairs a usable state only with the source it verified", () => {
    const { layout, store } = storeWithBackup();
    const open = fs.openSync;
    let opens = 0;
    // An outside edit just before a second open of the source, if there is one.
    vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
      if (file === layout.profilesFile && opens++ === 1)
        fs.writeFileSync(layout.profilesFile, thirdSource);
      return open(file, flags, mode);
    });

    const revision = profileSourceRevision({ source: secondSource });
    expect(store.reviewed()).toEqual({
      state: { status: "usable", revision },
      replaces: { kind: "readable", revision },
      prompts: [],
      source: secondSource,
    });
  });

  it("shows a source that goes away while it is looked at as gone", () => {
    const { layout, store } = storeWithBackup();
    plantSymlink({ layout });
    const open = fs.openSync;
    let opens = 0;
    // The first open is the inspection's; the second pins the source.
    vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
      try {
        return open(file, flags, mode);
      } finally {
        if (file === layout.profilesFile && opens++ === 1)
          fs.rmSync(layout.profilesFile);
      }
    });

    const reviewed = store.reviewed();

    expect(reviewed.replaces).toEqual({ kind: "none" });
    expect(
      thrownBy({
        run: () => importInto({ store, source: thirdSource, reviewed }),
      }),
    ).toBeInstanceOf(GuardStoreStateChangedError);
  });

  it("refuses an import once the manifest alone changed", () => {
    const { layout, store } = storeWithBackup();
    const reviewed = store.reviewed();
    fs.writeFileSync(layout.storeManifest, "{");

    expect(
      thrownBy({
        run: () => importInto({ store, source: thirdSource, reviewed }),
      }),
    ).toBeInstanceOf(GuardStoreStateChangedError);

    expect(read({ filePath: layout.profilesFile })).toBe(secondSource);
  });
});

describe("a source that changed after it was reviewed (A4)", () => {
  it("refuses an import over a second edit that fails the store the same way", () => {
    const { layout, store } = storeWithBackup();
    fs.writeFileSync(layout.profilesFile, `${secondSource}// first edit\n`);
    const reviewed = store.reviewed();
    const later = `${secondSource}// second edit\n`;
    fs.writeFileSync(layout.profilesFile, later);
    expect(store.state()).toEqual(reviewed.state);

    const error = thrownBy({
      run: () => importInto({ store, source: thirdSource, reviewed }),
    });

    expect(error).toBeInstanceOf(GuardStoreStateChangedError);
    expect(read({ filePath: layout.profilesFile })).toBe(later);
    expect(read({ filePath: layout.profilesBackup })).toBe(firstSource);
  });

  it("refuses an import over an unreadable source other than the one reviewed", () => {
    const { layout, store } = storeWithBackup();
    fs.rmSync(layout.profilesFile);
    fs.symlinkSync(layout.profilesBackup, layout.profilesFile);
    const reviewed = store.reviewed();
    fs.rmSync(layout.profilesFile);
    fs.symlinkSync(layout.storeManifest, layout.profilesFile);
    expect(store.state()).toEqual(reviewed.state);

    const error = thrownBy({
      run: () => importInto({ store, source: thirdSource, reviewed }),
    });

    expect(error).toBeInstanceOf(GuardStoreStateChangedError);
    // An unreadable source's identity is the store's own: approvers read this.
    expect(String(error)).not.toContain(layout.storeManifest);
    expect(fs.readlinkSync(layout.profilesFile)).toBe(layout.storeManifest);
  });
});

describe("a source that is not well-formed Unicode (A5)", () => {
  it("is refused before anything is recorded or written", () => {
    const { layout, store, importSource, records } = storeWithBackup();
    const before = store.state();
    const recorded = records();

    // JSON carries a lone surrogate; UTF-8 cannot, so the file would differ.
    expect(
      thrownBy({
        run: () => importSource({ source: `${thirdSource}// \uD800\n` }),
      }),
    ).toBeInstanceOf(GuardStoreSourceNotWellFormedError);

    expect(read({ filePath: layout.profilesFile })).toBe(secondSource);
    expect(store.state()).toEqual(before);
    expect(records()).toEqual(recorded);
  });
});
