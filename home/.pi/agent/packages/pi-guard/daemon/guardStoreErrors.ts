import { ProfileSourceReplacedError } from "../modules/core.lib";
import { type StoreFailureCode } from "../modules/protocol.lib";
import { type PrivateFileError } from "./privateFile";

// What the profile store (`guardStore.ts`) throws.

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
export class UnsafeStoreFileError extends Error {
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

/** A source declares prompt files that an import carries no text for. */
export class GuardStorePromptMissingError extends Error {
  constructor({
    declaredPaths,
  }: {
    readonly declaredPaths: readonly string[];
  }) {
    super(
      `The change has no text for prompt files it needs: ${declaredPaths.join(", ")}`,
    );
    this.name = "GuardStorePromptMissingError";
  }
}

/** A prompt file of a change cannot be stored; `detail` never quotes it. */
export class GuardStorePromptRefusedError extends Error {
  constructor({ detail }: { readonly detail: string }) {
    super(detail);
    this.name = "GuardStorePromptRefusedError";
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
