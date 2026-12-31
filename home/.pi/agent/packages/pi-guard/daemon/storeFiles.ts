import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { isErrnoError } from "../modules/errno";
import { type ReplacedSource } from "../modules/protocol.lib";
import { UnsafeStoreFileError } from "./guardStoreErrors";
import { PrivateFileError, readPrivateRegularFile } from "./privateFile";

// Reading, pinning and setting aside the profile store's files. When each
// is done, and what is recorded, is the store's (`guardStore.ts`).

/**
 * What an unsafe source, or whatever is no file in the backup's place, is
 * renamed to: this, a time, then random bytes.
 */
export const unsafeSourceSuffix = ".unsafe-";

/**
 * The second name an old file keeps until a change is complete: this, a
 * time, then random bytes. Only a crash, or a change that failed part way,
 * leaves one behind, and then it may be the only copy.
 */
const keptFileSuffix = ".kept-";

const asideSuffixBytes = 4;

/**
 * The source a replacement replaces, pinned. A readable one is pinned by its
 * content. An unreadable one is never read, so it is pinned by `identity`:
 * what `lstat` says of the path (which file it is, its type, mode, owner,
 * size, and modification and change times) and a symlink's target text.
 * Replacing it, writing to it or changing its mode changes that. What it
 * does not pin is the content a symlink leads to, which Guard neither reads
 * nor installs.
 */
export type PinnedSource =
  | Exclude<ReplacedSource, { readonly kind: "unreadable" }>
  | (Extract<ReplacedSource, { readonly kind: "unreadable" }> & {
      readonly identity: string;
    });

export type FileRead =
  { readonly found: false } | { readonly found: true; readonly source: string };

/** Read a store file as a private regular file within the size cap. */
export function readStoreFile({
  filePath,
  maxBytes,
}: {
  readonly filePath: string;
  readonly maxBytes: number;
}): FileRead {
  try {
    const read = readPrivateRegularFile({ filePath, maxBytes });
    return read.found
      ? { found: true, source: read.content.toString("utf8") }
      : { found: false };
  } catch (cause) {
    if (!(cause instanceof PrivateFileError)) throw cause;
    throw new UnsafeStoreFileError({ filePath, detail: cause.detail, cause });
  }
}

/**
 * What pins a source that is never read: see `PinnedSource`. A write, a chmod
 * and a rename each move the change time, and no call sets it back. One that
 * went away since it was found unreadable is `none`: the store has changed,
 * so nothing reviewed against the state before that can be installed.
 */
export function pinUnread({
  filePath,
}: {
  readonly filePath: string;
}): PinnedSource {
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    return {
      kind: "unreadable",
      identity: [
        stat.dev,
        stat.ino,
        stat.mode,
        stat.uid,
        stat.gid,
        stat.size,
        stat.mtimeNs,
        stat.ctimeNs,
        stat.isSymbolicLink() ? fs.readlinkSync(filePath) : "",
      ].join(":"),
    };
  } catch (error) {
    // EINVAL: it was a symlink, and is another file by the time it is read.
    if (isErrnoError(error) && ["ENOENT", "EINVAL"].includes(error.code))
      return { kind: "none" };
    throw error;
  }
}

/**
 * A pinned source as approvers may see it: the identity of an unreadable one
 * is the store's own.
 */
export function replacedSource({
  pinned,
}: {
  readonly pinned: PinnedSource;
}): ReplacedSource {
  return pinned.kind === "unreadable" ? { kind: pinned.kind } : pinned;
}

export function samePinnedSource({
  expected,
  actual,
}: {
  readonly expected: PinnedSource;
  readonly actual: PinnedSource;
}): boolean {
  switch (actual.kind) {
    case "none":
      return expected.kind === "none";
    case "readable":
      return (
        expected.kind === "readable" && expected.revision === actual.revision
      );
    case "unreadable":
      return (
        expected.kind === "unreadable" && expected.identity === actual.identity
      );
  }
}

/** A path beside `filePath` that nothing else uses. */
function asidePath({
  filePath,
  suffix,
}: {
  readonly filePath: string;
  readonly suffix: string;
}): string {
  return `${filePath}${suffix}${Date.now()}-${randomBytes(asideSuffixBytes).toString("hex")}`;
}

/**
 * Rename an unsafe file aside, and return how to put it back. It is never
 * opened: a rename does not follow a final symlink and cannot block on a
 * FIFO. It is kept for inspection, never read or deleted.
 */
export function setFileAside({
  filePath,
}: {
  readonly filePath: string;
}): () => void {
  const unsafePath = asidePath({ filePath, suffix: unsafeSourceSuffix });
  fs.renameSync(filePath, unsafePath);
  return () => fs.renameSync(unsafePath, filePath);
}

/** What was in a file's place, while a change puts a new one there. */
export type ReplacedFile = {
  /** Remove the new file, if it is there, and put back what was. */
  readonly undo: () => void;
  /** After the change: remove the second name. Never what was set aside. */
  readonly remove: () => void;
};

/**
 * Make `filePath` ready for a new file to be renamed there, losing nothing:
 * a `usable` file keeps a second name, and anything else there is set aside,
 * since a directory would block the rename. The caller registers `undo`
 * before it puts the new file in place, and flushes the directory after it.
 */
export function makeWayFor({
  filePath,
  usable,
}: {
  readonly filePath: string;
  /** Whether what is there, if anything is, is a file worth keeping. */
  readonly usable: boolean;
}): ReplacedFile {
  const removeNew = () => fs.rmSync(filePath, { force: true });
  const keepNothing = () => undefined;
  if (!isPresent({ filePath })) return { undo: removeNew, remove: keepNothing };
  if (usable) return keepSecondName({ filePath });
  const putBack = setFileAside({ filePath });
  return {
    undo: () => {
      // First, because a directory cannot be renamed over a file. If this
      // throws, what was set aside stays there.
      removeNew();
      putBack();
    },
    remove: keepNothing,
  };
}

/**
 * Give a file a second name, so replacing it cannot lose it. A hard link:
 * the file is never absent, and no disk space is needed.
 */
function keepSecondName({
  filePath,
}: {
  readonly filePath: string;
}): ReplacedFile {
  const keptPath = asidePath({ filePath, suffix: keptFileSuffix });
  fs.linkSync(filePath, keptPath);
  const remove = () => fs.rmSync(keptPath, { force: true });
  return {
    undo: () => {
      fs.renameSync(keptPath, filePath);
      // While both still name one file, that rename does nothing.
      remove();
    },
    remove,
  };
}

export function isPresent({
  filePath,
}: {
  readonly filePath: string;
}): boolean {
  return fs.lstatSync(filePath, { throwIfNoEntry: false }) !== undefined;
}
