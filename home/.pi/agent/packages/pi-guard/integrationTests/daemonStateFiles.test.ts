import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  permissionBits,
  privateFileMode,
  writeFileDurably,
} from "../daemon/durableFiles";
import {
  UnsafeDirectoryError,
  ensurePrivateDirectory,
  privateDirectoryMode,
} from "../daemon/runDirectory";
import {
  StateFileError,
  readStateFile,
  writeStateFile,
  type StateFileProblem,
} from "../daemon/stateFiles";
import { plantFifo, refusedBeforeWriter } from "./support/fifo";
import {
  groupReadableDirectoryMode,
  groupReadableMode,
} from "./support/fileModes";

// D21, D22, D31: durable writes and versioned state files, on a real
// filesystem. The one substitute is a spy on `fs.fsyncSync` that calls
// through: the order of flushes is not observable otherwise. APFS drive-cache
// durability is not verified by any test here.

const maxBytes = 4096;
const currentVersion = 2;
const fileName = "state.json";
const readOnlyDirectoryMode = 0o500;

const schema = Type.Object(
  { counter: Type.Integer(), label: Type.String() },
  { additionalProperties: false },
);
const sample = { counter: 7, label: "first" };
const replacement = { counter: 8, label: "second" };

const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    fs.chmodSync(directory, privateDirectoryMode);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/** A real, private (0700) temporary directory. */
function temporaryDirectory(): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-state-")),
  );
  directories.push(directory);
  return directory;
}

function newFilePath(): string {
  return path.join(temporaryDirectory(), fileName);
}

function modeOf({ target }: { readonly target: string }): number {
  return fs.lstatSync(target).mode & permissionBits;
}

function writeSample({ filePath }: { readonly filePath: string }): void {
  writeStateFile({
    filePath,
    version: currentVersion,
    schema,
    data: sample,
    maxBytes,
  });
}

function readSample({ filePath }: { readonly filePath: string }) {
  return readStateFile({
    filePath,
    version: currentVersion,
    schema,
    maxBytes,
  });
}

function problemOf({ action }: { readonly action: () => unknown }) {
  try {
    action();
  } catch (error) {
    if (error instanceof StateFileError) return error.problem;
    throw error;
  }
  throw new Error("Expected the action to throw a StateFileError");
}

function expectProblem({
  action,
  problem,
}: {
  readonly action: () => unknown;
  readonly problem: StateFileProblem;
}): void {
  expect(problemOf({ action })).toBe(problem);
}

describe("private directories", () => {
  it("creates a missing directory with mode 0700", () => {
    const directory = path.join(temporaryDirectory(), "store");
    ensurePrivateDirectory({ directory });
    expect(modeOf({ target: directory })).toBe(privateDirectoryMode);
  });

  it("accepts an existing private directory unchanged", () => {
    const directory = temporaryDirectory();
    expect(() => ensurePrivateDirectory({ directory })).not.toThrow();
  });

  it("refuses, and does not repair, a directory that is not private", () => {
    const directory = temporaryDirectory();
    fs.chmodSync(directory, groupReadableDirectoryMode);
    expect(() => ensurePrivateDirectory({ directory })).toThrow(
      UnsafeDirectoryError,
    );
    expect(modeOf({ target: directory })).toBe(groupReadableDirectoryMode);
  });

  it("refuses a symlink to a directory", () => {
    const link = path.join(temporaryDirectory(), "link");
    fs.symlinkSync(temporaryDirectory(), link);
    expect(() => ensurePrivateDirectory({ directory: link })).toThrow(
      UnsafeDirectoryError,
    );
  });
});

describe("durable writes", () => {
  it("replaces a file's content, privately, leaving no temporary file", () => {
    const filePath = newFilePath();
    fs.writeFileSync(filePath, "old");
    writeFileDurably({ filePath, content: "new" });
    expect(fs.readFileSync(filePath, "utf8")).toBe("new");
    expect(modeOf({ target: filePath })).toBe(privateFileMode);
    expect(fs.readdirSync(path.dirname(filePath))).toEqual([fileName]);
  });

  it("keeps the old content when the write fails", () => {
    const filePath = newFilePath();
    const directory = path.dirname(filePath);
    fs.writeFileSync(filePath, "old");
    fs.chmodSync(directory, readOnlyDirectoryMode);
    expect(() => writeFileDurably({ filePath, content: "new" })).toThrow(
      expect.objectContaining({ code: "EACCES" }),
    );
    fs.chmodSync(directory, privateDirectoryMode);
    expect(fs.readFileSync(filePath, "utf8")).toBe("old");
    expect(fs.readdirSync(directory)).toEqual([fileName]);
  });

  it("flushes the file, then the directory", () => {
    const filePath = newFilePath();
    const real = fs.fsyncSync.bind(fs);
    const flushed: string[] = [];
    vi.spyOn(fs, "fsyncSync").mockImplementation((descriptor) => {
      flushed.push(
        fs.fstatSync(descriptor).isDirectory() ? "directory" : "file",
      );
      real(descriptor);
    });
    writeFileDurably({ filePath, content: "content" });
    expect(flushed).toEqual(["file", "directory"]);
  });
});

