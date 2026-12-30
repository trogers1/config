import { describe, expect, it } from "vitest";
import {
  directoryGlobSchema,
  matchDirectoryGlobs,
  validateDirectoryGlob,
  validateDirectoryGlobs,
  type DirectoryGlobDeclaration,
} from "./directoryGlobs";
import { extendProfile, type ProfilePolicyFragment } from "./policyHelpers";
import { Value } from "typebox/value";

const testHome = "/Users/test";

describe("directory glob declarations", () => {
  it("strips declaration-only metadata while composing runtime policy", () => {
    const base: ProfilePolicyFragment = {
      tools: {},
      readPaths: [],
      writePaths: [],
      directoryGlobs: ["/base/declaration"],
    };
    const resolved = extendProfile(base, {
      directoryGlobs: ["/work/app"],
      tools: {},
    });
    expect(resolved).not.toHaveProperty("directoryGlobs");
  });

  it("enforces collection bounds, uniqueness, and collection-shaped success", () => {
    expect(validateDirectoryGlobs([])).toMatchObject({
      valid: false,
      code: "empty-collection",
    });
    expect(
      validateDirectoryGlobs(
        Array.from({ length: 129 }, (_, index) => `/work/${index}`),
      ),
    ).toMatchObject({ valid: false, code: "too-many-globs" });
    expect(
      validateDirectoryGlobs(
        Array.from({ length: 128 }, (_, index) => `/work/${index}`),
      ),
    ).toMatchObject({ valid: true });
    expect(validateDirectoryGlobs(["/work/*", "/work/*"])).toMatchObject({
      valid: false,
      code: "duplicate",
    });
    const result = validateDirectoryGlobs(["/work/*"]);
    expect(result).toEqual({ valid: true, value: ["/work/*"] });
  });

  it("keeps the schema aligned with canonical grammar boundaries", () => {
    for (const value of [
      "/tmp//app",
      "/tmp/app/",
      "/tmp/../app",
      "/tmp/[ab]",
      "/tmp/***",
      "~/",
    ]) {
      expect(Value.Check(directoryGlobSchema, value)).toBe(false);
    }
  });

  it.each([
    ["relative", "projects/app"],
    ["user home prefix", "~other/app"],
    ["backslash", "/tmp\\app"],
    ["repeated separator", "/tmp//app"],
    ["trailing separator", "/tmp/app/"],
    ["dot segment", "/tmp/./app"],
    ["unsupported syntax", "/tmp/[ab]"],
    ["triple star", "/tmp/***"],
  ])("rejects %s", (_name, value) => {
    expect(validateDirectoryGlob(value).valid).toBe(false);
  });

  it.each([
    "/",
    "~",
    "/tmp",
    "/tmp/project",
    "~/Code/*",
    "/tmp/**/frontend",
    "/tmp/a?",
  ])("accepts canonical %s", (value) =>
    expect(validateDirectoryGlob(value)).toMatchObject({ valid: true }),
  );

  it("matches the root and lexical descendants, but not a near prefix", () => {
    const declarations: DirectoryGlobDeclaration[] = [
      ["project", ["/work/app"]],
    ];
    expect(
      matchDirectoryGlobs({ cwd: "/work/app", declarations, home: testHome })
        ?.profile,
    ).toBe("project");
    expect(
      matchDirectoryGlobs({
        cwd: "/work/app/src/../src",
        declarations,
        home: testHome,
      }),
    ).toBeUndefined();
    expect(
      matchDirectoryGlobs({
        cwd: "/work/application",
        declarations,
        home: testHome,
      }),
    ).toBeUndefined();
  });

  it("supports *, **, ?, and home expansion without filesystem access", () => {
    const declarations: DirectoryGlobDeclaration[] = [
      ["star", ["/work/app/*"]],
      ["deep", ["/work/**/frontend"]],
      ["question", ["/work/app/v?"]],
      ["home", ["~/Code/client"]],
      ["home-root", ["~"]],
    ];
    expect(
      matchDirectoryGlobs({
        cwd: "/work/app/one",
        declarations,
        home: testHome,
      })?.profile,
    ).toBe("star");
    expect(
      matchDirectoryGlobs({
        cwd: "/work/a/b/frontend/src",
        declarations,
        home: testHome,
      })?.profile,
    ).toBe("deep");
    expect(
      matchDirectoryGlobs({
        cwd: "/work/frontend",
        declarations,
        home: testHome,
      })?.profile,
    ).toBe("deep");
    expect(
      matchDirectoryGlobs({
        cwd: "/work/a/b/c/frontend",
        declarations,
        home: testHome,
      })?.profile,
    ).toBe("deep");
    expect(
      matchDirectoryGlobs({ cwd: "/work/app/v2", declarations, home: testHome })
        ?.profile,
    ).toBe("question");
    // `/work/app/*` selects a one-segment project root, then that root's
    // descendants remain in scope.
    expect(
      matchDirectoryGlobs({
        cwd: "/work/app/v/a",
        declarations,
        home: testHome,
      })?.profile,
    ).toBe("star");
    expect(
      matchDirectoryGlobs({
        cwd: `${testHome}/Code/client/src`,
        declarations,
        home: testHome,
      })?.profile,
    ).toBe("home");
    expect(
      matchDirectoryGlobs({
        cwd: `${testHome}/Documents`,
        declarations,
        home: testHome,
      })?.profile,
    ).toBe("home-root");
  });

  it("expands ~/ under a root home without a doubled separator", () => {
    const declarations: DirectoryGlobDeclaration[] = [
      ["home", ["~/Code/client"]],
    ];
    expect(
      matchDirectoryGlobs({ cwd: "/Code/client/src", declarations, home: "/" })
        ?.profile,
    ).toBe("home");
  });

  it("rejects non-canonical CWDs and homes without resolving paths", () => {
    expect(
      matchDirectoryGlobs({
        cwd: "work/app",
        declarations: [["relative", ["/work/**"]]],
        home: testHome,
      }),
    ).toBeUndefined();
    expect(
      matchDirectoryGlobs({
        cwd: `${testHome}/Code/app`,
        declarations: [["home", ["~/Code/app"]]],
        home: `${testHome}/`,
      }),
    ).toBeUndefined();
    expect(
      matchDirectoryGlobs({
        cwd: "/work/app",
        declarations: [["bad-home", ["~/app"]]],
        home: "relative",
      }),
    ).toBeUndefined();
  });

  it("ranks expanded literal prefix before matched ancestor depth", () => {
    expect(
      matchDirectoryGlobs({
        cwd: "/work/client/src",
        declarations: [
          ["broad", ["/work/**"]],
          ["exact", ["/work/client"]],
        ],
        home: testHome,
      })?.profile,
    ).toBe("exact");
  });

  it("treats expanded home and absolute patterns as equally specific", () => {
    const absoluteRoot = `${testHome}/Code/app`;
    const match = matchDirectoryGlobs({
      cwd: `${absoluteRoot}/src`,
      declarations: [
        ["absolute", [absoluteRoot]],
        ["home", ["~/Code/app"]],
      ],
      home: testHome,
    });
    expect(match?.profile).toBe("home");
    expect(match?.literalPrefixCharacters).toBe(absoluteRoot.length);
  });

  it("ranks literal prefix, then matched root depth, then declaration order", () => {
    const declarations: DirectoryGlobDeclaration[] = [
      ["broad", ["/work/*"]],
      ["prefix", ["/work/client-*"]],
      ["deep", ["/work/client-app"]],
      ["latest", ["/work/client-app"]],
    ];
    const match = matchDirectoryGlobs({
      cwd: "/work/client-app/src",
      declarations,
      home: testHome,
    });
    expect(match?.profile).toBe("latest");
    expect(match?.declarationIndex).toBe(3);
  });

  it("matches the root declaration and uses lexical ancestor roots", () => {
    expect(
      matchDirectoryGlobs({
        cwd: "/any/project",
        declarations: [["root", ["/"]]],
        home: testHome,
      })?.profile,
    ).toBe("root");
    expect(
      matchDirectoryGlobs({
        cwd: "/work/app/src",
        declarations: [["project", ["/work/app"]]],
        home: testHome,
      })?.glob,
    ).toBe("/work/app");
  });

  it("skips malformed declarations and bounds oversized matcher input", () => {
    const declarations: DirectoryGlobDeclaration[] = [
      ["bad", ["relative"]],
      ["good", ["/work/app"]],
    ];
    expect(
      matchDirectoryGlobs({ cwd: "/work/app", declarations, home: testHome })
        ?.profile,
    ).toBe("good");
    expect(
      matchDirectoryGlobs({
        cwd: `/work/${"x".repeat(5000)}`,
        declarations: [["huge", ["/work/**"]]],
        home: testHome,
      }),
    ).toBeUndefined();
  });
});
