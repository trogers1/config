import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalPath, PathResolutionError } from "./canonicalPath";

let directory: string;

beforeEach(() => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-canonical-")),
  );
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("canonicalPath", () => {
  it("keeps missing trailing segments under a resolved ancestor", () => {
    fs.mkdirSync(path.join(directory, "real"));
    fs.symlinkSync(path.join(directory, "real"), path.join(directory, "link"));
    expect(
      canonicalPath({ filePath: path.join(directory, "link", "a", "b.txt") }),
    ).toBe(path.join(directory, "real", "a", "b.txt"));
  });

  it("follows a dangling chain to the file a write would create", () => {
    fs.symlinkSync("second", path.join(directory, "first"));
    fs.symlinkSync(path.join("nested", ".env"), path.join(directory, "second"));
    expect(canonicalPath({ filePath: path.join(directory, "first") })).toBe(
      path.join(directory, "nested", ".env"),
    );
  });

  // The kernel applies `..` to the link's target, not to the link.
  it("applies .. to what a link reaches", () => {
    fs.mkdirSync(path.join(directory, "real", "sub"), { recursive: true });
    fs.symlinkSync(
      path.join(directory, "real", "sub"),
      path.join(directory, "link"),
    );
    expect(
      canonicalPath({
        filePath: `${path.join(directory, "link")}${path.sep}..${path.sep}secret`,
      }),
    ).toBe(path.join(directory, "real", "secret"));
  });

  it.each([
    { label: "relative", target: ["..", "link", "..", "created"] },
    { label: "absolute", target: [] as string[] },
  ])(
    "applies .. in a dangling link's $label target to what it reaches",
    ({ target }) => {
      fs.mkdirSync(path.join(directory, "real", "sub"), { recursive: true });
      fs.mkdirSync(path.join(directory, "links"));
      fs.symlinkSync(
        path.join(directory, "real", "sub"),
        path.join(directory, "link"),
      );
      const spelled =
        target.length > 0
          ? target.join(path.sep)
          : [path.join(directory, "link"), "..", "created"].join(path.sep);
      fs.symlinkSync(spelled, path.join(directory, "links", "draft"));
      expect(
        canonicalPath({ filePath: path.join(directory, "links", "draft") }),
      ).toBe(path.join(directory, "real", "created"));
    },
  );

  it("reports a link whose target re-enters it through .. as a loop", () => {
    const loop = path.join(directory, "d");
    fs.symlinkSync(["d", "..", "missing"].join(path.sep), loop);
    expect(() => canonicalPath({ filePath: loop })).toThrow(
      expect.objectContaining({
        name: PathResolutionError.name,
        reason: "loop",
      }),
    );
  });

  // The kernel stops at the missing directory (ENOENT), but Guard keeps a
  // missing segment's spelling and applies the `..`, so it re-enters the
  // link; the depth limit must still fail closed rather than recurse.
  it.each([
    [["missing", "..", "d", "..", "d"]],
    [["missing", "..", "d", "x", "..", "y"]],
  ])(
    "reports a link re-entered after a missing directory as a loop: %j",
    (target) => {
      const loop = path.join(directory, "d");
      fs.symlinkSync(target.join(path.sep), loop);
      expect(() => canonicalPath({ filePath: loop })).toThrow(
        expect.objectContaining({
          name: PathResolutionError.name,
          reason: "loop",
        }),
      );
    },
  );

  // Only the shell expands wildcards, and only in an operand's own text.
  describe("treats wildcard characters as literal", () => {
    const bracketed = () => path.join(directory, "br[x]");

    it("in a directory before ..", () => {
      fs.mkdirSync(path.join(bracketed(), "sub"), { recursive: true });
      expect(
        canonicalPath({
          filePath: [bracketed(), "sub", "..", "made"].join(path.sep),
        }),
      ).toBe(path.join(bracketed(), "made"));
    });

    it("in a dangling link's target", () => {
      fs.mkdirSync(path.join(bracketed(), "sub"), { recursive: true });
      const draft = path.join(bracketed(), "draft");
      fs.symlinkSync(
        ["..", path.basename(bracketed()), "sub", "..", "made"].join(path.sep),
        draft,
      );
      expect(canonicalPath({ filePath: draft })).toBe(
        path.join(bracketed(), "made"),
      );
    });
  });

  it("requires an absolute path", () => {
    expect(() => canonicalPath({ filePath: "relative" })).toThrow(
      "absolute path",
    );
  });

  it("throws on a link loop rather than returning the spelling", () => {
    fs.symlinkSync("loop", path.join(directory, "loop"));
    expect(() =>
      canonicalPath({ filePath: path.join(directory, "loop") }),
    ).toThrow(
      expect.objectContaining({
        name: PathResolutionError.name,
        reason: "loop",
      }),
    );
  });

  // Root can search any directory, so the probe proves nothing there.
  it.skipIf(process.getuid?.() === 0)(
    "reports an unsearchable directory as an access failure",
    () => {
      const locked = path.join(directory, "locked");
      fs.mkdirSync(path.join(locked, "inner"), { recursive: true });
      fs.chmodSync(locked, 0o000);
      try {
        expect(() =>
          canonicalPath({ filePath: path.join(locked, "inner", "file") }),
        ).toThrow(
          expect.objectContaining({
            name: PathResolutionError.name,
            reason: "access",
          }),
        );
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    },
  );
});
