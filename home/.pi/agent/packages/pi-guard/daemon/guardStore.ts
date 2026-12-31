import fs from "node:fs";
import { toUSVString } from "node:util";
import { Type } from "typebox";
import {
  ProfileConfigConflictError,
  ProfileSourceReplacedError,
  loadProfileConfigSnapshot,
  profileSourceRevision,
  validateProfileAuthoringCommit,
  type ProfileAuthoringDraft,
  type ProfileConfigSnapshot,
  type ProfileSourceWriter,
  type RuntimeInputs,
} from "../modules/core.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { type Attestation, type StoreStatus } from "../modules/protocol.lib";
import { type AuditLog } from "./auditLog";
import { type AuditEvent } from "./auditRecords";
import { fsyncDirectory, stageFile, type StagedFile } from "./durableFiles";
import {
  GuardStoreBackupMissingError,
  GuardStoreBackupUnsafeError,
  GuardStoreFailedError,
  GuardStorePathError,
  GuardStoreRecoveryUnrecordedError,
  GuardStoreSourceMovedError,
  GuardStoreSourceNotWellFormedError,
  GuardStoreSourceTooLargeError,
  GuardStoreStateChangedError,
  UnsafeStoreFileError,
} from "./guardStoreErrors";
import { type Limits } from "./limits";
import { appendOrLog, logLifecycle } from "./log";
import {
  assertPromptContents,
  createPromptStore,
  promptNames,
  promptRevisions,
  sameStoredPrompts,
  type PromptChange,
  type PromptContent,
  type PromptStore,
  type StoredPrompt,
} from "./promptStore";
import { UnsafeDirectoryError, assertPrivateDirectory } from "./runDirectory";
import { StateFileError, readStateFile, stageStateFile } from "./stateFiles";
import {
  isPresent,
  makeWayFor,
  pinUnread,
  readStoreFile,
  replacedSource,
  samePinnedSource,
  setFileAside,
  type FileRead,
  type PinnedSource,
  type ReplacedFile,
} from "./storeFiles";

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
 * The store as an approver reviewed it: what a replacement must still find.
 * The state alone is not enough, because two different edits fail the store
 * with the same code.
 */
export type ReviewedStore = {
  readonly state: GuardStoreState;
  readonly replaces: PinnedSource;
  /** The prompt files kept for the source it replaces. */
  readonly prompts: readonly StoredPrompt[];
};

/**
 * The lifecycle code logged when the store cannot be inspected after a change
 * that failed, whether or not it replaced the source.
 */
const storeInspectionFailedCode = "store_inspection_failed";

/** The lifecycle code logged when a file a change left could not be tidied. */
const storeCleanupFailedCode = "store_cleanup_failed";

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
  readonly backup: () => {
    readonly source: string;
    readonly revision: string;
    readonly prompts: readonly StoredPrompt[];
  };
  /**
   * The reviewed text of a prompt file the source with `sourceRevision`
   * declares. Throws `ProfilePromptFileError` when there is none to use,
   * which leaves the store itself usable.
   */
  readonly readPrompt: PromptStore["readPrompt"];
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
  /**
   * The source a draft makes of `source`, this store's own as the caller
   * verified it. Writes nothing, and opens no prompt file. Throws
   * `ProfileAuthoringValidationError`, or another `ProfileConfigLoadError`,
   * for a draft that does not make a valid profile file.
   */
  readonly applyDraft: ({
    draft,
    source,
    runtimeInputs,
  }: {
    readonly draft: ProfileAuthoringDraft;
    readonly source: string | undefined;
    readonly runtimeInputs: RuntimeInputs;
  }) => string;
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
   * for `runtimeInputs`, and `prompts` must hold the text of each prompt file
   * it declares, and no other. Recovers a failed store. A source that cannot be
   * read safely is renamed aside unread (`profiles.jsonc.unsafe-<time>-<id>`)
   * and the backup is left as it is.
   *
   * Throws `UnsafeDirectoryError`, changing nothing, while the state root,
   * `store/` or `state/` is not private or a directory is in the manifest's
   * place: Guard never repairs a directory, so that is done by hand first.
   * `store/prompts/` is not one of those. A missing one is created. While it
   * is not private, an import that carries prompt files throws
   * `UnsafeDirectoryError` before anything is recorded; any other change
   * succeeds, and its clean-up fails and is logged.
   *
   * Throws `ProfileSourceReplacedError` when the source was replaced and a
   * later step failed: putting the manifest in place, or the audit record of
   * the recovery (`GuardStoreRecoveryUnrecordedError`). Throws
   * `GuardStoreSourceMovedError` when it failed before that, once an
   * unreadable source had been set aside.
   */
  readonly replaceFromImport: (
    input: ReplacementInput & {
      readonly source: string;
      readonly prompts: readonly PromptContent[];
    },
  ) => Replacement;
  /**
   * Replace the source with the one a reviewed draft made of it, recorded as
   * `store.committed` with the `profile` it is about. `prompts` holds the text
   * of each prompt file the source declares, but for those the review showed
   * as `missing`. The store must be usable, as it was when reviewed.
   * Throws the errors `replaceFromImport` does.
   */
  readonly replaceFromDraft: (
    input: ReplacementInput & {
      readonly source: string;
      readonly prompts: readonly PromptContent[];
      readonly missing: readonly string[];
      readonly profile: string;
    },
  ) => Replacement;
  /**
   * Replace the source with the backup, from any state, recorded as
   * `store.restored`. A readable source it replaces becomes the backup, so a
   * second restore undoes the first. When there is no readable source (it is
   * missing, or was set aside as unsafe) the backup stays as it is. Recovers a
   * failed store. The backup must still be the one reviewed
   * (`expectedBackupRevision`; `GuardStoreStateChangedError` otherwise), with
   * the prompt files reviewed with it. One with no usable text does not
   * prevent the restore.
   * Throws the other errors `replaceFromImport` does.
   */
  readonly restoreBackup: (
    input: ReplacementInput & {
      readonly expectedBackupRevision: string;
      readonly expectedBackupPrompts: readonly StoredPrompt[];
    },
  ) => Replacement;
};

