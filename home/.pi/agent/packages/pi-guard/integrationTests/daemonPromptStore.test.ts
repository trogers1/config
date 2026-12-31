import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AuditLog } from "../daemon/auditLog";
import { permissionBits, privateFileMode } from "../daemon/durableFiles";
import {
  GuardStorePromptMissingError,
  GuardStorePromptRefusedError,
  GuardStoreSourceMovedError,
  GuardStoreStateChangedError,
} from "../daemon/guardStoreErrors";
import {
  maxDeclaredPathLength,
  maxPromptFiles,
  promptIndexVersion,
  type PromptContent,
} from "../daemon/promptStore";
import { UnsafeDirectoryError } from "../daemon/runDirectory";
import { registerSession } from "../daemon/registerSession";
import { handleSessionPrompt } from "../daemon/sessionQueries";
import {
  ProfileSourceReplacedError,
  profileSourceRevision,
} from "../modules/core.lib";
import { guardPromptLines } from "../modules/engine.lib";
import {
  maximumPromptFileBytes,
  ProfilePromptFileError,
} from "../modules/profilePromptFile";
import {
  auditedStore,
  breakManifest,
  interceptedStore,
  usableStatus,
} from "./support/auditedStore";
import {
  importSource,
  teamPolicySource,
  teamProfile,
} from "./support/devDaemon";
import {
  diskFullError,
  failOpenOf,
  failRenameTo,
  failWriteOf,
  renameError,
} from "./support/failingFiles";
import {
  promptCopyPath,
  promptRevision,
  sourceDeclaring,
  storedPrompts,
} from "./support/promptFiles";
import { plantFifo } from "./support/fifo";
import {
  groupReadableDirectoryMode,
  groupReadableMode,
  noAccessMode,
} from "./support/fileModes";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { requestMessage } from "./support/protocolSamples";
import { importInto, restoreInto } from "./support/storeReplacement";
import { thrownBy } from "./support/thrownBy";

// The prompt files the daemon's store keeps: what an import, a restore and a
// rule save install, what a failure part way leaves, and what a damaged copy
// or index costs. Real files, the real store and a real audit log. Test
// doubles: a hook ahead of the audit log's `append` breaks the store's files
// between two of its steps, and `fs.writeFileSync`, `fs.renameSync` or
// `fs.openSync` fails for one file, as a full or failing disk would make it.

const declaredPath = "/team/guidance.md";
const firstText = "The first guidance.\n";
const secondText = "The second guidance.\n";
const thirdText = "The third guidance.\n";
/** Three sources that declare the same prompt file. */
const first = teamPolicySource({ promptFile: declaredPath });
const second = `${first}\n`;
const third = `${first}\n\n`;

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const newStore = () =>
  auditedStore({ directories, audits, profile: teamProfile });
type PromptedStore = ReturnType<typeof newStore>;

const guidance = ({ content }: Pick<PromptContent, "content">) => [
  { declaredPath, content },
];

/** Serves `second` with `secondText`; `first` with `firstText` is its backup. */
function storeWithBackup() {
  const prompted = newStore();
  const { store } = prompted;
  importInto({
    store,
    source: first,
    prompts: guidance({ content: firstText }),
  });
  importInto({
    store,
    source: second,
    prompts: guidance({ content: secondText }),
  });
  return prompted;
}

/** The text a session under `source` gets for `declaredPath`. */
const readFor = ({
  store,
  source,
}: Pick<PromptedStore, "store"> & { readonly source: string }) =>
  store.readPrompt({
    profile: teamProfile,
    sourceRevision: profileSourceRevision({ source }),
    declaredPath,
  });

/** The copies in `store/prompts/`, by the text they are of. */
const copiesOf = (...texts: readonly string[]) =>
  texts.map((content) => `${promptRevision({ content })}.md`).sort();
const copies = ({ layout }: Pick<PromptedStore, "layout">) =>
  fs.readdirSync(layout.promptsDirectory).sort();

/** Leaves a copy that no index lists. */
const plantOrphan = ({ layout }: Pick<PromptedStore, "layout">) => {
  const content = "Left by a crash";
  fs.writeFileSync(promptCopyPath({ layout, content }), content, {
    mode: privateFileMode,
  });
};

