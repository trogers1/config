import fs from "node:fs";
import { isErrnoError, isPermissionError } from "../modules/errno";
import { permissionBits, privateFileMode } from "./durableFiles";
import { effectiveUid } from "./uid";

// D22, D31: the one way the daemon reads a file it trusts as its own. The
// file must be a regular file, owned by the daemon's uid, mode 0600, within a
// size cap, and never reached through a final symlink. It is opened with
// O_NONBLOCK so a FIFO planted at the path is refused by the type check
// instead of blocking the single-threaded daemon until a writer appears.

/** Why a private file was refused; stable enough for callers to switch on. */
export type PrivateFileProblem =
  | "symlink"
  | "not_regular_file"
  | "wrong_owner"
  | "wrong_mode"
  | "access"
  | "oversize";

/** A file the daemon trusts is not safe to read. */
export class PrivateFileError extends Error {
  readonly filePath: string;
  readonly problem: PrivateFileProblem;
  readonly detail: string;

  constructor({
    filePath,
    problem,
    detail,
    cause,
  }: {
    readonly filePath: string;
    readonly problem: PrivateFileProblem;
    readonly detail: string;
    readonly cause?: unknown;
  }) {
    super(`Refusing to read ${filePath} (${problem}): ${detail}`, { cause });
    this.name = "PrivateFileError";
    this.filePath = filePath;
    this.problem = problem;
    this.detail = detail;
  }
}

type PrivateFileRead =
  | { readonly found: false }
  | { readonly found: true; readonly content: Buffer };

/**
 * True when something other than a regular file is at the path. Asked of the
 * path itself because the open's own error does not say so dependably: Node
 * has no name for the one macOS gives for a socket.
 */
function isNotRegularFile({
  filePath,
}: {
  readonly filePath: string;
}): boolean {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return stat !== undefined && !stat.isFile();
}

/**
 * Open without following a symlink or blocking; `undefined` if absent. What
 * is wrong with the path itself is a `PrivateFileError`; a fault of the
 * system's (no descriptors left, a failing disk) is thrown as it is.
 */
function openPrivateFile({ filePath }: { readonly filePath: string }) {
  try {
    return fs.openSync(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if (!isErrnoError(error)) throw error;
    if (error.code === "ENOENT") return undefined;
    if (error.code === "ELOOP")
      throw new PrivateFileError({
        filePath,
        problem: "symlink",
        detail: "the path is a symlink",
        cause: error,
      });
    // By a mode or an owner, of the file or a directory above it, or by the
    // system.
    if (isPermissionError({ error }))
      throw new PrivateFileError({
        filePath,
        problem: "access",
        detail: "the daemon has no permission to read it",
        cause: error,
      });
    if (error.code === "ENOTDIR" || isNotRegularFile({ filePath }))
      throw new PrivateFileError({
        filePath,
        problem: "not_regular_file",
        detail: "the path does not lead to a regular file",
        cause: error,
      });
    throw error;
  }
}

/**
 * Check what an open descriptor (or an lstat) says about a file: a regular
 * file, owned by this uid, mode 0600, and within `maxBytes` when given. For
 * callers that open the file themselves.
 */
export function assertPrivateRegularFile({
  filePath,
  stat,
  maxBytes = Number.POSITIVE_INFINITY,
}: {
  readonly filePath: string;
  readonly stat: fs.Stats;
  readonly maxBytes?: number;
}): void {
  if (!stat.isFile())
    throw new PrivateFileError({
      filePath,
      problem: "not_regular_file",
      detail: "it is not a regular file",
    });
  const uid = effectiveUid();
  if (stat.uid !== uid)
    throw new PrivateFileError({
      filePath,
      problem: "wrong_owner",
      detail: `it is owned by uid ${stat.uid}, not ${uid}`,
    });
  const mode = stat.mode & permissionBits;
  if (mode !== privateFileMode)
    throw new PrivateFileError({
      filePath,
      problem: "wrong_mode",
      detail: `its mode is ${mode.toString(8)}, not ${privateFileMode.toString(8)}`,
    });
  if (stat.size > maxBytes)
    throw new PrivateFileError({
      filePath,
      problem: "oversize",
      detail: `it is ${stat.size} bytes, over the ${maxBytes} byte limit`,
    });
}

/**
 * Read a private regular file no larger than `maxBytes`. A missing file is
 * `{ found: false }`; anything else wrong throws a `PrivateFileError`.
 */
export function readPrivateRegularFile({
  filePath,
  maxBytes,
}: {
  readonly filePath: string;
  readonly maxBytes: number;
}): PrivateFileRead {
  const descriptor = openPrivateFile({ filePath });
  if (descriptor === undefined) return { found: false };
  let content: Buffer;
  try {
    assertPrivateRegularFile({
      filePath,
      stat: fs.fstatSync(descriptor),
      maxBytes,
    });
    content = fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  // The file may have grown between the size check and the read.
  if (content.length > maxBytes)
    throw new PrivateFileError({
      filePath,
      problem: "oversize",
      detail: `it is ${content.length} bytes, over the ${maxBytes} byte limit`,
    });
  return { found: true, content };
}
