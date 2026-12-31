import { expandHome } from "./canonicalPath";
import { isErrnoError } from "./errno";
import fs from "node:fs";
import path from "node:path";
import type { RuntimeInputs } from "./runtimeInputs";

export const maximumPromptFileBytes = 256 * 1024;
export const promptFileCreationMode = 0o666;

export type PromptFileValidation = {
  readonly declaredPath: string;
  readonly resolvedPath: string;
  readonly missing: boolean;
};

export type CreatedPromptFile = {
  readonly path: string;
  readonly device: number;
  readonly inode: number;
};

/**
 * A profile's prompt file cannot be used: missing, not a regular file,
 * oversized, not UTF-8 or unreadable. Any other error is not the file's.
 */
export class ProfilePromptFileError extends Error {
  constructor({
    message,
    cause,
  }: {
    readonly message: string;
    readonly cause?: unknown;
  }) {
    super(message, { cause });
    this.name = "ProfilePromptFileError";
  }
}

function promptFileError({
  profile,
  resolvedPath,
  detail,
  cause,
}: {
  readonly profile: string;
  readonly resolvedPath: string;
  readonly detail: string;
  readonly cause?: unknown;
}): ProfilePromptFileError {
  return new ProfilePromptFileError({
    message: `Profile '${profile}' prompt file '${resolvedPath}' ${detail}`,
    cause,
  });
}

class MissingPromptFileError extends ProfilePromptFileError {}

function errorDetail({ error }: { readonly error: unknown }): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether a declared path is a user's own; the package's are relative. */
export function isUserDeclaredPath({
  declaredPath,
}: {
  readonly declaredPath: string;
}): boolean {
  return declaredPath.startsWith("~/") || path.isAbsolute(declaredPath);
}

export function resolveUserPromptFilePath({
  declaredPath,
  home,
}: {
  readonly declaredPath: string;
  /** The session's home a `~/` prompt file expands under. */
  readonly home: RuntimeInputs["home"];
}): string {
  if (!isUserDeclaredPath({ declaredPath }))
    throw new Error("promptFile must be absolute or begin with ~/");
  return expandHome({ value: declaredPath, home });
}

/** Open, verify, and bounded-read one immutable descriptor to avoid path races. */
function readVerifiedPromptFile({
  profile,
  resolvedPath,
}: {
  readonly profile: string;
  readonly resolvedPath: string;
}): string {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      resolvedPath,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    const missing = isErrnoError(error) && error.code === "ENOENT";
    const failure = promptFileError({
      profile,
      resolvedPath,
      detail: missing
        ? "does not exist"
        : `is not readable: ${errorDetail({ error })}`,
      cause: error,
    });
    if (missing)
      throw new MissingPromptFileError({
        message: failure.message,
        cause: error,
      });
    throw failure;
  }
  try {
    const status = fs.fstatSync(descriptor);
    if (!status.isFile())
      throw promptFileError({
        profile,
        resolvedPath,
        detail: "must resolve to a regular file",
      });
    if (status.size > maximumPromptFileBytes)
      throw promptFileError({
        profile,
        resolvedPath,
        detail: `exceeds ${maximumPromptFileBytes} bytes`,
      });

    const bytes = Buffer.allocUnsafe(maximumPromptFileBytes + 1);
    let length = 0;
    while (length <= maximumPromptFileBytes) {
      const read = fs.readSync(
        descriptor,
        bytes,
        length,
        bytes.byteLength - length,
        null,
      );
      if (read === 0) break;
      length += read;
    }
    if (length > maximumPromptFileBytes)
      throw promptFileError({
        profile,
        resolvedPath,
        detail: `exceeds ${maximumPromptFileBytes} bytes`,
      });
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, length),
      );
    } catch {
      throw promptFileError({
        profile,
        resolvedPath,
        detail: "is not valid UTF-8",
      });
    }
  } catch (error) {
    if (error instanceof ProfilePromptFileError) throw error;
    // Neither the file's nor a system error on it: a bug, thrown as it is.
    if (error instanceof Error && !isErrnoError(error)) throw error;
    throw promptFileError({
      profile,
      resolvedPath,
      detail: `is not readable: ${errorDetail({ error })}`,
      cause: error,
    });
  } finally {
    fs.closeSync(descriptor);
  }
}

function existingPromptFile({
  profile,
  declaredPath,
  resolvedPath,
}: {
  readonly profile: string;
  readonly declaredPath: string;
  readonly resolvedPath: string;
}): PromptFileValidation {
  readVerifiedPromptFile({ profile, resolvedPath });
  return { declaredPath, resolvedPath, missing: false };
}

export function validatePromptFile({
  profile,
  declaredPath,
  allowMissing,
  home,
}: {
  readonly profile: string;
  readonly declaredPath: string;
  readonly allowMissing: boolean;
  /** The session's home a `~/` prompt file expands under. */
  readonly home: RuntimeInputs["home"];
}): PromptFileValidation {
  const resolvedPath = resolveUserPromptFilePath({ declaredPath, home });
  try {
    return existingPromptFile({ profile, declaredPath, resolvedPath });
  } catch (error) {
    if (!(error instanceof MissingPromptFileError)) throw error;
  }
  if (!allowMissing)
    throw promptFileError({ profile, resolvedPath, detail: "does not exist" });
  const parent = path.dirname(resolvedPath);
  let parentStatus: fs.Stats;
  try {
    parentStatus = fs.statSync(parent);
  } catch (error) {
    throw promptFileError({
      profile,
      resolvedPath,
      detail: `has no readable parent directory '${parent}': ${errorDetail({ error })}`,
    });
  }
  if (!parentStatus.isDirectory())
    throw promptFileError({
      profile,
      resolvedPath,
      detail: `has a parent '${parent}' that is not a directory`,
    });
  return { declaredPath, resolvedPath, missing: true };
}

export function createMissingPromptFile({
  validation,
  profile,
}: {
  readonly validation: PromptFileValidation;
  readonly profile: string;
}): CreatedPromptFile | undefined {
  if (!validation.missing) return undefined;
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      validation.resolvedPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      promptFileCreationMode,
    );
  } catch (error) {
    if (isErrnoError(error) && error.code === "EEXIST") {
      existingPromptFile({
        profile,
        declaredPath: validation.declaredPath,
        resolvedPath: validation.resolvedPath,
      });
      return undefined;
    }
    throw error;
  }
  try {
    const status = fs.fstatSync(descriptor);
    return {
      path: validation.resolvedPath,
      device: status.dev,
      inode: status.ino,
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

export function rollbackCreatedPromptFile({
  created,
}: {
  readonly created: CreatedPromptFile | undefined;
}): void {
  if (!created) return;
  try {
    const status = fs.lstatSync(created.path);
    if (
      status.isFile() &&
      status.dev === created.device &&
      status.ino === created.inode &&
      status.size === 0
    )
      fs.unlinkSync(created.path);
  } catch {
    // Best effort: never hide the original configuration commit error.
  }
}

export function readRuntimePromptFile({
  profile,
  declaredPath,
  allowPackageRelative,
  packageRoot,
  home,
}: {
  readonly profile: string;
  readonly declaredPath: string;
  readonly allowPackageRelative: boolean;
  readonly packageRoot: string;
  /** The session's home a `~/` prompt file expands under. */
  readonly home: RuntimeInputs["home"];
}): string {
  const resolvedPath =
    allowPackageRelative && !isUserDeclaredPath({ declaredPath })
      ? path.resolve(packageRoot, declaredPath)
      : resolveUserPromptFilePath({ declaredPath, home });
  return readVerifiedPromptFile({ profile, resolvedPath }).trim();
}