type IndexDamage = {
  readonly problem: string;
  readonly damage: (options: { readonly index: string }) => void;
};
/** What a change sets aside, rather than keeps under a second name. */
const unusableIndexes: readonly IndexDamage[] = [
  {
    problem: "malformed",
    damage: ({ index }) => fs.writeFileSync(index, "{"),
  },
  {
    problem: "a directory",
    damage: ({ index }) => {
      fs.rmSync(index);
      fs.mkdirSync(index);
    },
  },
];

/** The store's and its state's entries, by path; a directory has no content. */
const entriesOf = ({ layout }: Pick<PromptedStore, "layout">) =>
  Object.fromEntries(
    [layout.storeDirectory, layout.stateDirectory].flatMap((directory) =>
      fs
        .readdirSync(directory, { recursive: true, encoding: "utf8" })
        .map((name) => path.join(directory, name))
        .map((entry) => [
          entry,
          fs.statSync(entry).isFile() ? fs.readFileSync(entry, "utf8") : null,
        ]),
    ),
  );

describe("an imported prompt file", () => {
  it("is read from the stored copy, and the declared path is never opened", () => {
    const { layout, store } = newStore();
    const secret = path.join(layout.stateRoot, "secret");
    fs.writeFileSync(secret, "A private file's content");
    const open = vi.spyOn(fs, "openSync");
    const source = teamPolicySource({ promptFile: secret });

    importInto({
      store,
      source,
      prompts: [{ declaredPath: secret, content: firstText }],
    });

    expect(
      store.readPrompt({
        profile: teamProfile,
        sourceRevision: profileSourceRevision({ source }),
        declaredPath: secret,
      }),
    ).toBe(firstText);
    expect(open.mock.calls.map(([file]) => file)).not.toContain(secret);
    const copy = promptCopyPath({ layout, content: firstText });
    expect(fs.readFileSync(copy, "utf8")).toBe(firstText);
    expect(fs.statSync(copy).mode & permissionBits).toBe(privateFileMode);
  });

  it("is refused without content for every declared path", () => {
    const { layout, store, records } = newStore();

    expect(
      thrownBy({ run: () => importInto({ store, source: first }) }),
    ).toBeInstanceOf(GuardStorePromptMissingError);

    expect(fs.existsSync(layout.profilesFile)).toBe(false);
    expect(records()).toEqual([]);
  });

  it.each<{ readonly problem: string; readonly prompts: PromptContent[] }>([
    {
      problem: "content for a path nothing declares",
      prompts: [
        ...guidance({ content: firstText }),
        { declaredPath: "/other.md", content: "" },
      ],
    },
    {
      problem: "content for another spelling of the declared path",
      prompts: [
        ...guidance({ content: firstText }),
        { declaredPath: "/team/./guidance.md", content: secondText },
      ],
    },
    {
      problem: "two contents for one path",
      prompts: [
        ...guidance({ content: firstText }),
        ...guidance({ content: secondText }),
      ],
    },
    {
      problem: "content over the size cap in bytes",
      prompts: guidance({
        content: "é".repeat(maximumPromptFileBytes / 2 + 1),
      }),
    },
    {
      problem: "content that is not well-formed",
      prompts: guidance({ content: "\uD800" }),
    },
  ])("is refused with $problem", ({ prompts }) => {
    const { layout, store } = newStore();

    expect(
      thrownBy({ run: () => importInto({ store, source: first, prompts }) }),
    ).toBeInstanceOf(GuardStorePromptRefusedError);

    expect(fs.existsSync(layout.profilesFile)).toBe(false);
  });

  it("may be exactly as large as the cap", () => {
    const { store } = newStore();
    const content = "x".repeat(maximumPromptFileBytes);

    importInto({ store, source: first, prompts: guidance({ content }) });

    expect(readFor({ store, source: first })).toBe(content);
  });

  it("is refused past the most prompt files a source may declare", () => {
    const { store } = newStore();
    const paths = Array.from(
      { length: maxPromptFiles + 1 },
      (_, index) => `/team/${index}.md`,
    );

    expect(
      thrownBy({
        run: () =>
          importInto({
            store,
            source: sourceDeclaring({ paths }),
            prompts: paths.map((each) => ({ declaredPath: each, content: "" })),
          }),
      }),
    ).toBeInstanceOf(GuardStorePromptRefusedError);
  });

  it("is recorded by declared path and hash, never by content", () => {
    const { layout, store, records } = newStore();

    importInto({
      store,
      source: first,
      prompts: guidance({ content: firstText }),
    });

    expect(records().at(-1)).toMatchObject({
      kind: "store.imported",
      prompts: [
        { declaredPath, revision: promptRevision({ content: firstText }) },
      ],
    });
    for (const name of fs.readdirSync(layout.auditDirectory))
      expect(
        fs.readFileSync(path.join(layout.auditDirectory, name), "utf8"),
      ).not.toContain(firstText.trim());
  });

  it("replaces a damaged copy of the same text", () => {
    const { layout, store } = storeWithBackup();
    fs.writeFileSync(
      promptCopyPath({ layout, content: secondText }),
      "tampered",
    );

    importInto({
      store,
      source: third,
      prompts: guidance({ content: secondText }),
    });

    expect(readFor({ store, source: third })).toBe(secondText);
  });

  it("installs a change to the prompt alone", () => {
    const { store } = storeWithBackup();

    importInto({
      store,
      source: second,
      prompts: guidance({ content: thirdText }),
    });

    expect(readFor({ store, source: second })).toBe(thirdText);
    expect(readFor({ store, source: first })).toBe(firstText);
  });

  it("gives the backup's source its new text when that source is imported", () => {
    const { store } = storeWithBackup();

    importInto({
      store,
      source: first,
      prompts: guidance({ content: thirdText }),
    });

    expect(readFor({ store, source: first })).toBe(thirdText);
    // The source it replaced is the backup now, with its own.
    expect(readFor({ store, source: second })).toBe(secondText);
  });

  it("leaves the backup its own when the source it replaces cannot be read", () => {
    const { layout, store } = storeWithBackup();
    fs.chmodSync(layout.profilesFile, groupReadableMode);

    importInto({
      store,
      source: third,
      prompts: guidance({ content: thirdText }),
    });

    expect(readFor({ store, source: third })).toBe(thirdText);
    expect(store.backup()).toMatchObject({
      source: first,
      prompts: guidance({ content: firstText }),
    });
  });
});

