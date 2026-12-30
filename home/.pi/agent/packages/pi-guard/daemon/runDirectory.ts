import fs from "node:fs";
import { isErrnoError, isPermissionError } from "../modules/errno";
import { permissionBits } from "./durableFiles";
import { effectiveUid } from "./uid";

// D26: the state root and its `run/` directory hold the sockets, so both must
// be private to the daemon's uid. The daemon creates `run/` itself and
// refuses, rather than repairs, anything it finds that is not private.

export const privateDirectoryMode = 0o700;

/** A directory the daemon needs is missing or is not private to its uid. */
export class UnsafeDirectoryError extends Error {
  readonly directory: string;
  readonly problem: string;

  constructor({
    directory,
    problem,
    cause,
  }: {
    readonly directory: string;
    readonly problem: string;
    readonly cause?: unknown;
  }) {
    super(`Refusing to use ${directory}: ${problem}`, { cause });
    this.name = "UnsafeDirectoryError";
    this.directory = directory;
    this.problem = problem;
  }
}

/** What is at the path, unfollowed; `undefined` if nothing is. */
function inspectDirectory({ directory }: { readonly directory: string }) {
  try {
    return fs.lstatSync(directory, { throwIfNoEntry: false });
  } catch (cause) {
    if (isPermissionError({ error: cause }))
      throw new UnsafeDirectoryError({
        directory,
        problem: "the daemon has no permission to inspect it",
        cause,
      });
    // A directory above it is a file, or a symlink loop.
    if (
      isErrnoError(cause) &&
      (cause.code === "ENOTDIR" || cause.code === "ELOOP")
    )
      throw new UnsafeDirectoryError({
        directory,
        problem: "the path does not lead to a directory",
        cause,
      });
    throw cause;
  }
}

/**
 * Require a real directory (not a symlink to one) owned by this uid with
 * mode 0700. A directory is never repaired: a wrong mode or owner means
 * something else touched Guard's state.
 */
export function assertPrivateDirectory({
  directory,
}: {
  readonly directory: string;
}): void {
  const stat = inspectDirectory({ directory });
  if (stat === undefined)
    throw new UnsafeDirectoryError({
      directory,
      problem: "it does not exist",
    });
  if (!stat.isDirectory())
    throw new UnsafeDirectoryError({
      directory,
      problem: "it is not a directory (a symlink is refused too)",
    });
  const uid = effectiveUid();
  if (stat.uid !== uid)
    throw new UnsafeDirectoryError({
      directory,
      problem: `it is owned by uid ${stat.uid}, not ${uid}`,
    });
  const mode = stat.mode & permissionBits;
  if (mode !== privateDirectoryMode)
    throw new UnsafeDirectoryError({
      directory,
      problem: `its mode is ${mode.toString(8)}, not ${privateDirectoryMode.toString(8)}`,
    });
}

/**
 * Make sure a directory exists, private, and return once it is checked. The
 * parent must already exist. An existing directory is verified, never
 * repaired.
 */
export function ensurePrivateDirectory({
  directory,
}: {
  readonly directory: string;
}): void {
  if (fs.lstatSync(directory, { throwIfNoEntry: false }) === undefined) {
    fs.mkdirSync(directory, { mode: privateDirectoryMode });
    // mkdir's mode is masked by the umask, which can only remove bits.
    fs.chmodSync(directory, privateDirectoryMode);
  }
  assertPrivateDirectory({ directory });
}

/**
 * Check the state root and make sure `run/` exists, private. The state root
 * must already exist: its creation belongs to install, not to the daemon.
 */
export function prepareRunDirectory({
  stateRoot,
  runDirectory,
}: {
  readonly stateRoot: string;
  readonly runDirectory: string;
}): void {
  assertPrivateDirectory({ directory: stateRoot });
  ensurePrivateDirectory({ directory: runDirectory });
}