/** The audit record of a change to the source, written ahead of it. */
type StoreChangeRecord = Extract<
  AuditEvent,
  { readonly kind: "store.committed" | "store.imported" | "store.restored" }
>;

/** Which reviewed change a replacement is, as its record says. */
type ReplacementRecord =
  | { readonly kind: "store.imported" | "store.restored" }
  | { readonly kind: "store.committed"; readonly profile: string };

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
  const promptStore = createPromptStore({ layout });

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
    const pinned =
      verified === undefined ? unverifiedSource() : pinRead(verified);
    const { replaces } = pinned;
    return {
      state: current,
      ...pinned,
      prompts:
        replaces.kind === "readable"
          ? promptStore.promptsOf({ sourceRevision: replaces.revision })
          : [],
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

  const applyDraft: GuardStore["applyDraft"] = ({
    draft,
    source,
    runtimeInputs,
  }) =>
    validateProfileAuthoringCommit({
      runtimeInputs,
      draft,
      configPath: layout.profilesFile,
      readSource: () => source,
      // A declared path is only a name here: the store keeps the text.
      promptFiles: { validate: () => undefined },
    }).updated;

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
   * The revisions of the source and the backup on disk, whatever the state;
   * `undefined` when either cannot be read.
   */
  function sourcesOnDisk(): readonly string[] | undefined {
    try {
      return [layout.profilesFile, layout.profilesBackup].flatMap(
        (filePath) => {
          const file = readStoreFile({ filePath, maxBytes: storeSourceBytes });
          return file.found
            ? [profileSourceRevision({ source: file.source })]
            : [];
        },
      );
    } catch (error) {
      if (!(error instanceof UnsafeStoreFileError)) throw error;
      return undefined;
    }
  }

  /**
   * Replace the source with `source` and record `record.revision` in the
   * manifest, then report the store usable. `previous`, the source it
   * replaces, becomes the backup; with `setAside`, the source cannot be read
   * and is renamed aside instead.
   *
   * The order is what makes every failure safe:
   * 1. The new source, backup, manifest and prompt files are written and
   *    flushed beside their targets, so a full disk changes nothing.
   * 2. The audit record states the intent; a failed one applies nothing.
   * 3. The prompt files go in first, those of the old source and backup
   *    staying listed, so no source on disk is without its own (one installed
   *    again with other text can be left with the new: see
   *    `PromptStore.stage`). The backup is replaced, the old one keeping a
   *    second name. Anything but a file in its place is set aside.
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
    promptChange,
    previous,
    setAside = false,
  }: {
    readonly source: string;
    readonly record: StoreChangeRecord;
    readonly promptChange: PromptChange;
    readonly previous: string | undefined;
    readonly setAside?: boolean;
  }): void {
    const { revision } = record;
    const { profilesBackup, profilesFile, storeManifest } = layout;
    const staged: Pick<StagedFile, "discard">[] = [];
    const toDiscard = <Staged extends Pick<StagedFile, "discard">>(
      file: Staged,
    ): Staged => {
      staged.push(file);
      return file;
    };
    const undo: (() => void)[] = [];
    let oldBackup: ReplacedFile | undefined;
    let newPrompts: ReturnType<PromptStore["stage"]>;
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
      newPrompts = toDiscard(
        promptStore.stage({
          sourceRevision: revision,
          change: promptChange,
          referenced: sourcesOnDisk,
        }),
      );
      let manifestPublished = false;
      reporting?.audit.append({ event: record });
      recorded = true;
      undo.push(newPrompts.undo);
      newPrompts.publish();
      if (newBackup !== undefined) {
        const current = fs.lstatSync(profilesBackup, { throwIfNoEntry: false });
        oldBackup = makeWayFor({
          filePath: profilesBackup,
          usable: current?.isFile() === true,
        });
        undo.push(oldBackup.undo);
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
    if (oldBackup !== undefined) tidy({ run: oldBackup.remove });
    tidy({ run: newPrompts.tidy });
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
            promptChange: { kind: "carry", from: current.revision },
            previous: current.source,
          });
        },
      });
    },
  };

  /**
   * Replace from any state, after the source loads as a profile file.
   *
   * A readable source becomes the backup, so an external edit is not lost.
   * One that cannot be read safely is set aside unread, so the store can
   * always recover. The backup is then left as it is, and so is a stale one
   * when no source exists: after `source_missing` it can be the only copy.
   */
  function replaceSource({
    source,
    prompts,
    runtimeInputs,
    reviewed: expected,
    attestation,
    record,
  }: ReplacementInput & {
    readonly source: string;
    /** An import's or a draft's; a restore's are the backup's, if usable. */
    readonly prompts:
      | Extract<PromptChange, { readonly kind: "install" }>
      | (Extract<PromptChange, { readonly kind: "keep" }> & {
          readonly prompts: readonly StoredPrompt[];
        });
    readonly record: ReplacementRecord;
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
      }) ||
      !sameStoredPrompts({
        expected: expected.prompts,
        actual: actual.prompts,
      })
    )
      throw new GuardStoreStateChangedError({
        expected: {
          state: expected.state,
          replaces: replacedSource({ pinned: expected.replaces }),
          prompts: promptNames({ prompts: expected.prompts }),
        },
        actual: {
          state: actual.state,
          replaces: replacedSource({ pinned: actual.replaces }),
          prompts: promptNames({ prompts: actual.prompts }),
        },
      });
    const snapshot = loadCandidate({ source, runtimeInputs });
    if (prompts.kind === "install")
      assertPromptContents({ snapshot, ...prompts });
    const { replaces } = actual;
    const revision = profileSourceRevision({ source });
    persist({
      source,
      record: {
        ...record,
        revision,
        attestation: attestation.kind,
        replacedRevision:
          replaces.kind === "readable" ? replaces.revision : null,
        prompts: promptRevisions(prompts),
      },
      promptChange: prompts,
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
    const revision = profileSourceRevision({ source: file.source });
    return {
      source: file.source,
      revision,
      prompts: promptStore.promptsOf({ sourceRevision: revision }),
    };
  }

  return {
    state,
    verifiedSource: inspect,
    commit: ({ apply }) => apply({ configPath: layout.profilesFile, writer }),
    reviewed,
    backup,
    readPrompt: promptStore.readPrompt,
    loadSource,
    loadCandidate,
    applyDraft,
    replaceFromImport: ({ prompts, ...input }) =>
      replaceSource({
        ...input,
        prompts: { kind: "install", prompts, missing: [] },
        record: { kind: "store.imported" },
      }),
    replaceFromDraft: ({ prompts, missing, profile, ...input }) => {
      // Only a source the store verified has profiles to edit.
      const { state: expected } = input.reviewed;
      if (expected.status !== "usable")
        throw new GuardStoreFailedError({
          code: expected.code,
          detail: "a draft cannot be installed over a failed store",
        });
      return replaceSource({
        ...input,
        prompts: { kind: "install", prompts, missing },
        record: { kind: "store.committed", profile },
      });
    },
    restoreBackup: ({
      expectedBackupRevision,
      expectedBackupPrompts,
      ...input
    }) => {
      const { source, revision, prompts } = backup();
      if (revision !== expectedBackupRevision)
        throw new GuardStoreStateChangedError({
          expected: { backupRevision: expectedBackupRevision },
          actual: { backupRevision: revision },
        });
      if (
        !sameStoredPrompts({ expected: expectedBackupPrompts, actual: prompts })
      )
        throw new GuardStoreStateChangedError({
          expected: {
            backupPrompts: promptNames({ prompts: expectedBackupPrompts }),
          },
          actual: { backupPrompts: promptNames({ prompts }) },
        });
      return replaceSource({
        ...input,
        source,
        prompts: { kind: "keep", prompts },
        record: { kind: "store.restored" },
      });
    },
  };
}