describe("a restore", () => {
  it("brings back the prompt files of the source it restores, and can be undone", () => {
    const { store, records } = storeWithBackup();

    restoreInto({ store });

    expect(store.state()).toEqual(usableStatus({ source: first }));
    expect(readFor({ store, source: first })).toBe(firstText);
    expect(records().at(-1)).toMatchObject({
      kind: "store.restored",
      prompts: [
        { declaredPath, revision: promptRevision({ content: firstText }) },
      ],
    });
    restoreInto({ store });
    expect(readFor({ store, source: second })).toBe(secondText);
  });

  it("is not blocked by a missing copy", () => {
    const { layout, store } = storeWithBackup();
    fs.rmSync(promptCopyPath({ layout, content: firstText }));

    restoreInto({ store });

    expect(store.state()).toEqual(usableStatus({ source: first }));
    expect(() => readFor({ store, source: first })).toThrow(declaredPath);
  });

  it("is refused once the backup's prompt files are not those reviewed", () => {
    const { layout, store } = storeWithBackup();
    const backupPrompts = store.backup().prompts;
    fs.rmSync(promptCopyPath({ layout, content: firstText }));

    expect(
      thrownBy({ run: () => restoreInto({ store, backupPrompts }) }),
    ).toBeInstanceOf(GuardStoreStateChangedError);
    expect(store.state()).toEqual(usableStatus({ source: second }));
  });
});

describe("a rule save", () => {
  it("keeps the prompt files of the source it changes", () => {
    const { layout, store, commitRule } = storeWithBackup();

    commitRule({ pattern: "npm test" });

    const saved = fs.readFileSync(layout.profilesFile, "utf8");
    expect(saved).not.toBe(second);
    expect(readFor({ store, source: saved })).toBe(secondText);
    // The source it replaced is the backup now, with its own.
    expect(readFor({ store, source: second })).toBe(secondText);
  });

  it("after another keeps the copy both sources share", () => {
    const { layout, store, commitRule } = storeWithBackup();

    commitRule({ pattern: "npm test" });
    commitRule({ pattern: "npm run build" });

    const [saved, backup] = [layout.profilesFile, layout.profilesBackup].map(
      (file) => fs.readFileSync(file, "utf8"),
    );
    expect(backup).not.toBe(second);
    expect(readFor({ store, source: saved })).toBe(secondText);
    expect(readFor({ store, source: backup })).toBe(secondText);
    expect(copies({ layout })).toEqual(copiesOf(secondText));
  });

  it("with the index missing leaves the prompt files missing, and removes the copies nothing lists", () => {
    const { layout, store, commitRule } = storeWithBackup();
    fs.rmSync(layout.promptIndex);

    commitRule({ pattern: "npm test" });

    const saved = fs.readFileSync(layout.profilesFile, "utf8");
    expect(() => readFor({ store, source: saved })).toThrow(declaredPath);
    expect(copies({ layout })).toEqual([]);
  });
});

