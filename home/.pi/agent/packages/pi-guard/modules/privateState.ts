import fs from "node:fs";
import path from "node:path";

/**
 * pi-guard's own state under the user's home directory. Every directory on the
 * way must be owned by the user and not group- or world-writable; files must
 * also be unreadable by others. A violation throws, never repairs.
 */
class UnsafePrivateStatePathError extends Error {
  constructor({
    label,
    file,
  }: {
    readonly label: string;
    readonly file: string;
  }) {
    super(`Unsafe ${label} path: ${file}`);
    this.name = "UnsafePrivateStatePathError";
  }
}

/** Returns false only for a missing path when `allowMissing` is set. */
export function checkPrivatePath({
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
    if (
      allowMissing &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return false;
    throw error;
  }
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o022) !== 0 ||
    (!directory && (stat.mode & 0o077) !== 0)
  )
    throw new UnsafePrivateStatePathError({ label, file });
  return true;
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
