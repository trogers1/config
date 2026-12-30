import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { toUSVString } from "node:util";
import { Type } from "typebox";
import {
  ProfileConfigConflictError,
  ProfileSourceReplacedError,
  loadProfileConfigSnapshot,
  profileSourceRevision,
  type ProfileConfigSnapshot,
  type ProfileSourceWriter,
  type RuntimeInputs,
} from "../modules/core.lib";
import { isErrnoError } from "../modules/errno";
import { guardLayoutFor } from "../modules/guardLayout";
import {
  type Attestation,
  type ReplacedSource,
  type StoreFailureCode,
  type StoreStatus,
} from "../modules/protocol.lib";
import { type AuditLog } from "./auditLog";
import { type AuditEvent } from "./auditRecords";
import { fsyncDirectory, stageFile, type StagedFile } from "./durableFiles";
import { type Limits } from "./limits";
import { appendOrLog, logLifecycle } from "./log";
import { PrivateFileError, readPrivateRegularFile } from "./privateFile";
import { UnsafeDirectoryError, assertPrivateDirectory } from "./runDirectory";
import { StateFileError, readStateFile, stageStateFile } from "./stateFiles";

// D21, D31: the daemon's profile store. `store/profiles.jsonc` is the source
// of truth; the manifest in `state/store.json` records the revision the daemon
// last committed or imported. Every use re-reads the source and compares it
// with the manifest, so an edit the daemon did not make fails the store closed
// (D31) and a restart cannot adopt it: the manifest outlives the process.
//
// Nothing about a failure is kept in memory: it is derived from the files on
// every use, so a running daemon and a restarted one always agree. A failed
// store recovers when the source is replaced from an import or restored from
// the backup (or put back byte for byte, which matches the manifest again);
// nothing is guessed. The daemon is the only writer
// and is single-threaded, so each commit runs synchronously end to end and
// needs no lock. Two daemons on one store are excluded by the live-socket
// refusal, not here.

/**
 * What an unsafe source, or whatever is no file in the backup's place, is
 * renamed to: this, a time, then random bytes.
 */
export const unsafeSourceSuffix = ".unsafe-";

/**
 * The second name the old backup keeps until a change is complete: this, a
 * time, then random bytes. Only a crash, or a change that failed part way,
 * leaves one behind, and then it may be the only copy.
 */
const keptBackupSuffix = ".kept-";
const asideSuffixBytes = 4;

/** The manifest's file version (D22). */
export const storeManifestVersion = 1;