describe("a review of the store", () => {
  it("no longer holds once a stored prompt file changed", () => {
    const { layout, store } = storeWithBackup();
    const reviewed = store.reviewed();
    fs.writeFileSync(
      promptCopyPath({ layout, content: secondText }),
      "tampered",
    );

    const error = thrownBy({
      run: () =>
        importInto({
          store,
          source: third,
          prompts: guidance({ content: thirdText }),
          reviewed,
        }),
    });

    expect(error).toBeInstanceOf(GuardStoreStateChangedError);
    expect(String(error)).not.toContain(secondText.trim());
    expect(store.state()).toEqual(usableStatus({ source: second }));
  });

  it("no longer holds once another import changed only the prompt files", () => {
    const { store } = storeWithBackup();
    const reviewed = store.reviewed();
    importInto({
      store,
      source: second,
      prompts: guidance({ content: thirdText }),
    });

    expect(
      thrownBy({
        run: () =>
          importInto({
            store,
            source: second,
            prompts: guidance({ content: firstText }),
            reviewed,
          }),
      }),
    ).toBeInstanceOf(GuardStoreStateChangedError);
    expect(readFor({ store, source: second })).toBe(thirdText);
  });
});

describe("a stored copy that cannot be used", () => {
  it.each<{
    readonly problem: string;
    readonly damage: (options: { readonly copy: string }) => void;
  }>([
    { problem: "missing", damage: ({ copy }) => fs.rmSync(copy) },
    {
      problem: "changed",
      damage: ({ copy }) => fs.writeFileSync(copy, "Unreviewed text"),
    },
    {
      problem: "not private",
      damage: ({ copy }) => fs.chmodSync(copy, groupReadableMode),
    },
    {
      problem: "unreadable",
      damage: ({ copy }) => fs.chmodSync(copy, noAccessMode),
    },
    {
      problem: "over the size cap",
      damage: ({ copy }) =>
        fs.writeFileSync(copy, "x".repeat(maximumPromptFileBytes + 1)),
    },
    {
      problem: "a symlink, even to the same text",
      damage: ({ copy }) => {
        fs.renameSync(copy, `${copy}.moved`);
        fs.symlinkSync(`${copy}.moved`, copy);
      },
    },
    {
      problem: "a FIFO",
      damage: ({ copy }) => {
        fs.rmSync(copy);
        plantFifo({ filePath: copy });
      },
    },
    {
      problem: "in a directory that is not private",
      damage: ({ copy }) =>
        fs.chmodSync(path.dirname(copy), groupReadableDirectoryMode),
    },
  ])("costs only that prompt when it is $problem", ({ damage }) => {
    const { layout, store } = storeWithBackup();
    damage({ copy: promptCopyPath({ layout, content: secondText }) });

    expect(() => readFor({ store, source: second })).toThrow(
      `Profile '${teamProfile}' prompt file '${declaredPath}'`,
    );
    expect(store.state()).toEqual(usableStatus({ source: second }));
  });
});

