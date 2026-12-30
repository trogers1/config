import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

/**
 * pi-guard's own state under the user's home directory. Every directory on the
 * way must be owned by the user and not group- or world-writable; files must
 * also be unreadable by others. A violation throws, never repairs.
 */
export function unsafePrivateStatePathMessage({
  label,
  file,
}: {
  readonly label: string;
  readonly file: string;
}): string {
  return `Unsafe ${label} path: ${file}`;
}

class UnsafePrivateStatePathError extends Error {
  constructor({
    label,
    file,
  }: {
    readonly label: string;
    readonly file: string;
  }) {
    super(unsafePrivateStatePathMessage({ label, file }));
    this.name = "UnsafePrivateStatePathError";
  }
}

function hasErrorCode({
  error,
  code,
}: {
  readonly error: unknown;
  readonly code: string;
}): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function isMissing({ error }: { readonly error: unknown }): boolean {
  return hasErrorCode({ error, code: "ENOENT" });
}

/**
 * The one definition of private: owned by the user and not group- or
 * world-writable; a file must also be unreadable by others and have no other
 * hard link, so it cannot alias another of the user's files.
 */
function assertPrivateStat({
  stat,
  file,
  directory,
  label,
}: {
  readonly stat: fs.Stats;
  readonly file: string;
  readonly directory: boolean;
  readonly label: string;
}): void {
  if (
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o022) !== 0 ||
    (!directory && ((stat.mode & 0o077) !== 0 || stat.nlink !== 1))
  )
    throw new UnsafePrivateStatePathError({ label, file });
}

/** Returns false only for a missing path when `allowMissing` is set. */
function checkPrivatePath({
  file,
  directory,
  label,
  allowMissing = false,
}: {
  readonly file: string;
  readonly directory: boolean;
  /** Names the state in the error, for example "decision log". */
  readonly label: string;
  readonly allowMissing?: boolean;
}): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (allowMissing && isMissing({ error })) return false;
    throw error;
  }
  // lstat: a symlink is neither a file nor a directory here.
  assertPrivateStat({ stat, file, directory, label });
  return true;
}

/**
 * Open a private file without following symlinks and check the descriptor
 * itself, so the file checked is the file used. A planted FIFO is refused
 * without waiting for its writer. Undefined when it is missing and `flags` do
 * not create it. The caller closes the descriptor.
 */
export function openPrivateFile({
  file,
  label,
  flags,
}: {
  readonly file: string;
  readonly label: string;
  /** fs.constants open flags; O_NOFOLLOW and O_NONBLOCK are always added. */
  readonly flags: number;
}): { readonly descriptor: number; readonly stat: fs.Stats } | undefined {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      file,
      flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      0o600,
    );
  } catch (error) {
    if (isMissing({ error })) return undefined;
    // O_NOFOLLOW refuses a symlink with ELOOP.
    if (hasErrorCode({ error, code: "ELOOP" }))
      throw new UnsafePrivateStatePathError({ label, file });
    throw error;
  }
  try {
    const stat = fs.fstatSync(descriptor);
    assertPrivateStat({ stat, file, directory: false, label });
    return { descriptor, stat };
  } catch (error) {
    fs.closeSync(descriptor);
    throw error;
  }
}

/**
 * Read a private file through one descriptor opened without following
 * symlinks, so the file checked is the file read. Returns undefined when it
 * is missing; throws when it is unsafe or larger than `maxBytes`.
 */
export function readPrivateFile({
  file,
  label,
  maxBytes,
}: {
  readonly file: string;
  readonly label: string;
  readonly maxBytes: number;
}): string | undefined {
  const opened = openPrivateFile({
    file,
    label,
    flags: fs.constants.O_RDONLY,
  });
  if (opened === undefined) return undefined;
  const { descriptor, stat } = opened;
  try {
    if (stat.size > maxBytes)
      throw new Error(
        `Invalid ${label} file: ${file} exceeds ${maxBytes} bytes`,
      );
    return fs.readFileSync(descriptor, "utf8");
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Replace a private file atomically: write a new 0600 file beside it, then
 * rename it over the old one. The caller checks the directory first.
 */
export function writePrivateFile({
  file,
  label,
  contents,
}: {
  readonly file: string;
  readonly label: string;
  readonly contents: string;
}): void {
  checkPrivatePath({ file, directory: false, label, allowMissing: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * Check every directory from `root` down to `directory`, creating missing
 * ones with mode 0700 when `create` is set. Returns false when a directory is
 * missing and `create` is not set.
 */
export function checkPrivateDirectory({
  root,
  directory,
  label,
  create,
}: {
  /** The trusted ancestor checked first, normally the home directory. */
  readonly root: string;
  readonly directory: string;
  readonly label: string;
  readonly create: boolean;
}): boolean {
  const relative = path.relative(root, directory);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new UnsafePrivateStatePathError({ label, file: directory });
  const segments = relative.split(path.sep).filter(Boolean);
  const directories = [
    root,
    ...segments.map((_segment, index) =>
      path.join(root, ...segments.slice(0, index + 1)),
    ),
  ];
  for (const current of directories) {
    if (
      !checkPrivatePath({
        file: current,
        directory: true,
        label,
        allowMissing: true,
      })
    ) {
      if (!create) return false;
      fs.mkdirSync(current, { mode: 0o700 });
      checkPrivatePath({ file: current, directory: true, label });
    }
  }
  return true;
}
