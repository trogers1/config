import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, toUSVString } from "node:util";
import { Type, type Static } from "typebox";
import { type ProfileConfigSnapshot } from "../modules/core.lib";
import {
  maximumPromptFileBytes,
  ProfilePromptFileError,
  type ReadPromptFile,
} from "../modules/engine.lib";
import { isErrnoError } from "../modules/errno";
import { type guardLayoutFor } from "../modules/guardLayout";
import { type MethodParams, type MethodResult } from "../modules/protocol.lib";
import { fsyncDirectory, stageFile, type StagedFile } from "./durableFiles";
import {
  GuardStorePromptMissingError,
  GuardStorePromptRefusedError,
} from "./guardStoreErrors";
import { PrivateFileError, readPrivateRegularFile } from "./privateFile";
import {
  UnsafeDirectoryError,
  assertPrivateDirectory,
  ensurePrivateDirectory,
} from "./runDirectory";
import {
  StateFileError,
  readStateFile,
  stageStateFile,
  writeStateFile,
} from "./stateFiles";
import {
  isPresent,
  makeWayFor,
  setFileAside,
  type ReplacedFile,
} from "./storeFiles";

// The prompt files the profile store keeps. An approver reviews their text
// with the source that declares them, and the daemon serves that text: the
// path a profile declares is only a name here, and is never opened.
//
// Each text is `store/prompts/<sha256>.md`, never modified once written.
// `state/prompts.json` maps a source's revision, the current one's and the
// backup's, to its declared paths and the hash of each one's text. A copy or
// an index that cannot be used costs those prompt files, never the store.

/** The index's file version (D22). */
export const promptIndexVersion = 1;

// The index is read back under both limits: lowering either makes an index
// that holds more unusable, and so every prompt file it lists.

/** The most prompt files one source may declare. */
export const maxPromptFiles = 32;

/** The longest declared path, in UTF-16 units: macOS's `PATH_MAX`. */
export const maxDeclaredPathLength = 1024;

/**
 * The most bytes the index may hold: well over three sources (the old, its
 * backup and the new) with the most, and the longest, declared paths.
 */
const promptIndexBytes = 1024 * 1024;

/** A sha256 in hex, for a pattern that anchors it. */
const hashPattern = "[0-9a-f]{64}";
const copySuffix = ".md";
/** Decides what the cleanup may delete, so it matches a whole name. */
const copyNamePattern = new RegExp(`^${hashPattern}\\.md$`, "u");

const promptRevisionSchema = Type.Object(
  {
    declaredPath: Type.String({
      minLength: 1,
      maxLength: maxDeclaredPathLength,
    }),
    /** The sha256 of the text, in hex, which also names its copy. */
    revision: Type.String({ pattern: `^${hashPattern}$` }),
  },
  { additionalProperties: false },
);