describe("a system error reading the stored prompt files", () => {
  it("on one copy costs only that prompt, and an import repairs it", () => {
    const { layout, store } = storeWithBackup();
    failOpenOf({ filePath: promptCopyPath({ layout, content: secondText }) });

    const error = thrownBy({ run: () => readFor({ store, source: second }) });

    expect(error).toBeInstanceOf(ProfilePromptFileError);
    expect(String(error)).not.toContain(layout.stateRoot);
    expect(store.state()).toEqual(usableStatus({ source: second }));
    expect(store.reviewed().prompts).toEqual([
      {
        declaredPath,
        revision: promptRevision({ content: secondText }),
        content: null,
      },
    ]);
    importInto({
      store,
      source: second,
      prompts: guidance({ content: secondText }),
    });
    expect(readFor({ store, source: second })).toBe(secondText);
  });

  it("on the backup's copy does not block a restore", () => {
    const { layout, store } = storeWithBackup();
    failOpenOf({ filePath: promptCopyPath({ layout, content: firstText }) });

    restoreInto({ store });

    expect(store.state()).toEqual(usableStatus({ source: first }));
    expect(
      thrownBy({ run: () => readFor({ store, source: first }) }),
    ).toBeInstanceOf(ProfilePromptFileError);
  });

  it("on the index costs a session its prompt, and fails a review or an import with nothing changed", () => {
    const { layout, store } = storeWithBackup();
    const reviewed = store.reviewed();
    const before = entriesOf({ layout });
    const failure = failOpenOf({ filePath: layout.promptIndex });

    const error = thrownBy({ run: () => readFor({ store, source: second }) });

    expect(error).toBeInstanceOf(ProfilePromptFileError);
    expect(String(error)).not.toContain(layout.stateRoot);
    expect(thrownBy({ run: () => store.reviewed() })).toBe(failure);
    expect(
      thrownBy({
        run: () =>
          importInto({
            store,
            source: third,
            prompts: guidance({ content: thirdText }),
            reviewed,
          }),
      }),
    ).toBe(failure);
    vi.restoreAllMocks();
    expect(entriesOf({ layout })).toEqual(before);
  });

  it("on the index fails a rule save with nothing changed", () => {
    const { layout, commitRule } = storeWithBackup();
    const before = entriesOf({ layout });
    const failure = failOpenOf({ filePath: layout.promptIndex });

    expect(thrownBy({ run: () => commitRule({ pattern: "npm test" }) })).toBe(
      failure,
    );

    vi.restoreAllMocks();
    expect(entriesOf({ layout })).toEqual(before);
  });

  it.each<{
    readonly file: string;
    readonly pathOf: (options: Pick<PromptedStore, "layout">) => string;
  }>([
    {
      file: "copy",
      pathOf: ({ layout }) => promptCopyPath({ layout, content: secondText }),
    },
    { file: "index", pathOf: ({ layout }) => layout.promptIndex },
  ])("on the $file leaves the session alive", async ({ pathOf }) => {
    const adapter = await inProcessAdapterConnection({ directories });
    audits.push(adapter.audit);
    const { connection, layout, stateRoot } = adapter;
    importSource({
      stateRoot,
      source: teamPolicySource({
        directory: stateRoot,
        promptFile: declaredPath,
      }),
      prompts: guidance({ content: secondText }),
    });
    const registration = requestMessage({
      method: "session.register",
      requestId: 0,
    });
    expect(
      registerSession({
        request: {
          ...registration,
          params: { ...registration.params, startupCwd: stateRoot },
        },
        connection,
      }),
    ).toMatchObject({ ok: true });
    failOpenOf({ filePath: pathOf({ layout }) });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const promptSection = async () => {
      const answer = await handleSessionPrompt({
        request: requestMessage({ method: "session.prompt", requestId: 1 }),
        connection,
      });
      if (!answer.ok) throw new Error(JSON.stringify(answer));
      return answer.result.promptSection;
    };

    expect(await promptSection()).toContain(
      guardPromptLines.promptFileUnavailable,
    );

    vi.restoreAllMocks();
    expect(await promptSection()).toContain(secondText.trim());
  });
});

