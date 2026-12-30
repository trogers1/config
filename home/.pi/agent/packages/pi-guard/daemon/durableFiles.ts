import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// D21, D31: Guard's authority files are replaced whole and durably. The new
// content goes to an exclusive temporary file in the same directory, is
// flushed, renamed over the target, and the directory is flushed, so a crash
// leaves the old file or the new one and never a mix. A failure surfaces as
// the underlying filesystem error and leaves the target untouched.
//
// Node's `fsync` on macOS does not issue `F_FULLFSYNC`, so the drive's own
// cache can still lose the write on power failure: durability is best effort.

/** The mode of every file Guard writes: private to the daemon's uid. */
export const privateFileMode = 0o600;
/** Masks a `stat.mode` down to its permission bits. */
export const permissionBits = 0o777;
const temporarySuffixBytes = 8;
const temporarySuffix = ".tmp";

/** Flush a directory's entries (a created or renamed file) to disk. */
export function fsyncDirectory({
  directory,
}: {
  readonly directory: string;
}): void {
  const descriptor = fs.openSync(
    directory,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
  );
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Replace `filePath` with `content`, durably and with a private mode. */
export function writeFileDurably({
  filePath,
  content,
}: {
  readonly filePath: string;
  readonly content: string | Uint8Array;
}): void {
  const temporaryPath = `${filePath}.${randomBytes(temporarySuffixBytes).toString("hex")}${temporarySuffix}`;
  // O_EXCL and O_NOFOLLOW: never write through something planted at the path.
  const descriptor = fs.openSync(
    temporaryPath,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_NOFOLLOW,
    privateFileMode,
  );
  try {
    try {
      // open's mode is masked by the umask, which can only remove bits.
      fs.fchmodSync(descriptor, privateFileMode);
      fs.writeFileSync(descriptor, content);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
  fsyncDirectory({ directory: path.dirname(filePath) });
}
