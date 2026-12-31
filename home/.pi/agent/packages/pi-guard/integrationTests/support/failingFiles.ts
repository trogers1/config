import fs from "node:fs";
import { vi } from "vitest";

// A disk that fails for one file, which cannot be arranged from outside. The
// caller restores the mocks (`vi.restoreAllMocks`).

/** The failures these throw, so a test can tell them from any other. */
export const diskFullError = new Error("ENOSPC");
export const renameError = new Error("EIO");

/**
 * Fail every open of the file now at `filePath`, as a failing disk does, with
 * the error returned. A file put in its place later opens normally.
 */
export function failOpenOf({ filePath }: { readonly filePath: string }) {
  const failure = Object.assign(
    new Error(`EIO: i/o error, open '${filePath}'`),
    { code: "EIO" },
  );
  const { ino } = fs.lstatSync(filePath);
  const open = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
    if (
      file === filePath &&
      fs.lstatSync(filePath, { throwIfNoEntry: false })?.ino === ino
    )
      throw failure;
    return open(file, flags, mode);
  });
  return failure;
}

/** Fail every write of `content`, as a full disk does. */
export function failWriteOf({ content }: { readonly content: string }) {
  const write = fs.writeFileSync;
  return vi
    .spyOn(fs, "writeFileSync")
    .mockImplementation((file, data, options) => {
      if (data === content) throw diskFullError;
      write(file, data, options);
    });
}

/** Fail the renames that put a file at `filePath`: all, or the first only. */
export function failRenameTo({
  filePath,
  firstOnly = false,
}: {
  readonly filePath: string;
  readonly firstOnly?: boolean;
}) {
  const rename = fs.renameSync;
  let failed = false;
  return vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === filePath && !(firstOnly && failed)) {
      failed = true;
      throw renameError;
    }
    rename(from, to);
  });
}