describe("the prompt index", () => {
  /** Give each source in the index more prompt files, at `paths`. */
  function addEntries({
    index,
    paths,
  }: {
    readonly index: string;
    readonly paths: readonly string[];
  }) {
    const revision = promptRevision({ content: firstText });
    const entries = paths.map((each) =>
      JSON.stringify({ declaredPath: each, revision }),
    );
    fs.writeFileSync(
      index,
      fs
        .readFileSync(index, "utf8")
        .replaceAll('"prompts":[', `"prompts":[${entries.join(",")},`),
    );
  }

  it("absent, as in a store from before it existed, leaves every prompt missing and the store usable", () => {
    const { layout, store } = storeWithBackup();
    fs.rmSync(layout.promptIndex);

    expect(store.state()).toEqual(usableStatus({ source: second }));
    expect(store.reviewed().prompts).toEqual([]);
    expect(() => readFor({ store, source: second })).toThrow(declaredPath);
  });

  it.each<IndexDamage>([
    {
      problem: "from a newer Guard",
      damage: ({ index }) =>
        fs.writeFileSync(
          index,
          JSON.stringify({
            version: promptIndexVersion + 1,
            data: { sources: [] },
          }),
        ),
    },
    {
      problem: "naming a copy outside its directory",
      damage: ({ index }) =>
        fs.writeFileSync(
          index,
          fs
            .readFileSync(index, "utf8")
            .replaceAll(promptRevision({ content: secondText }), "../profiles"),
        ),
    },
    {
      problem: "listing more prompt files than a source may declare",
      damage: ({ index }) =>
        addEntries({
          index,
          paths: Array.from({ length: maxPromptFiles }, (_, n) => `/${n}.md`),
        }),
    },
    {
      problem: "listing a path longer than a source may declare",
      damage: ({ index }) =>
        addEntries({ index, paths: [`/${"x".repeat(maxDeclaredPathLength)}`] }),
    },
    ...unusableIndexes,
  ])(
    "costs the prompts, not the store, when it is $problem, and an import repairs it",
    ({ damage }) => {
      const { layout, store, commitRule } = storeWithBackup();
      damage({ index: layout.promptIndex });

      expect(store.state()).toEqual(usableStatus({ source: second }));
      expect(() => readFor({ store, source: second })).toThrow(declaredPath);
      commitRule({ pattern: "npm test" });
      // A save cannot tell which copies are in use, so it removes none.
      expect(copies({ layout })).toEqual(copiesOf(firstText, secondText));

      importInto({
        store,
        source: third,
        prompts: guidance({ content: thirdText }),
      });

      expect(readFor({ store, source: third })).toBe(thirdText);
    },
  );

  it("keeps apart declared paths and prototype keys", () => {
    const { store } = newStore();
    importInto({
      store,
      source: first,
      prompts: guidance({ content: firstText }),
    });

    for (const name of [
      "__proto__",
      "constructor",
      "/team/../team/guidance.md",
    ])
      expect(() =>
        store.readPrompt({
          profile: teamProfile,
          sourceRevision: profileSourceRevision({ source: first }),
          declaredPath: name,
        }),
      ).toThrow(name);
  });
});

