import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { Type } from "typebox";
import {
  ProfileConfigConflictError,
  ProfileSourceReplacedError,
  loadProfileConfigSnapshot,
  profileSourceRevision,
  type ProfileSourceWriter,
  type RuntimeInputs,
} from "../modules/core.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { type AuditLog } from "./auditLog";
import { type AuditEvent } from "./auditRecords";
import { writeFileDurably } from "./durableFiles";
import { type Limits } from "./limits";
import { PrivateFileError, readPrivateRegularFile } from "./privateFile";
import { assertPrivateDirectory } from "./runDirectory";
import { StateFileError, readStateFile, writeStateFile } from "./stateFiles";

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

/** What an unsafe source is renamed to: this, a time, then random bytes. */
export const unsafeSourceSuffix = ".unsafe-";
const unsafeSuffixBytes = 4;

/** The manifest's file version (D22). */
export const storeManifestVersion = 1;

/** What the manifest records: the revision the daemon last wrote. */
export const storeManifestSchema = Type.Object(
  { revision: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

/** Why the store is failed; stable enough for clients to switch on. */
export type GuardStoreFailureCode =
  /** The manifest cannot be read, or is malformed or its version is too old. */
  | "manifest_invalid"
  /** The manifest was written by a newer Guard (D22). */
  | "manifest_future_version"
  /**
   * The source is a symlink, not a regular file, over the size cap, or not
   * owned by the daemon's uid with mode 0600.
   */
  | "source_unreadable"
  /** A source exists but the daemon never committed or imported one. */
  | "source_unmanaged"
  /** The daemon committed a source, and it is gone. */
  | "source_missing"
  /** The source is not the one the daemon last wrote. */
  | "source_changed";

/**
 * The store's state. A usable store has a verified source (or none yet, on
 * first run, when the shipped profiles serve). `revision` is the source's
 * revision, and an absent source hashes like an empty one.
 */
export type GuardStoreState =
  | { readonly status: "usable"; readonly revision: string }
  | {
      readonly status: "failed";
      readonly code: GuardStoreFailureCode;
      readonly detail: string;
    };

/** The store is failed: nothing is served from it or committed to it. */
export class GuardStoreFailedError extends Error {
  readonly code: GuardStoreFailureCode;
  readonly detail: string;

  constructor({
    code,
    detail,
    cause,
  }: {
    readonly code: GuardStoreFailureCode;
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

/** The store's state is not the one the caller reviewed. */
export class GuardStoreStateChangedError extends Error {
  readonly expected: GuardStoreState;
  readonly actual: GuardStoreState;

  constructor({
    expected,
    actual,
  }: {
    readonly expected: GuardStoreState;
    readonly actual: GuardStoreState;
  }) {
    super(
      `The profile store changed since it was reviewed (expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)})`,
    );
    this.name = "GuardStoreStateChangedError";
    this.expected = expected;
    this.actual = actual;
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

export type GuardStore = {
  /** Verify the source against the manifest now. */
  readonly state: () => GuardStoreState;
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
   */
  readonly replaceFromImport: ({
    source,
    runtimeInputs,
    expectedState,
  }: {
    readonly source: string;
    readonly runtimeInputs: RuntimeInputs;
    readonly expectedState: GuardStoreState;
  }) => void;
  /**
   * Replace the source with the backup, from any state, recorded as
   * `store.restored`. A readable source it replaces becomes the backup, so a
   * second restore undoes the first. When there is no readable source (it is
   * missing, or was set aside as unsafe) the backup stays as it is. Recovers a
   * failed store.
   */
  readonly restoreBackup: ({
    runtimeInputs,
    expectedState,
  }: {
    readonly runtimeInputs: RuntimeInputs;
    readonly expectedState: GuardStoreState;
  }) => void;
};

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

function sameState({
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
 * Open the store under a state root. The store and state directories must
 * already exist and be private (the daemon prepares them on start). Nothing
 * is read until the store is used.
 */
export function openGuardStore({
  stateRoot,
  limits,
  audit,
}: {
  readonly stateRoot: string;
  readonly limits: Pick<Limits, "stateFileBytes" | "storeSourceBytes">;
  /**
   * Where the store records its transitions: committed, imported, failed,
   * recovered. The daemon always passes its log. It is absent only for a
   * store opened over the daemon's files by something that is not the
   * daemon, which must not write a second audit log of its own.
   */
  readonly audit?: Pick<AuditLog, "append">;
}): GuardStore {
  const layout = guardLayoutFor({ stateRoot });
  assertPrivateDirectory({ directory: layout.storeDirectory });
  assertPrivateDirectory({ directory: layout.stateDirectory });
  const { stateFileBytes, storeSourceBytes } = limits;

  function readManifest(): { readonly revision: string } | undefined {
    try {
      const read = readStateFile({
        filePath: layout.storeManifest,
        version: storeManifestVersion,
        schema: storeManifestSchema,
        maxBytes: stateFileBytes,
      });
      return read.found ? read.data : undefined;
    } catch (cause) {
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
      return readStoreFile({
        filePath: layout.profilesFile,
        maxBytes: storeSourceBytes,
      });
    } catch (cause) {
      if (!(cause instanceof UnsafeStoreFileError)) throw cause;
      throw new GuardStoreFailedError({
        code: "source_unreadable",
        detail: cause.message,
        cause,
      });
    }
  }

  /**
   * The last state recorded in the audit log, so each transition is recorded
   * once. The store's state is derived from files, so a failure that goes
   * away by an outside fix is a recovery the audit log shows too.
   */
  let reported: GuardStoreState | undefined;

  function reportFailed({ error }: { readonly error: GuardStoreFailedError }) {
    if (reported?.status === "failed" && reported.code === error.code) return;
    audit?.append({
      event: {
        kind: "store.failed",
        code: error.code,
        message: error.detail,
      },
    });
    reported = { status: "failed", code: error.code, detail: error.detail };
  }

  function reportUsable({ revision }: { readonly revision: string }) {
    if (reported?.status === "failed")
      audit?.append({ event: { kind: "store.recovered", revision } });
    reported = { status: "usable", revision };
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

  function state(): GuardStoreState {
    try {
      return { status: "usable", revision: inspect().revision };
    } catch (error) {
      if (error instanceof GuardStoreFailedError)
        return { status: "failed", code: error.code, detail: error.detail };
      throw error;
    }
  }

  function assertExpectedState({
    expected,
  }: {
    readonly expected: GuardStoreState;
  }): void {
    const actual = state();
    if (!sameState({ expected, actual }))
      throw new GuardStoreStateChangedError({ expected, actual });
  }

  /** A source over the cap would not be readable back: refuse it first. */
  function assertSourceFits({ source }: { readonly source: string }): void {
    const bytes = Buffer.byteLength(source);
    if (bytes > storeSourceBytes)
      throw new GuardStoreSourceTooLargeError({
        bytes,
        maxBytes: storeSourceBytes,
      });
  }

  /** Whether the file on disk is, or cannot be ruled out as, `source`. */
  function mayBeOnDisk({ source }: { readonly source: string }): boolean {
    try {
      const current = readStoreFile({
        filePath: layout.profilesFile,
        maxBytes: storeSourceBytes,
      });
      return current.found && current.source === source;
    } catch (error) {
      // Unreadable: it cannot be ruled out, and keeping is the safe answer.
      if (error instanceof UnsafeStoreFileError) return true;
      throw error;
    }
  }

  /**
   * Write `source`, keeping `previous` as the backup first, then record its
   * revision. The backup precedes the rename so a crash leaves the old source
   * and its backup, or the new source with a manifest that disagrees (a
   * failed store, never a silently adopted one). If the source may be on disk
   * when a later step fails, that is a `ProfileSourceReplacedError`, so a
   * caller does not undo what the source references; the store reports what
   * actually happened. Callers check `assertSourceFits` and write the audit
   * record before this, so a failed audit write applies nothing.
   */
  function persist({
    source,
    previous,
  }: {
    readonly source: string;
    readonly previous: string | undefined;
  }): void {
    if (previous !== undefined)
      writeFileDurably({ filePath: layout.profilesBackup, content: previous });
    try {
      writeFileDurably({ filePath: layout.profilesFile, content: source });
      writeStateFile({
        filePath: layout.storeManifest,
        version: storeManifestVersion,
        schema: storeManifestSchema,
        data: { revision: profileSourceRevision({ source }) },
        maxBytes: stateFileBytes,
      });
    } catch (cause) {
      if (mayBeOnDisk({ source }))
        throw new ProfileSourceReplacedError({
          configPath: layout.profilesFile,
          cause,
        });
      throw cause;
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
          assertSourceFits({ source });
          // Write ahead: the record states the intent, and a failed audit
          // write applies nothing. If `persist` then fails, `state()` reports
          // what actually happened.
          audit?.append({
            event: {
              kind: "store.committed",
              revision: profileSourceRevision({ source }),
            },
          });
          persist({ source, previous: current.source });
        },
      });
    },
  };

  /**
   * Move a source that cannot be read safely out of the way without opening
   * it: a rename does not follow a final symlink and cannot block on a FIFO.
   * It is kept beside the store for inspection, never read or deleted here.
   */
  function setUnsafeSourceAside(): void {
    const asidePath = `${layout.profilesFile}${unsafeSourceSuffix}${Date.now()}-${randomBytes(unsafeSuffixBytes).toString("hex")}`;
    fs.renameSync(layout.profilesFile, asidePath);
  }

  /**
   * Replace from any state, after the source loads as a profile file. The
   * record is `store.imported` or, for the backup, `store.restored`.
   */
  function replaceSource({
    source,
    runtimeInputs,
    expectedState,
    recordKind,
  }: {
    readonly source: string;
    readonly runtimeInputs: RuntimeInputs;
    readonly expectedState: GuardStoreState;
    readonly recordKind: Extract<
      AuditEvent["kind"],
      "store.imported" | "store.restored"
    >;
  }): void {
    assertExpectedState({ expected: expectedState });
    // Throws `ProfileConfigLoadError` for a source that cannot be served,
    // including one from a newer Guard (D22); the store is left as it is.
    loadProfileConfigSnapshot({
      runtimeInputs,
      configPath: layout.profilesFile,
      runtime: { readSource: () => source },
      lintConflicts: false,
    });
    // A readable source becomes the backup, so an external edit is not lost.
    // One that cannot be read safely (a symlink, a FIFO, oversize, not private)
    // is never read: it is set aside, so the store can always recover. The
    // backup is then left as it is, and so is a stale one when no source
    // exists, because after `source_missing` it can be the only copy.
    let previous: string | undefined;
    let unsafe = false;
    try {
      const current = readStoreFile({
        filePath: layout.profilesFile,
        maxBytes: storeSourceBytes,
      });
      previous = current.found ? current.source : undefined;
    } catch (error) {
      if (!(error instanceof UnsafeStoreFileError)) throw error;
      unsafe = true;
    }
    assertSourceFits({ source });
    const revision = profileSourceRevision({ source });
    // Write ahead, as a commit does: a failed audit write applies nothing.
    audit?.append({ event: { kind: recordKind, revision } });
    if (unsafe) setUnsafeSourceAside();
    persist({ source, previous });
    // After the import, so a recovery is recorded after what recovered it.
    reportUsable({ revision });
  }

  return {
    state,
    verifiedSource: inspect,
    commit: ({ apply }) => apply({ configPath: layout.profilesFile, writer }),
    replaceFromImport: ({ source, runtimeInputs, expectedState }) =>
      replaceSource({
        source,
        runtimeInputs,
        expectedState,
        recordKind: "store.imported",
      }),
    restoreBackup: ({ runtimeInputs, expectedState }) => {
      const backup = readStoreFile({
        filePath: layout.profilesBackup,
        maxBytes: storeSourceBytes,
      });
      if (!backup.found)
        throw new GuardStoreBackupMissingError({
          backupPath: layout.profilesBackup,
        });
      replaceSource({
        source: backup.source,
        runtimeInputs,
        expectedState,
        recordKind: "store.restored",
      });
    },
  };
}
