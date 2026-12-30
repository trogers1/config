import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isErrnoError } from "./errno";

// Real filesystem errors are used as the positive case; no doubles.
describe("isErrnoError", () => {
  it("accepts an error thrown by the filesystem", () => {
    const missing = path.join(os.tmpdir(), "pi-guard-errno-absent-path");
    let thrown: unknown;
    try {
      fs.statSync(missing);
    } catch (error) {
      thrown = error;
    }
    expect(isErrnoError(thrown)).toBe(true);
  });

  it("refuses an error whose code is not a string", () => {
    expect(isErrnoError(Object.assign(new Error("x"), { code: 2 }))).toBe(
      false,
    );
  });

  it("refuses an error with no code and a non-error with a code", () => {
    expect(isErrnoError(new Error("x"))).toBe(false);
    expect(isErrnoError({ code: "ENOENT" })).toBe(false);
  });
});