describe("a change that fails part way", () => {
  const install = ({ store }: Pick<PromptedStore, "store">) =>
    importInto({
      store,
      source: third,
      prompts: guidance({ content: thirdText }),
    });
  /** The same source, so only the prompt file is at stake. */
  const installPromptOnly = ({ store }: Pick<PromptedStore, "store">) =>
    importInto({
      store,
      source: second,
      prompts: guidance({ content: thirdText }),
    });

  type Failure = {
    readonly step: string;
    readonly failure: Error;
    readonly fail: (options: Pick<PromptedStore, "layout">) => unknown;
  };
  const copyUnwritten: Failure = {
    step: "the copy cannot be written",
    failure: diskFullError,
    fail: () => failWriteOf({ content: thirdText }),
  };
  const copyUnplaced: Failure = {
    step: "the copy cannot be put in place",
    failure: renameError,
    fail: ({ layout }) =>
      failRenameTo({
        filePath: promptCopyPath({ layout, content: thirdText }),
      }),
  };
  const indexUnplaced: Failure = {
    step: "the index cannot be put in place",
    failure: renameError,
    fail: ({ layout }) =>
      failRenameTo({ filePath: layout.promptIndex, firstOnly: true }),
  };
  const sourceUnplaced: Failure = {
    step: "the source cannot be put in place",
    failure: renameError,
    fail: ({ layout }) => failRenameTo({ filePath: layout.profilesFile }),
  };
  /** Each change, with the steps whose failure undoes all of it. */
  const undone: readonly {
    readonly change: string;
    readonly run: (options: PromptedStore) => void;
    readonly steps: readonly Failure[];
  }[] = [
    {
      change: "an import",
      run: install,
      steps: [copyUnwritten, copyUnplaced, indexUnplaced, sourceUnplaced],
    },
    {
      change: "an import of the backup's source with new text",
      run: ({ store }) =>
        importInto({
          store,
          source: first,
          prompts: guidance({ content: thirdText }),
        }),
      steps: [sourceUnplaced],
    },
    {
      change: "a prompt-only import",
      run: installPromptOnly,
      steps: [copyUnwritten, copyUnplaced, indexUnplaced],
    },
    {
      change: "a rule save",
      run: ({ commitRule }) => commitRule({ pattern: "npm test" }),
      steps: [indexUnplaced, sourceUnplaced],
    },
    {
      change: "a restore",
      run: ({ store }) => restoreInto({ store }),
      steps: [sourceUnplaced],
    },
  ];

  it.each(
    undone.flatMap(({ steps, ...change }) =>
      steps.map((step) => ({ ...step, ...change })),
    ),
  )(
    "leaves the source and the backup their prompt files when $step in $change",
    ({ fail, failure, run }) => {
      const prompted = storeWithBackup();
      const { layout, store } = prompted;
      const index = storedPrompts({ layout });
      fail({ layout });

      expect(thrownBy({ run: () => run(prompted) })).toBe(failure);

      vi.restoreAllMocks();
      expect(store.state()).toEqual(usableStatus({ source: second }));
      expect(readFor({ store, source: second })).toBe(secondText);
      expect(store.backup()).toMatchObject({
        source: first,
        prompts: guidance({ content: firstText }),
      });
      expect(storedPrompts({ layout })).toEqual(index);
    },
  );

  it("keeps the new text of a prompt-only import whose source, already on disk, cannot be put in place", () => {
    const { layout, store } = storeWithBackup();
    sourceUnplaced.fail({ layout });

    expect(
      thrownBy({ run: () => installPromptOnly({ store }) }),
    ).toBeInstanceOf(ProfileSourceReplacedError);

    vi.restoreAllMocks();
    expect(store.state()).toEqual(usableStatus({ source: second }));
    expect(readFor({ store, source: second })).toBe(thirdText);
    expect(readFor({ store, source: first })).toBe(firstText);
  });

  it.each<IndexDamage>([
    { problem: "absent", damage: ({ index }) => fs.rmSync(index) },
    ...unusableIndexes,
  ])(
    "leaves everything as it was when the source cannot be put in place and the index was $problem",
    ({ damage }) => {
      const { layout, store } = storeWithBackup();
      damage({ index: layout.promptIndex });
      const before = entriesOf({ layout });
      sourceUnplaced.fail({ layout });

      expect(thrownBy({ run: () => install({ store }) })).toBe(renameError);

      vi.restoreAllMocks();
      expect(entriesOf({ layout })).toEqual({
        ...before,
        // Nothing lists it, so a later change removes it.
        [promptCopyPath({ layout, content: thirdText })]: thirdText,
      });
    },
  );

  it("leaves the prompt files as they were when it puts an unreadable source back", () => {
    const { layout, store } = storeWithBackup();
    fs.chmodSync(layout.profilesFile, groupReadableMode);
    const index = storedPrompts({ layout });
    // The first only: the undo renames the old source back to that path.
    failRenameTo({ filePath: layout.profilesFile, firstOnly: true });

    expect(thrownBy({ run: () => install({ store }) })).toBeInstanceOf(
      GuardStoreSourceMovedError,
    );

    vi.restoreAllMocks();
    expect(storedPrompts({ layout })).toEqual(index);
    expect(store.backup()).toMatchObject({
      source: first,
      prompts: guidance({ content: firstText }),
    });
    fs.chmodSync(layout.profilesFile, privateFileMode);
    expect(store.state()).toEqual(usableStatus({ source: second }));
    expect(readFor({ store, source: second })).toBe(secondText);
  });

  it("records nothing and writes nothing when the audit log refuses the record", () => {
    const { layout, store, interceptAppend } = storeWithBackup();
    const index = storedPrompts({ layout });
    const refusal = new Error("refused");
    interceptAppend(() => {
      throw refusal;
    });

    expect(thrownBy({ run: () => install({ store }) })).toBe(refusal);

    expect(copies({ layout })).toEqual(copiesOf(firstText, secondText));
    expect(storedPrompts({ layout })).toEqual(index);
  });

  it("keeps the new source's prompt files, and the old ones, when the manifest fails after the source was replaced", () => {
    const { layout, store, interceptAppend } = storeWithBackup();
    interceptAppend(({ event }) => {
      if (event.kind === "store.imported") breakManifest({ layout });
    });

    expect(thrownBy({ run: () => install({ store }) })).toBeInstanceOf(
      ProfileSourceReplacedError,
    );

    for (const [source, text] of [
      [first, firstText],
      [second, secondText],
      [third, thirdText],
    ] as const)
      expect(readFor({ store, source })).toBe(text);
  });
});