describe("versioned state files", () => {
  it("round-trips data and writes the versioned envelope privately", () => {
    const filePath = newFilePath();
    writeSample({ filePath });
    expect(readSample({ filePath })).toEqual({ found: true, data: sample });
    expect(JSON.parse(fs.readFileSync(filePath, "utf8"))).toEqual({
      version: currentVersion,
      data: sample,
    });
    expect(modeOf({ target: filePath })).toBe(privateFileMode);
  });

  it("replaces the previous data on a second write", () => {
    const filePath = newFilePath();
    writeSample({ filePath });
    writeStateFile({
      filePath,
      version: currentVersion,
      schema,
      data: replacement,
      maxBytes,
    });
    expect(readSample({ filePath })).toEqual({
      found: true,
      data: replacement,
    });
  });

  it("reports a missing file as not found, not as empty data", () => {
    expect(readSample({ filePath: newFilePath() })).toEqual({ found: false });
  });

  it("fails closed on a file from a newer version", () => {
    const filePath = newFilePath();
    writeStateFile({
      filePath,
      version: currentVersion + 1,
      schema,
      data: sample,
      maxBytes,
    });
    expectProblem({
      action: () => readSample({ filePath }),
      problem: "future_version",
    });
  });

  it("fails closed on a file from an older version it has no migration for", () => {
    const filePath = newFilePath();
    writeStateFile({
      filePath,
      version: currentVersion - 1,
      schema,
      data: sample,
      maxBytes,
    });
    expectProblem({
      action: () => readSample({ filePath }),
      problem: "unknown_version",
    });
  });

  it("refuses a symlinked file", () => {
    const filePath = newFilePath();
    const target = path.join(path.dirname(filePath), "target.json");
    writeSample({ filePath: target });
    fs.symlinkSync(target, filePath);
    expectProblem({
      action: () => readSample({ filePath }),
      problem: "symlink",
    });
  });

  it("refuses a symlinked directory", () => {
    const real = temporaryDirectory();
    writeSample({ filePath: path.join(real, fileName) });
    const link = path.join(temporaryDirectory(), "link");
    fs.symlinkSync(real, link);
    expect(() => readSample({ filePath: path.join(link, fileName) })).toThrow(
      UnsafeDirectoryError,
    );
    expect(() => writeSample({ filePath: path.join(link, fileName) })).toThrow(
      UnsafeDirectoryError,
    );
  });

  it("refuses a directory that is not private", () => {
    const filePath = newFilePath();
    writeSample({ filePath });
    fs.chmodSync(path.dirname(filePath), groupReadableDirectoryMode);
    expect(() => readSample({ filePath })).toThrow(UnsafeDirectoryError);
  });

  it("refuses a file that is not private", () => {
    const filePath = newFilePath();
    writeSample({ filePath });
    fs.chmodSync(filePath, groupReadableMode);
    expectProblem({
      action: () => readSample({ filePath }),
      problem: "wrong_mode",
    });
  });

  it("refuses a path that is not a regular file", () => {
    const filePath = newFilePath();
    fs.mkdirSync(filePath, { mode: privateDirectoryMode });
    expectProblem({
      action: () => readSample({ filePath }),
      problem: "not_regular_file",
    });
  });

  it("refuses a FIFO without waiting for a writer", () => {
    const filePath = newFilePath();
    plantFifo({ filePath });

    const { beforeWriter, result } = refusedBeforeWriter({
      filePath,
      run: () => problemOf({ action: () => readSample({ filePath }) }),
    });

    expect(beforeWriter).toBe(true);
    expect(result).toBe("not_regular_file" satisfies StateFileProblem);
  });

  it("refuses a file over the size limit, and refuses to write one", () => {
    const filePath = newFilePath();
    writeSample({ filePath });
    const size = fs.statSync(filePath).size;
    expectProblem({
      action: () =>
        readStateFile({
          filePath,
          version: currentVersion,
          schema,
          maxBytes: size - 1,
        }),
      problem: "oversize",
    });
    expectProblem({
      action: () =>
        writeStateFile({
          filePath,
          version: currentVersion,
          schema,
          data: replacement,
          maxBytes: size - 1,
        }),
      problem: "oversize",
    });
    expect(readSample({ filePath })).toEqual({ found: true, data: sample });
  });

  it("refuses content that is not JSON", () => {
    const filePath = newFilePath();
    fs.writeFileSync(filePath, "{ not json", { mode: privateFileMode });
    expectProblem({
      action: () => readSample({ filePath }),
      problem: "malformed",
    });
  });

  it("refuses data that does not match the schema", () => {
    const filePath = newFilePath();
    fs.writeFileSync(
      filePath,
      JSON.stringify({ version: currentVersion, data: { counter: "seven" } }),
      { mode: privateFileMode },
    );
    expectProblem({
      action: () => readSample({ filePath }),
      problem: "invalid_data",
    });
  });
});