/** What the manifest records: the revision the daemon last wrote. */
export const storeManifestSchema = Type.Object(
  { revision: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

/**
 * The store's state, which is what approvers are told. A usable store has a
 * verified source (or none yet, on first run, when the shipped profiles
 * serve). `revision` is the source's revision, and an absent source hashes
 * like an empty one. A failure's diagnostic names paths, so it is not here:
 * `GuardStoreFailedError` carries it to the audit log.
 */
export type GuardStoreState = StoreStatus;

/**
 * The source a replacement replaces, pinned. A readable one is pinned by its
 * content. An unreadable one is never read, so it is pinned by `identity`:
 * what `lstat` says of the path (which file it is, its type, mode, owner,
 * size, and modification and change times) and a symlink's target text.
 * Replacing it, writing to it or changing its mode changes that. What it
 * does not pin is the content a symlink leads to, which Guard neither reads
 * nor installs.
 */
type PinnedSource =
  | Exclude<ReplacedSource, { readonly kind: "unreadable" }>
  | (Extract<ReplacedSource, { readonly kind: "unreadable" }> & {
      readonly identity: string;
    });

/**
 * The store as an approver reviewed it: what a replacement must still find.
 * The state alone is not enough, because two different edits fail the store
 * with the same code.
 */
export type ReviewedStore = {
  readonly state: GuardStoreState;
  readonly replaces: PinnedSource;
};

/**
 * The lifecycle code logged when the store cannot be inspected after a change
 * that failed, whether or not it replaced the source.
 */
const storeInspectionFailedCode = "store_inspection_failed";

/** The lifecycle code logged when a file a change left could not be tidied. */
const storeCleanupFailedCode = "store_cleanup_failed";

/** The store is failed: nothing is served from it or committed to it. */
export class GuardStoreFailedError extends Error {
  readonly code: StoreFailureCode;
  readonly detail: string;

  constructor({
    code,
    detail,
    cause,
  }: {
    readonly code: StoreFailureCode;
    readonly detail: string;
    readonly cause?: unknown;
  }) {
    super(`The profile store is failed (${code}): ${detail}`, { cause });
    this.name = "GuardStoreFailedError";
    this.code = code;
    this.detail = detail;
  }
}

/** A store file cannot be read safely. */
class UnsafeStoreFileError extends Error {
  readonly filePath: string;
  readonly detail: string;

  constructor({
    filePath,
    detail,
    cause,
  }: {
    readonly filePath: string;
    readonly detail: string;
    readonly cause: PrivateFileError;
  }) {
    super(`Refusing to read ${filePath}: ${detail}`, { cause });
    this.name = "UnsafeStoreFileError";
    this.filePath = filePath;
    this.detail = detail;
  }
}

/** The store, or its backup, is not as the caller reviewed it. */
export class GuardStoreStateChangedError extends Error {
  constructor({
    expected,
    actual,
  }: {
    readonly expected: unknown;
    readonly actual: unknown;
  }) {
    super(
      `The profile store changed since it was reviewed (expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)})`,
    );
    this.name = "GuardStoreStateChangedError";
  }
}

/**
 * A change failed after an unreadable source was set aside. It was put back,
 * if it could be, but the move changed what pins it, so a review of it no
 * longer holds.
 */
export class GuardStoreSourceMovedError extends Error {
  constructor({
    profilesFile,
    cause,
  }: {
    readonly profilesFile: string;
    readonly cause: unknown;
  }) {
    super(`The change failed after ${profilesFile} was set aside`, { cause });
    this.name = "GuardStoreSourceMovedError";
  }
}

/**
 * The source and its manifest are in place, but the audit log did not take
 * the record that the store recovered. A log that failed a write stays
 * failed, so only a restarted daemon can use the store.
 */
export class GuardStoreRecoveryUnrecordedError extends ProfileSourceReplacedError {
  constructor(
    input: ConstructorParameters<typeof ProfileSourceReplacedError>[0],
  ) {
    super(input);
    this.name = "GuardStoreRecoveryUnrecordedError";
  }
}

/** There is no backup to restore. */
export class GuardStoreBackupMissingError extends Error {
  constructor({ backupPath }: { readonly backupPath: string }) {
    super(`There is no profile backup at ${backupPath}`);
    this.name = "GuardStoreBackupMissingError";
  }
}

/** A source over `storeSourceBytes` would not be readable back. */
export class GuardStoreSourceTooLargeError extends Error {
  constructor({
    bytes,
    maxBytes,
  }: {
    readonly bytes: number;
    readonly maxBytes: number;
  }) {
    super(`The profile source is ${bytes} bytes, over the ${maxBytes} limit`);
    this.name = "GuardStoreSourceTooLargeError";
  }
}

/** The backup cannot be read safely, so it cannot be restored. */
export class GuardStoreBackupUnsafeError extends Error {
  constructor({ cause }: { readonly cause: UnsafeStoreFileError }) {
    super(`The profile backup cannot be restored: ${cause.message}`, { cause });
    this.name = "GuardStoreBackupUnsafeError";
  }
}

/**
 * The source holds an unpaired surrogate. JSON can carry one and UTF-8
 * cannot, so the file written would not be the text that was checked.
 */
export class GuardStoreSourceNotWellFormedError extends Error {
  constructor() {
    super("The profile source is not well-formed Unicode");
    this.name = "GuardStoreSourceNotWellFormedError";
  }
}

/** A commit named a file other than the store's own. */
export class GuardStorePathError extends Error {
  constructor({
    configPath,
    profilesFile,
  }: {
    readonly configPath: string;
    readonly profilesFile: string;
  }) {
    super(`The store commits only to ${profilesFile}, not to '${configPath}'`);
    this.name = "GuardStorePathError";
  }
}

/** The source the store serves: `undefined` on first run, before any commit. */
type VerifiedSource = {
  readonly source: string | undefined;
  readonly revision: string;
};

/** What a commit callback runs the core's commit functions with. */
type StoreCommitContext = {
  readonly configPath: string;
  readonly writer: ProfileSourceWriter;
};

/** What an import and a restore both need. */
type ReplacementInput = {
  readonly runtimeInputs: RuntimeInputs;
  /** The store the approver reviewed, from `reviewed`. */
  readonly reviewed: ReviewedStore;
  readonly attestation: Attestation;
};

/** What a replacement installed. */
type Replacement = { readonly revision: string };

export type GuardStore = {
  /** Verify the source against the manifest now. */
  readonly state: () => GuardStoreState;
  /**
   * The store as it is now, for an approver to review and a replacement to
   * check again, with the readable source it pins (`undefined` for none).
   * That source is verified only when the state is usable. Throws
   * `UnsafeDirectoryError` as a replacement would.
   */
  readonly reviewed: () => ReviewedStore & {
    readonly source: string | undefined;
  };
  /**
   * The backup a restore would install. Throws `GuardStoreBackupMissingError`
   * or `GuardStoreBackupUnsafeError` when there is none it can read, and
   * `UnsafeDirectoryError` as a restore does.
   */
  readonly backup: () => { readonly source: string; readonly revision: string };
  /**
   * Load a source of this store, verified by the caller, as a profile file;
   * `undefined` is a first run's. Throws `ProfileConfigLoadError`.
   */
  readonly loadSource: ({
    source,
    runtimeInputs,
  }: {
    readonly source: string | undefined;
    readonly runtimeInputs: RuntimeInputs;
  }) => ProfileConfigSnapshot;
  /**
   * Check that a source could be installed, as a replacement does first:
   * well-formed, within the size cap, and loading as a profile file.
   */
  readonly loadCandidate: ({
    source,
    runtimeInputs,
  }: {
    readonly source: string;
    readonly runtimeInputs: RuntimeInputs;
  }) => ProfileConfigSnapshot;
  /** The verified source; throws `GuardStoreFailedError` when failed. */
  readonly verifiedSource: () => VerifiedSource;
  /**
   * Run one of the core's commit functions with the store's path and durable
   * writer. A failed store refuses; a stale `expectedRevision` is a
   * `ProfileConfigConflictError`.
   */
  readonly commit: <Result>({
    apply,
  }: {
    readonly apply: (context: StoreCommitContext) => Result;
  }) => Result;
  /**
   * Replace the source with a reviewed import, from any state, keeping the
   * source it replaces as the backup. The import must load as a profile file
   * for `runtimeInputs`. Recovers a failed store. A source that cannot be
   * read safely is renamed aside unread (`profiles.jsonc.unsafe-<time>-<id>`)
   * and the backup is left as it is.
   *
   * Throws `UnsafeDirectoryError`, changing nothing, while the state root,
   * `store/` or `state/` is not private or a directory is in the manifest's
   * place: Guard never repairs a directory, so that is done by hand first.
   *
   * Throws `ProfileSourceReplacedError` when the source was replaced and a
   * later step failed: putting the manifest in place, or the audit record of
   * the recovery (`GuardStoreRecoveryUnrecordedError`). Throws
   * `GuardStoreSourceMovedError` when it failed before that, once an
   * unreadable source had been set aside.
   */
  readonly replaceFromImport: (
    input: ReplacementInput & { readonly source: string },
  ) => Replacement;
  /**
   * Replace the source with the backup, from any state, recorded as
   * `store.restored`. A readable source it replaces becomes the backup, so a
   * second restore undoes the first. When there is no readable source (it is
   * missing, or was set aside as unsafe) the backup stays as it is. Recovers a
   * failed store. The backup must still be the one reviewed
   * (`expectedBackupRevision`; `GuardStoreStateChangedError` otherwise).
   * Throws the other errors `replaceFromImport` does.
   */
  readonly restoreBackup: (
    input: ReplacementInput & { readonly expectedBackupRevision: string },
  ) => Replacement;
};

/** The audit record of a change to the source, written ahead of it. */
type StoreChangeRecord = Extract<
  AuditEvent,
  { readonly kind: "store.committed" | "store.imported" | "store.restored" }
>;

type FileRead =
  { readonly found: false } | { readonly found: true; readonly source: string };

/** Read a store file as a private regular file within the size cap. */
function readStoreFile({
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
function pinUnread({ filePath }: { readonly filePath: string }): PinnedSource {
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

function samePinnedSource({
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
function setFileAside({ filePath }: { readonly filePath: string }): () => void {
  const unsafePath = asidePath({ filePath, suffix: unsafeSourceSuffix });
  fs.renameSync(filePath, unsafePath);
  return () => fs.renameSync(unsafePath, filePath);
}

function isPresent({ filePath }: { readonly filePath: string }): boolean {
  return fs.lstatSync(filePath, { throwIfNoEntry: false }) !== undefined;
}

/** Whether two states are the same to an approver: revision, or code. */
export function sameState({
  expected,
  actual,
}: {
  readonly expected: GuardStoreState;
  readonly actual: GuardStoreState;
}): boolean {
  if (actual.status === "usable")
    return (
      expected.status === "usable" && expected.revision === actual.revision
    );
  return expected.status === "failed" && expected.code === actual.code;
}

/**
 * Open the store under a state root. The root and its store and state
 * directories must exist and be private (the daemon prepares them on start).
 * Nothing is read until the store is used.
 */
export function openGuardStore({
  stateRoot,
  limits,
  reporting,
}: {
  readonly stateRoot: string;
  readonly limits: Pick<Limits, "stateFileBytes" | "storeSourceBytes">;
  /**
   * Where the store reports its changes. The daemon always passes it. It is
   * absent only for a store opened over the daemon's files by something that
   * is not the daemon, which must not write a second audit log of its own and
   * has no approvers to tell.
   */
  readonly reporting?: {
    /** Records each change, one that was undone, and each failure and recovery. */
    readonly audit: Pick<AuditLog, "append">;
    /**
     * Told of each change of state after the first one seen: usable or
     * failed, another revision, or another failure code. Called once per
     * change, after any record of it: a change that could not be recorded is
     * not told until it is. Must not throw.
     */
    readonly onStateChange: ({
      state,
    }: {
      readonly state: GuardStoreState;
    }) => void;
  };
}): GuardStore {
  const layout = guardLayoutFor({ stateRoot });
  /** Throws `UnsafeDirectoryError` unless all three directories are private. */
  const assertStoreDirectories = () => {
    assertPrivateDirectory({ directory: layout.stateRoot });
    assertPrivateDirectory({ directory: layout.storeDirectory });
    assertPrivateDirectory({ directory: layout.stateDirectory });
  };
  assertStoreDirectories();
  const { stateFileBytes, storeSourceBytes } = limits;

  function readManifest(): { readonly revision: string } | undefined {
    try {
      // On every use, as startup does: `store/` and `state/` can be private
      // while the root above them is a symlink to where they were moved.
      assertPrivateDirectory({ directory: layout.stateRoot });
      const read = readStateFile({
        filePath: layout.storeManifest,
        version: storeManifestVersion,
        schema: storeManifestSchema,
        maxBytes: stateFileBytes,
      });
      return read.found ? read.data : undefined;
    } catch (cause) {
      if (cause instanceof UnsafeDirectoryError)
        throw new GuardStoreFailedError({
          code: "manifest_invalid",
          detail: cause.message,
          cause,
        });
      if (!(cause instanceof StateFileError)) throw cause;
      throw new GuardStoreFailedError({
        code:
          cause.problem === "future_version"
            ? "manifest_future_version"
            : "manifest_invalid",
        detail: cause.message,
        cause,
      });
    }
  }

  function readSource(): FileRead {
    try {
      // On every use, as `readStateFile` checks `state/`: a restarted daemon
      // would refuse this directory, so a running one does not serve from it.
      assertPrivateDirectory({ directory: layout.storeDirectory });
      return readStoreFile({
        filePath: layout.profilesFile,
        maxBytes: storeSourceBytes,
      });
    } catch (cause) {
      if (
        !(cause instanceof UnsafeStoreFileError) &&
        !(cause instanceof UnsafeDirectoryError)
      )
        throw cause;
      throw new GuardStoreFailedError({
        code: "source_unreadable",
        detail: cause.message,
        cause,
      });
    }
  }

  /**
   * The last state recorded and told, so each transition is recorded and
   * told once. The store's state is derived from files, so a failure that goes
   * away by an outside fix is a recovery the audit log shows too.
   */
  let reported: GuardStoreState | undefined;

  /** Keep `current` as the last state reported, telling of it if it changed. */
  function report({ current }: { readonly current: GuardStoreState }) {
    const previous = reported;
    reported = current;
    if (
      previous !== undefined &&
      !sameState({ expected: previous, actual: current })
    )
      reporting?.onStateChange({ state: current });
  }

  function reportFailed({ error }: { readonly error: GuardStoreFailedError }) {
    if (reported?.status === "failed" && reported.code === error.code) return;
    reporting?.audit.append({
      event: {
        kind: "store.failed",
        code: error.code,
        message: error.detail,
      },
    });
    report({ current: { status: "failed", code: error.code } });
  }

  function reportUsable({ revision }: { readonly revision: string }) {
    if (reported?.status === "failed")
      reporting?.audit.append({ event: { kind: "store.recovered", revision } });
    report({ current: { status: "usable", revision } });
  }

  /** Inspect the files, recording the transition if the state changed. */
  function inspect(): VerifiedSource {
    try {
      const verified = inspectFiles();
      reportUsable({ revision: verified.revision });
      return verified;
    } catch (error) {
      if (error instanceof GuardStoreFailedError) reportFailed({ error });
      throw error;
    }
  }

  /** Compare the source with the manifest; throws what it finds wrong. */
  function inspectFiles(): VerifiedSource {
    const manifest = readManifest();
    const file = readSource();
    if (manifest === undefined) {
      if (file.found)
        throw new GuardStoreFailedError({
          code: "source_unmanaged",
          detail: `${layout.profilesFile} exists but the daemon never committed or imported it`,
        });
      return {
        source: undefined,
        revision: profileSourceRevision({ source: undefined }),
      };
    }
    // An absent source hashes like an empty one: only the manifest, which
    // exists, says a source should be here.
    if (!file.found)
      throw new GuardStoreFailedError({
        code: "source_missing",
        detail: `${layout.profilesFile} is gone although the daemon committed it`,
      });
    const revision = profileSourceRevision({ source: file.source });
    if (revision !== manifest.revision)
      throw new GuardStoreFailedError({
        code: "source_changed",
        detail: `${layout.profilesFile} is not the source the daemon last wrote`,
      });
    return { source: file.source, revision };
  }

  /** The state, with the source it verified when usable. */
  function inspected(): {
    readonly state: GuardStoreState;
    readonly verified?: VerifiedSource;
  } {
    try {
      const verified = inspect();
      return {
        state: { status: "usable", revision: verified.revision },
        verified,
      };
    } catch (error) {
      if (error instanceof GuardStoreFailedError)
        return { state: { status: "failed", code: error.code } };
      throw error;
    }
  }

  const state: GuardStore["state"] = () => inspected().state;

  /** A source that was read, pinned by its content. */
  function pinRead({ source }: Pick<VerifiedSource, "source">): {
    readonly replaces: PinnedSource;
    readonly source: string | undefined;
  } {
    return {
      replaces:
        source === undefined
          ? { kind: "none" }
          : { kind: "readable", revision: profileSourceRevision({ source }) },
      source,
    };
  }

  /**
   * A failed store's source as it is on disk, pinned, with its text when it
   * can be read. One read serves both, so what is compared is what becomes
   * the backup.
   */
  function unverifiedSource(): ReturnType<typeof pinRead> {
    const filePath = layout.profilesFile;
    try {
      const file = readStoreFile({ filePath, maxBytes: storeSourceBytes });
      return pinRead({ source: file.found ? file.source : undefined });
    } catch (error) {
      if (!(error instanceof UnsafeStoreFileError)) throw error;
      return { replaces: pinUnread({ filePath }), source: undefined };
    }
  }

  /**
   * The state, once all three directories are known to be private and no
   * directory is in the manifest's place: that would fail every change after
   * its source was replaced. It is not set aside, because with no manifest
   * and no source the store would read as a first run. The state is inspected
   * first, so what is refused here is also recorded and told of.
   */
  function inspectedForChange(): ReturnType<typeof inspected> {
    const current = inspected();
    assertStoreDirectories();
    const { storeManifest } = layout;
    const manifest = fs.lstatSync(storeManifest, { throwIfNoEntry: false });
    if (manifest?.isDirectory() === true)
      throw new UnsafeDirectoryError({
        directory: storeManifest,
        problem: "it is a directory where a file belongs",
      });
    return current;
  }

  /**
   * A usable state comes with the source it verified, not a second read: an
   * edit in between would pair it with another.
   */
  function reviewed(): ReturnType<GuardStore["reviewed"]> {
    const { state: current, verified } = inspectedForChange();
    return {
      state: current,
      ...(verified === undefined ? unverifiedSource() : pinRead(verified)),
    };
  }

  /**
   * Refuse a source that could not be read back as it was checked: one UTF-8
   * cannot hold, or one over the cap.
   */
  function assertStorable({ source }: { readonly source: string }): void {
    if (toUSVString(source) !== source)
      throw new GuardStoreSourceNotWellFormedError();
    const bytes = Buffer.byteLength(source);
    if (bytes > storeSourceBytes)
      throw new GuardStoreSourceTooLargeError({
        bytes,
        maxBytes: storeSourceBytes,
      });
  }

  /**
   * Throws `ProfileConfigLoadError` for a source that cannot be served,
   * including one from a newer Guard (D22).
   */
  const loadSource: GuardStore["loadSource"] = ({ source, runtimeInputs }) =>
    loadProfileConfigSnapshot({
      runtimeInputs,
      configPath: layout.profilesFile,
      runtime: { readSource: () => source },
      lintConflicts: false,
    });

  const loadCandidate: GuardStore["loadCandidate"] = ({
    source,
    runtimeInputs,
  }) => {
    assertStorable({ source });
    return loadSource({ source, runtimeInputs });
  };

  /**
   * Report what a failed `persist` left (a commit's, an import's or a
   * restore's), now rather than at the next use. `persist` is about to throw
   * its own error, which must not be lost to one from here (a record that
   * cannot be written): that one is logged, and the next use reports the
   * state.
   */
  function reportAfterFailedPersist(): void {
    try {
      state();
    } catch (error) {
      logLifecycle({ code: storeInspectionFailedCode, detail: String(error) });
    }
  }

  /** Whether the file on disk is, or cannot be ruled out as, `source`. */
  function mayBeOnDisk({ source }: { readonly source: string }): boolean {
    try {
      const current = readStoreFile({
        filePath: layout.profilesFile,
        maxBytes: storeSourceBytes,
      });
      return current.found && current.source === source;
    } catch {
      // Unreadable for any reason: it cannot be ruled out, and keeping is the
      // safe answer. `persist` reports the failure that led here.
      return true;
    }
  }

  /**
   * Tidy up after a change that has already succeeded or failed: a failure
   * here is logged, because it must not replace the change's own outcome.
   * Returns whether it succeeded.
   */
  function tidy({ run }: { readonly run: () => void }): boolean {
    try {
      run();
      return true;
    } catch (error) {
      logLifecycle({ code: storeCleanupFailedCode, detail: String(error) });
      return false;
    }
  }

  function stageManifest({
    revision,
  }: {
    readonly revision: string;
  }): StagedFile {
    return stageStateFile({
      filePath: layout.storeManifest,
      version: storeManifestVersion,
      schema: storeManifestSchema,
      data: { revision },
      maxBytes: stateFileBytes,
    });
  }

  /**
   * Give the old backup a second name, so replacing it cannot lose it. A
   * hard link: the backup is never absent, and no disk space is needed.
   */
  function keepBackup(): string {
    const keptPath = asidePath({
      filePath: layout.profilesBackup,
      suffix: keptBackupSuffix,
    });
    fs.linkSync(layout.profilesBackup, keptPath);
    return keptPath;
  }

  /**
   * Replace the source with `source` and record `record.revision` in the
   * manifest, then report the store usable. `previous`, the source it
   * replaces, becomes the backup; with `setAside`, the source cannot be read
   * and is renamed aside instead.
   *
   * The order is what makes every failure safe:
   * 1. The new source, backup and manifest are written and flushed beside
   *    their targets, so a full disk changes nothing.
   * 2. The audit record states the intent; a failed one applies nothing.
   * 3. The backup is replaced, the old one keeping a second name. Anything
   *    but a file in its place is set aside.
   * 4. An unreadable source is set aside. If there is no manifest, the new
   *    one is put in place first: with neither file the store would read as a
   *    first run, usable on the shipped profiles, where it had failed closed.
   * 5. The source is renamed into place, then the manifest. A crash between
   *    them is a failed store, never one adopted silently.
   *
   * A failure before the new source is on disk undoes steps 3 and 4 and
   * records that. If the source may be on disk, it is a
   * `ProfileSourceReplacedError`, so a caller does not undo what the source
   * references. Either way the store then reports what it finds. Callers
   * check `assertStorable` first.
   */
  function persist({
    source,
    record,
    previous,
    setAside = false,
  }: {
    readonly source: string;
    readonly record: StoreChangeRecord;
    readonly previous: string | undefined;
    readonly setAside?: boolean;
  }): void {
    const { revision } = record;
    const { profilesBackup, profilesFile, storeManifest } = layout;
    const staged: StagedFile[] = [];
    const toDiscard = (file: StagedFile): StagedFile => {
      staged.push(file);
      return file;
    };
    const undo: (() => void)[] = [];
    let keptPath: string | undefined;
    let recorded = false;
    let sourceMoved = false;
    let replacing = false;
    let recovering = false;
    try {
      const newSource = toDiscard(
        stageFile({ filePath: profilesFile, content: source }),
      );
      // Replacing a source with itself must not spend the backup on a copy.
      const newBackup =
        previous === undefined || previous === source
          ? undefined
          : toDiscard(
              stageFile({ filePath: profilesBackup, content: previous }),
            );
      const newManifest = toDiscard(stageManifest({ revision }));
      let manifestPublished = false;
      reporting?.audit.append({ event: record });
      recorded = true;
      if (newBackup !== undefined) {
        const oldBackup = fs.lstatSync(profilesBackup, {
          throwIfNoEntry: false,
        });
        if (oldBackup?.isFile() !== true) {
          // A directory would block the rename, and so every change.
          if (oldBackup !== undefined)
            undo.push(setFileAside({ filePath: profilesBackup }));
          undo.push(() => fs.rmSync(profilesBackup, { force: true }));
        } else {
          const kept = keepBackup();
          keptPath = kept;
          undo.push(() => {
            fs.renameSync(kept, profilesBackup);
            // While both still name one file, that rename does nothing.
            fs.rmSync(kept, { force: true });
          });
        }
        newBackup.publish();
      }
      if (setAside) {
        if (!isPresent({ filePath: storeManifest })) {
          undo.push(() => fs.rmSync(storeManifest, { force: true }));
          newManifest.publish();
          manifestPublished = true;
        }
        undo.push(setFileAside({ filePath: profilesFile }));
        sourceMoved = true;
      }
      replacing = true;
      newSource.publish();
      if (!manifestPublished) newManifest.publish();
      // After the change's own record, so a recovery follows what recovered
      // it. A recovery that cannot be recorded is a later step failing too.
      recovering = true;
      reportUsable({ revision });
    } catch (cause) {
      const mayBeReplaced = replacing && mayBeOnDisk({ source });
      if (recorded && !mayBeReplaced) {
        // Newest first, stopping at a failure: if the source cannot be put
        // back, the manifest that keeps the store failed must stay.
        const complete = tidy({
          run: () => {
            for (const step of undo.reverse()) step();
            fsyncDirectory({ directory: layout.storeDirectory });
          },
        });
        if (reporting !== undefined)
          appendOrLog({
            audit: reporting.audit,
            event: { kind: "store.change_undone", revision, complete },
          });
      }
      reportAfterFailedPersist();
      if (!mayBeReplaced)
        throw sourceMoved
          ? new GuardStoreSourceMovedError({ profilesFile, cause })
          : cause;
      const replaced = { configPath: profilesFile, cause };
      throw recovering
        ? new GuardStoreRecoveryUnrecordedError(replaced)
        : new ProfileSourceReplacedError(replaced);
    } finally {
      for (const { discard } of staged) tidy({ run: discard });
    }
    if (keptPath !== undefined) {
      const kept = keptPath;
      tidy({ run: () => fs.rmSync(kept, { force: true }) });
    }
  }

  const writer: ProfileSourceWriter = {
    run: ({ configPath, operation }) => {
      if (configPath !== layout.profilesFile)
        throw new GuardStorePathError({
          configPath,
          profilesFile: layout.profilesFile,
        });
      inspect();
      return operation({
        // The daemon is single-threaded and this runs synchronously, so the
        // only way to lose exclusive access is an outside edit: check for one.
        assertExclusive: () => {
          inspect();
        },
        write: ({ source, expectedRevision }) => {
          const current = inspect();
          if (
            expectedRevision !== undefined &&
            current.revision !== expectedRevision
          )
            throw new ProfileConfigConflictError(layout.profilesFile);
          assertStorable({ source });
          persist({
            source,
            record: {
              kind: "store.committed",
              revision: profileSourceRevision({ source }),
            },
            previous: current.source,
          });
        },
      });
    },
  };

  /**
   * Replace from any state, after the source loads as a profile file. The
   * record is `store.imported` or, for the backup, `store.restored`.
   *
   * A readable source becomes the backup, so an external edit is not lost.
   * One that cannot be read safely is set aside unread, so the store can
   * always recover. The backup is then left as it is, and so is a stale one
   * when no source exists: after `source_missing` it can be the only copy.
   */
  function replaceSource({
    source,
    runtimeInputs,
    reviewed: expected,
    attestation,
    recordKind,
  }: ReplacementInput & {
    readonly source: string;
    readonly recordKind: Extract<
      AuditEvent["kind"],
      "store.imported" | "store.restored"
    >;
  }): Replacement {
    // Checks the directories first, before anything is recorded or written:
    // in an unsafe one the source could be replaced and its manifest then
    // refused, and a second try would put the first one's source over the
    // backup.
    const { source: previous, ...actual } = reviewed();
    if (
      !sameState({ expected: expected.state, actual: actual.state }) ||
      !samePinnedSource({
        expected: expected.replaces,
        actual: actual.replaces,
      })
    )
      throw new GuardStoreStateChangedError({
        expected: {
          state: expected.state,
          replaces: replacedSource({ pinned: expected.replaces }),
        },
        actual: {
          state: actual.state,
          replaces: replacedSource({ pinned: actual.replaces }),
        },
      });
    loadCandidate({ source, runtimeInputs });
    const { replaces } = actual;
    const revision = profileSourceRevision({ source });
    persist({
      source,
      record: {
        kind: recordKind,
        revision,
        attestation: attestation.kind,
        replacedRevision:
          replaces.kind === "readable" ? replaces.revision : null,
      },
      previous,
      setAside: replaces.kind === "unreadable",
    });
    return { revision };
  }

  /** The directories first, so an unsafe one is not called a bad backup. */
  function backup(): ReturnType<GuardStore["backup"]> {
    inspectedForChange();
    const { profilesBackup } = layout;
    let file: FileRead;
    try {
      file = readStoreFile({
        filePath: profilesBackup,
        maxBytes: storeSourceBytes,
      });
    } catch (cause) {
      if (!(cause instanceof UnsafeStoreFileError)) throw cause;
      throw new GuardStoreBackupUnsafeError({ cause });
    }
    if (!file.found)
      throw new GuardStoreBackupMissingError({ backupPath: profilesBackup });
    return {
      source: file.source,
      revision: profileSourceRevision({ source: file.source }),
    };
  }

  return {
    state,
    verifiedSource: inspect,
    commit: ({ apply }) => apply({ configPath: layout.profilesFile, writer }),
    reviewed,
    backup,
    loadSource,
    loadCandidate,
    replaceFromImport: (input) =>
      replaceSource({ ...input, recordKind: "store.imported" }),
    restoreBackup: ({ expectedBackupRevision, ...input }) => {
      const { source, revision } = backup();
      if (revision !== expectedBackupRevision)
        throw new GuardStoreStateChangedError({
          expected: { backupRevision: expectedBackupRevision },
          actual: { backupRevision: revision },
        });
      return replaceSource({ ...input, source, recordKind: "store.restored" });
    },
  };
}