describe("a prompt directory that is not private", () => {
  const storeWithOpenPrompts = () => {
    const prompted = storeWithBackup();
    fs.chmodSync(prompted.layout.promptsDirectory, groupReadableDirectoryMode);
    return prompted;
  };

  it("counts its copies as unusable in a review, and refuses an import that carries prompt files before anything is recorded", () => {
    const { layout, store } = storeWithOpenPrompts();
    const everything = () => ({
      entries: entriesOf({ layout }),
      audit: fs
        .readdirSync(layout.auditDirectory)
        .map((name) =>
          fs.readFileSync(path.join(layout.auditDirectory, name), "utf8"),
        ),
    });
    const before = everything();

    expect(store.reviewed()).toMatchObject({ prompts: [{ content: null }] });
    expect(
      thrownBy({
        run: () =>
          importInto({
            store,
            source: third,
            prompts: guidance({ content: thirdText }),
          }),
      }),
    ).toBeInstanceOf(UnsafeDirectoryError);
    expect(everything()).toEqual(before);
  });

  it.each<{
    readonly change: string;
    readonly run: (options: PromptedStore) => void;
  }>([
    { change: "a restore", run: ({ store }) => restoreInto({ store }) },
    {
      change: "a rule save",
      run: ({ commitRule }) => commitRule({ pattern: "npm test" }),
    },
    {
      change: "an import without prompt files",
      run: ({ store }) =>
        importInto({
          store,
          source: JSON.stringify({ profiles: {} }),
          prompts: [],
        }),
    },
  ])("does not stop $change, and keeps every copy", ({ run }) => {
    const prompted = storeWithOpenPrompts();
    const { layout, store } = prompted;
    plantOrphan({ layout });
    const before = copies({ layout });

    run(prompted);

    expect(fs.readFileSync(layout.profilesFile, "utf8")).not.toBe(second);
    expect(store.state()).toMatchObject({ status: "usable" });
    expect(copies({ layout })).toEqual(before);
  });
});

describe("a completed change", () => {
  it("removes only the copies neither the source nor the backup refers to", () => {
    const { layout, store } = storeWithBackup();
    plantOrphan({ layout });
    const other = path.join(layout.promptsDirectory, "notes.txt");
    fs.writeFileSync(other, "Not a copy of the store's");

    importInto({
      store,
      source: third,
      prompts: guidance({ content: thirdText }),
    });

    expect(copies({ layout })).toEqual(
      [...copiesOf(secondText, thirdText), path.basename(other)].sort(),
    );
    expect(() => readFor({ store, source: first })).toThrow(declaredPath);
  });

  it("removes nothing while the backup cannot be read", () => {
    const { layout, store } = storeWithBackup();
    fs.chmodSync(layout.profilesBackup, noAccessMode);

    // The same source, so the backup is left as it is.
    importInto({
      store,
      source: second,
      prompts: guidance({ content: thirdText }),
    });

    fs.chmodSync(layout.profilesBackup, privateFileMode);
    expect(readFor({ store, source: first })).toBe(firstText);
  });

  it("stands when the clean-up after it fails", () => {
    const { layout, store } = storeWithBackup();
    const unlink = fs.unlinkSync;
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (file === promptCopyPath({ layout, content: firstText }))
        throw new Error("EIO");
      unlink(file);
    });

    importInto({
      store,
      source: third,
      prompts: guidance({ content: thirdText }),
    });

    expect(store.state()).toEqual(usableStatus({ source: third }));
    expect(copies({ layout })).toEqual(
      copiesOf(firstText, secondText, thirdText),
    );
  });
});

it("serves the same prompt files after a restart", () => {
  const { layout, audit, approvers } = storeWithBackup();

  const { store } = interceptedStore({
    stateRoot: layout.stateRoot,
    log: audit,
    approvers,
  });

  expect(readFor({ store, source: second })).toBe(secondText);
});