const promptIndexSchema = Type.Object(
  {
    // An array, not an object: a path such as `__proto__` is only a value.
    sources: Type.Array(
      Type.Object(
        {
          sourceRevision: Type.String({ minLength: 1 }),
          prompts: Type.Array(promptRevisionSchema, {
            maxItems: maxPromptFiles,
          }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

type PromptRevision = Static<typeof promptRevisionSchema>;
type PromptIndex = Static<typeof promptIndexSchema>;

/** A declared path and the text to keep for it, as an import carries them. */
export type PromptContent = Extract<
  MethodParams<"store.review">["change"],
  { readonly kind: "import" }
>["prompts"][number];

/** A prompt file the index lists; `content` is `null` for an unusable copy. */
export type StoredPrompt = Readonly<PromptRevision> & {
  readonly content: string | null;
};

/** The prompt files installed with a source. */
type InstalledPrompts = {
  readonly prompts: readonly PromptContent[];
  /** Paths the source declares that are left with no text, as reviewed. */
  readonly missing: readonly string[];
};

/** What a change of source does to the prompt files. */
export type PromptChange =
  | ({ readonly kind: "install" } & InstalledPrompts)
  /** Attach those of another source, a rule save's, to the new one. */
  | { readonly kind: "carry"; readonly from: string }
  /** The new source has its own already: it is the backup. */
  | { readonly kind: "keep" };

/**
 * The revisions of the source and the backup on disk; `undefined` when one
 * cannot be read, so nothing can be said to be unused.
 */
type ReferencedSources = () => readonly string[] | undefined;

/**
 * A change to the prompt files, written beside its targets. Publishing puts
 * the copies in place, then the index, which still lists the old ones.
 */
type StagedPrompts = StagedFile & {
  /** Put the old index back. Copies left unreferenced are removed later. */
  readonly undo: () => void;
  /** After the whole change: remove what nothing refers to any more. */
  readonly tidy: () => void;
};

const contentRevision = ({ content }: Pick<PromptContent, "content">) =>
  createHash("sha256").update(content).digest("hex");

/** The hash of each text there is, by declared path. */
export function promptRevisions({
  prompts,
}: {
  readonly prompts: readonly (PromptContent | StoredPrompt)[];
}): PromptRevision[] {
  return prompts.flatMap(({ declaredPath, content }) =>
    content === null
      ? []
      : [{ declaredPath, revision: contentRevision({ content }) }],
  );
}

/** The prompt file each profile of a source declares itself. */
export function declaredPromptFiles({
  snapshot,
}: {
  readonly snapshot: ProfileConfigSnapshot;
}): MethodResult<"store.review">["promptFiles"] {
  return snapshot.declarations.flatMap(
    ({ profile, definition: { promptFile } }) =>
      typeof promptFile === "string"
        ? [{ profile, declaredPath: promptFile }]
        : [],
  );
}

/** Each distinct path a source's profiles declare a prompt file at. */
const declaredPromptPaths = ({
  snapshot,
}: {
  readonly snapshot: ProfileConfigSnapshot;
}): ReadonlySet<string> =>
  new Set(
    declaredPromptFiles({ snapshot }).map(({ declaredPath }) => declaredPath),
  );

/** A prompt file on both sides of a change; `null` for no usable text. */
export type PromptDiff = MethodResult<"store.reviewPrompt">;

/**
 * Every prompt file that has text on either side of a change, or that
 * `after`, the source installed, declares.
 */
export function diffPrompts({
  before,
  after,
  snapshot,
}: {
  readonly before: readonly StoredPrompt[];
  readonly after: readonly (PromptContent | StoredPrompt)[];
  /** The source to be installed. */
  readonly snapshot: ProfileConfigSnapshot;
}): readonly PromptDiff[] {
  const textBefore = new Map(
    before.map(({ declaredPath, content }) => [declaredPath, content]),
  );
  const textAfter = new Map(
    after.map(({ declaredPath, content }) => [declaredPath, content]),
  );
  return [
    ...new Set([
      ...textBefore.keys(),
      ...textAfter.keys(),
      ...declaredPromptPaths({ snapshot }),
    ]),
  ].map((declaredPath) => ({
    declaredPath,
    before: textBefore.get(declaredPath) ?? null,
    after: textAfter.get(declaredPath) ?? null,
  }));
}

/**
 * The prompt files a draft installs. Its own profile's has the text given or,
 * with none given, the stored text of that path. Every other profile keeps
 * its stored text; one with no usable copy stays without, listed in `missing`.
 * Throws `GuardStorePromptMissingError` when the draft's own has neither, and
 * `GuardStorePromptRefusedError` for text given for any other path, which the
 * draft did not ask to change.
 */
export function draftPromptContents({
  snapshot,
  profile,
  given,
  stored,
}: {
  /** The source to be installed. */
  readonly snapshot: ProfileConfigSnapshot;
  readonly profile: string;
  readonly given: readonly PromptContent[];
  readonly stored: readonly StoredPrompt[];
}): InstalledPrompts {
  const own = declaredPromptFiles({ snapshot }).find(
    (file) => file.profile === profile,
  )?.declaredPath;
  const other = given.find(({ declaredPath }) => declaredPath !== own);
  if (other !== undefined)
    throw new GuardStorePromptRefusedError({
      detail: `The prompt file '${other.declaredPath}' is not the one profile '${profile}' declares`,
    });
  const givenPaths = new Set(given.map(({ declaredPath }) => declaredPath));
  const storedText = new Map(
    stored.map(({ declaredPath, content }) => [declaredPath, content]),
  );
  const prompts = [...given];
  const missing: string[] = [];
  for (const declaredPath of declaredPromptPaths({ snapshot })) {
    if (givenPaths.has(declaredPath)) continue;
    const content = storedText.get(declaredPath) ?? null;
    if (content !== null) prompts.push({ declaredPath, content });
    else if (declaredPath === own)
      throw new GuardStorePromptMissingError({ declaredPaths: [declaredPath] });
    else missing.push(declaredPath);
  }
  assertPromptContents({ snapshot, prompts, missing });
  return { prompts, missing };
}

/**
 * Require exactly one storable text for each path the source declares, but
 * for those known to be `missing`, and none for any other. Paths are compared
 * as they are spelled. Throws `GuardStorePromptMissingError` or
 * `GuardStorePromptRefusedError`.
 */
export function assertPromptContents({
  snapshot,
  prompts,
  missing: knownMissing,
}: InstalledPrompts & {
  readonly snapshot: ProfileConfigSnapshot;
}): void {
  const declared = declaredPromptPaths({ snapshot });
  if (declared.size > maxPromptFiles)
    throw new GuardStorePromptRefusedError({
      detail: `The source declares ${declared.size} prompt files, over the ${maxPromptFiles} limit`,
    });
  const given = new Set<string>();
  for (const { declaredPath, content } of prompts) {
    const refuse = (problem: string) =>
      new GuardStorePromptRefusedError({
        detail: `The prompt file '${declaredPath}' ${problem}`,
      });
    if (!declared.has(declaredPath))
      throw refuse("is declared by no profile in the source");
    if (given.has(declaredPath)) throw refuse("was given more than one text");
    given.add(declaredPath);
    if (declaredPath.length > maxDeclaredPathLength)
      throw refuse(`has a path over ${maxDeclaredPathLength} characters`);
    if (toUSVString(content) !== content)
      throw refuse("is not well-formed Unicode");
    const bytes = Buffer.byteLength(content);
    if (bytes > maximumPromptFileBytes)
      throw refuse(
        `is ${bytes} bytes, over the ${maximumPromptFileBytes} limit`,
      );
  }
  const missing = [...declared].filter(
    (each) => !given.has(each) && !knownMissing.includes(each),
  );
  if (missing.length > 0)
    throw new GuardStorePromptMissingError({ declaredPaths: missing });
}

/** Whether two sets of stored prompt files are the same to an approver. */
export function sameStoredPrompts({
  expected,
  actual,
}: {
  readonly expected: readonly StoredPrompt[];
  readonly actual: readonly StoredPrompt[];
}): boolean {
  return isDeepStrictEqual(expected, actual);
}

/** Stored prompt files as an error may name them: never their text. */
export function promptNames({
  prompts,
}: {
  readonly prompts: readonly StoredPrompt[];
}) {
  return prompts.map(({ declaredPath, revision, content }) => ({
    declaredPath,
    revision,
    usable: content !== null,
  }));
}

export type PromptStore = ReturnType<typeof createPromptStore>;

/** The prompt files under one state root. Every use reads the disk again. */
export function createPromptStore({
  layout: { promptsDirectory, promptIndex },
}: {
  readonly layout: Pick<
    ReturnType<typeof guardLayoutFor>,
    "promptsDirectory" | "promptIndex"
  >;
}) {
  const indexFile = {
    filePath: promptIndex,
    version: promptIndexVersion,
    schema: promptIndexSchema,
    maxBytes: promptIndexBytes,
  };
  const copyPath = ({ revision }: Pick<PromptRevision, "revision">) =>
    path.join(promptsDirectory, `${revision}${copySuffix}`);

  /**
   * The index: empty when there is none, `undefined` when unusable.
   *
   * A system error is thrown as it is, and only `readPrompt` turns it into a
   * prompt that is unavailable. A review and a commit must fail on it: read as
   * "none stored" it could match at both, so a restore would bring back a
   * prompt the review showed as missing, and `stage` would set a good index
   * aside.
   */
  function readIndex(): PromptIndex | undefined {
    try {
      const read = readStateFile(indexFile);
      return read.found ? read.data : { sources: [] };
    } catch (error) {
      if (
        error instanceof StateFileError ||
        error instanceof UnsafeDirectoryError
      )
        return undefined;
      throw error;
    }
  }

  /** The text of a copy, checked against its hash, or why it has none. */
  function readCopy({
    revision,
  }: Pick<PromptRevision, "revision">):
    | { readonly content: string }
    | { readonly content: null; readonly problem: string } {
    try {
      assertPrivateDirectory({ directory: promptsDirectory });
      const read = readPrivateRegularFile({
        filePath: copyPath({ revision }),
        maxBytes: maximumPromptFileBytes,
      });
      if (!read.found) return { content: null, problem: "is missing" };
      const content = read.content.toString("utf8");
      return contentRevision({ content }) === revision
        ? { content }
        : { content: null, problem: "is not the text that was reviewed" };
    } catch (error) {
      if (error instanceof PrivateFileError)
        return {
          content: null,
          problem: `cannot be read safely (${error.problem})`,
        };
      if (error instanceof UnsafeDirectoryError)
        return { content: null, problem: "is in a directory that is unsafe" };
      // The code only: the message names the store's file.
      if (isErrnoError(error))
        return { content: null, problem: `cannot be read (${error.code})` };
      throw error;
    }
  }

  const entriesOf = ({
    sourceRevision,
    index = readIndex(),
  }: {
    readonly sourceRevision: string;
    readonly index?: PromptIndex | undefined;
  }): readonly PromptRevision[] =>
    index?.sources.find((source) => source.sourceRevision === sourceRevision)
      ?.prompts ?? [];

  /** The prompt files kept for a source, each with its text. */
  const promptsOf = ({
    sourceRevision,
  }: {
    readonly sourceRevision: string;
  }): readonly StoredPrompt[] =>
    entriesOf({ sourceRevision }).map((entry) => ({
      ...entry,
      content: readCopy(entry).content,
    }));

  /**
   * The reviewed text of a prompt file `profile` declares in the source with
   * `sourceRevision`. Throws `ProfilePromptFileError`, naming the declared
   * path and never a file of the store's.
   */
  function readPrompt({
    profile,
    declaredPath,
    sourceRevision,
  }: Parameters<ReadPromptFile>[0]): string {
    const unusable = ({
      problem,
      cause,
    }: {
      readonly problem: string;
      readonly cause?: unknown;
    }) =>
      new ProfilePromptFileError({
        message: `Profile '${profile}' prompt file '${declaredPath}' cannot be used: the store's ${problem}`,
        cause,
      });
    let entries: readonly PromptRevision[];
    try {
      entries = entriesOf({ sourceRevision });
    } catch (cause) {
      if (!isErrnoError(cause)) throw cause;
      throw unusable({
        problem: `prompt index cannot be read (${cause.code})`,
        cause,
      });
    }
    const entry = entries.find((each) => each.declaredPath === declaredPath);
    if (entry === undefined) throw unusable({ problem: "copy is missing" });
    const copy = readCopy(entry);
    if (copy.content === null)
      throw unusable({ problem: `copy ${copy.problem}` });
    return copy.content;
  }

  /** Remove index entries, then copies, that no source on disk refers to. */
  function removeUnused({
    referenced,
  }: {
    readonly referenced: ReferencedSources;
  }): void {
    const revisions = referenced();
    const index = readIndex();
    if (revisions === undefined || index === undefined) return;
    const sources = index.sources.filter(({ sourceRevision }) =>
      revisions.includes(sourceRevision),
    );
    if (sources.length !== index.sources.length)
      writeStateFile({ ...indexFile, data: { sources } });
    if (!isPresent({ filePath: promptsDirectory })) return;
    assertPrivateDirectory({ directory: promptsDirectory });
    const used = new Set(
      sources.flatMap(({ prompts }) =>
        prompts.map((each) => path.basename(copyPath(each))),
      ),
    );
    for (const name of fs.readdirSync(promptsDirectory))
      if (copyNamePattern.test(name) && !used.has(name))
        fs.unlinkSync(path.join(promptsDirectory, name));
  }

  /** The new source's entries, or `undefined` to leave the index alone. */
  function newEntries({
    change,
    index,
  }: {
    readonly change: PromptChange;
    readonly index: PromptIndex | undefined;
  }): readonly PromptRevision[] | undefined {
    switch (change.kind) {
      case "install":
        return promptRevisions(change);
      case "carry":
        // An unusable index is left for an import to replace: writing over
        // it could lose what it lists.
        return index === undefined
          ? undefined
          : entriesOf({ sourceRevision: change.from, index });
      case "keep":
        return undefined;
    }
  }

  /**
   * Write what installing the source `sourceRevision` changes, beside its
   * targets. The index staged lists the new source's prompt files as well as
   * those of the source and the backup on disk, so whichever source a
   * failure or a crash leaves still has its own. The exception is a source
   * already on disk, as the source or the backup, that is installed again
   * with other text: its entry lists this change's prompt files, so a crash
   * or a failed undo can leave it with the new reviewed text. The old mapping
   * is then only in the index's `.kept-` second name.
   */
  function stage({
    sourceRevision,
    change,
    referenced,
  }: {
    readonly sourceRevision: string;
    readonly change: PromptChange;
    readonly referenced: ReferencedSources;
  }): StagedPrompts {
    const index = readIndex();
    const entries = newEntries({ change, index });
    const copies: { readonly file: StagedFile; readonly filePath: string }[] =
      [];
    let newIndex: StagedFile | undefined;
    const discard = () => {
      for (const { file } of copies) file.discard();
      newIndex?.discard();
    };
    try {
      if (change.kind === "install" && change.prompts.length > 0) {
        ensurePrivateDirectory({ directory: promptsDirectory });
        for (const { content } of change.prompts) {
          const filePath = copyPath({ revision: contentRevision({ content }) });
          copies.push({ file: stageFile({ filePath, content }), filePath });
        }
      }
      if (entries !== undefined) {
        const onDisk = referenced();
        const sources = [
          ...(index?.sources ?? []).filter(
            (source) =>
              source.sourceRevision !== sourceRevision &&
              (onDisk?.includes(source.sourceRevision) ?? true),
          ),
          { sourceRevision, prompts: [...entries] },
        ];
        newIndex = stageStateFile({ ...indexFile, data: { sources } });
      }
    } catch (error) {
      discard();
      throw error;
    }
    let oldIndex: ReplacedFile | undefined;
    return {
      publish: () => {
        for (const { file, filePath } of copies) {
          // A directory there would block the rename, and so every import.
          if (
            fs.lstatSync(filePath, { throwIfNoEntry: false })?.isDirectory() ===
            true
          )
            setFileAside({ filePath });
          file.publish();
        }
        if (newIndex === undefined) return;
        oldIndex = makeWayFor({
          filePath: promptIndex,
          usable: index !== undefined,
        });
        newIndex.publish();
      },
      undo: () => {
        if (oldIndex === undefined) return;
        oldIndex.undo();
        fsyncDirectory({ directory: path.dirname(promptIndex) });
      },
      discard,
      tidy: () => {
        oldIndex?.remove();
        // What an unusable index listed is unknown, so nothing is unused.
        if (index !== undefined) removeUnused({ referenced });
      },
    };
  }

  return { promptsOf, readPrompt, stage };
}
