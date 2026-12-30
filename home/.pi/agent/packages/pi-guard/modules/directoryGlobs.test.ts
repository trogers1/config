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

/** Every list of 1 to `most` of `items`, repeats allowed. */
function sequences({
  items,
  most,
}: {
  readonly items: readonly string[];
  readonly most: number;
}): readonly (readonly string[])[] {
  if (most === 0) return [];
  const shorter = sequences({ items, most: most - 1 });
  return [
    ...items.map((item) => [item]),
    ...shorter.flatMap((sequence) => items.map((item) => [...sequence, item])),
  ];
}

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

  it("selects by the deepest ancestor that matches on its own, for every small pattern and path", () => {
    const pathOf = (segments: readonly string[]) => `/${segments.join("/")}`;
    // The meaning of a glob, for one path: a globstar is any run of segments.
    const meaningOf = (segments: readonly string[]) =>
      new RegExp(
        `^${segments
          .map((segment) =>
            segment === "**"
              ? "(?:/[^/]*)*"
              : `/${segment.replaceAll("*", "[^/]*").replaceAll("?", "[^/]")}`,
          )
          .join("")}$`,
        "u",
      );
    const wildcards = ["**", "*", "?", "*b", "?b*", "*a*b"];
    // Each starts with a wildcard, so all have an equally long literal prefix
    // and the matched depth decides.
    const patterns = [
      ...wildcards.map((wildcard) => [wildcard]),
      ...sequences({ items: [...wildcards, "a", "ab"], most: 2 }).flatMap(
        (rest) => wildcards.map((wildcard) => [wildcard, ...rest]),
      ),
    ];
    const paths = [
      [],
      ...sequences({ items: ["a", "b", "ab", "aab"], most: 3 }),
    ];

    const wrong: string[] = [];
    for (const pattern of patterns) {
      const meaning = meaningOf(pattern);
      for (const path of paths) {
        const depths = Array.from(
          { length: path.length + 1 },
          (_unused, depth) => depth,
        );
        const deepest = depths
          .filter((depth) => meaning.test(pathOf(path.slice(0, depth))))
          .at(-1);
        for (const depth of depths) {
          // Matches at exactly `depth`, and loses a tie to the later pattern.
          const probe = pathOf(Array.from({ length: depth }, () => "?*"));
          const selected = matchDirectoryGlobs({
            cwd: pathOf(path),
            declarations: [
              ["probe", [probe]],
              ["pattern", [pathOf(pattern)]],
            ],
            home: testHome,
          })?.profile;
          const expected =
            deepest !== undefined && deepest >= depth ? "pattern" : "probe";
          if (selected !== expected)
            wrong.push(
              `${pathOf(pattern)} in ${pathOf(path)} at ${depth}: ${selected}`,
            );
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each([
    {
      label: "one long segment after a globstar, in a deep path",
      glob: `/**/${"a".repeat(1000)}`,
      cwd: "/a".repeat(500),
    },
    {
      label: "many short segments after a globstar, in a deep path",
      glob: `/**${"/a".repeat(500)}/b`,
      cwd: "/a".repeat(1000),
    },
  ])("matches at once: $label", ({ glob, cwd }) => {
    const started = performance.now();
    expect(
      matchDirectoryGlobs({
        cwd,
        declarations: [["slow", [glob]]],
        home: testHome,
      }),
    ).toBeUndefined();
    // It took over 2 s when each ancestor was matched afresh.
    expect(performance.now() - started).toBeLessThan(500);
  });

  it.each([
    { label: "written in it", glob: "/work/\u{1f600}", home: testHome },
    { label: "from the home it names", glob: "~/**", home: "/work/\u{1f600}" },
  ])(
    "never matches a glob holding a character outside the Basic Multilingual Plane: $label",
    ({ glob, home }) => {
      expect(
        matchDirectoryGlobs({
          cwd: "/work/\u{1f600}",
          declarations: [["emoji", [glob]]],
          home,
        }),
      ).toBeUndefined();
    },
  );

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
