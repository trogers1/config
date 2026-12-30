import { homedir } from "node:os";
import { beforeEach, describe, expect, it } from "vitest";
import {
  extractCommandSubstitutions,
  extractShellCommands,
  matchesCommandPattern,
  normalizeCommandForDecision,
  splitShellCommands,
} from "./parse";
import {
  decideBashPathReferences,
  displayPath,
  emptyPathPolicyState,
  evaluatePathByPattern,
  isOutside,
  loadPathPolicies,
  matchesGlobPattern,
  resolveRequestedPath,
  type PathPolicyDecision,
  type PolicyDecision,
} from "./pathPolicy";
import { piRuntimeInputs } from "../piRuntimeInputs";
import type { ProfilePolicy } from "../policyHelpers";

describe("shell parser", () => {
  it("does not split quoted command separators", () => {
    expect(
      splitShellCommands('printf "a;b && c || d | e" && git status --short'),
    ).toEqual(['printf "a;b && c || d | e"', "git status --short"]);
  });

  it("finds executable commands in substitutions", () => {
    const command =
      "printf '$(git checkout inert)' && echo \"$(git checkout active)\"";

    expect(extractShellCommands(command)).toContain("git checkout active");
    expect(extractCommandSubstitutions(command)).toEqual([
      "git checkout active",
    ]);
  });

  it("normalizes command wrappers before matching command rules", () => {
    expect(normalizeCommandForDecision("command git status --short")).toBe(
      "git status --short",
    );
    expect(matchesCommandPattern("git status *", "git status --short")).toBe(
      true,
    );
  });

  it("treats ? as a single non-whitespace character in command patterns", () => {
    expect(matchesCommandPattern("echo ?", "echo x")).toBe(true);
    expect(matchesCommandPattern("echo ?", "echo  ")).toBe(false);
    expect(matchesCommandPattern("echo ?", "echo x y")).toBe(false);
  });
});

describe("shell path policy", () => {
  const policy = {
    tools: {},
    readPaths: [
      { pattern: "*", decision: "allow" },
      { pattern: "**/.env*", decision: "deny" },
    ],
    protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
    writePaths: [
      { pattern: "**", decision: "deny" },
      { pattern: "/tmp/**", decision: "allow" },
    ],
  } satisfies ProfilePolicy;

  let pathState = emptyPathPolicyState();

  beforeEach(() => {
    pathState = loadPathPolicies({
      previous: emptyPathPolicyState(),
      scopeRules: [],
      policies: [policy],
      startupCwd: process.cwd(),
      home: homedir(),
      guardPaths: piRuntimeInputs({}).guardPaths,
    });
  });

  /** A Bash path-reference request run at `root` under this policy. */
  function references({ root }: { readonly root: string }) {
    return { pathState, startupCwd: root, cwd: root, activePolicy: policy };
  }

  it("matches root, nested, and outside glob paths", () => {
    expect(matchesGlobPattern("**/.env", ".env")).toBe(true);
    expect(matchesGlobPattern("**/.env", "app/.env")).toBe(true);
    expect(matchesGlobPattern("**/.git/**", ".git/config")).toBe(true);
    expect(matchesGlobPattern("../**", "../other/file.txt")).toBe(true);
  });

  it("evaluates resolved paths and shell path references", () => {
    const root = "/workspace/project";
    const protectedPath = resolveRequestedPath({
      pathState,
      requestedPath: ".env",
      cwd: root,
    });
    const decision: PathPolicyDecision = evaluatePathByPattern({
      pathState,
      requestedPath: protectedPath,
      startupCwd: root,
      rules: policy.readPaths,
      defaultDecision: "allow",
      context: "read",
    });
    const policyDecision: PolicyDecision = decision;

    expect(policyDecision.decision).toBe("deny");
    expect(isOutside("/workspace/other", root)).toBe(true);
    expect(displayPath("/workspace/other", root)).toBe("/workspace/other");
    expect(
      decideBashPathReferences({
        ...references({ root }),
        commandSegments: ["cat .env"],
      }),
    ).toMatchObject({ decision: "deny", path: `${root}/.env` });
    expect(
      evaluatePathByPattern({
        pathState,
        requestedPath: `${root}/docs/file.md`,
        startupCwd: root,
        rules: policy.readPaths,
        defaultDecision: "allow",
        context: "read",
      }).decision,
    ).toBe("allow");
    expect(
      decideBashPathReferences({
        ...references({ root }),
        commandSegments: ["cat docs/file.md"],
      }),
    ).toBeUndefined();
  });

  it("applies path rules only to their selected tool contexts", () => {
    const root = "/workspace/project";
    const target = `${root}/generated/result.txt`;
    const rules = [
      { pattern: "**", decision: "allow" },
      {
        pattern: "generated/**",
        decision: "deny",
        contexts: ["grep"],
      },
    ] satisfies ProfilePolicy["readPaths"];

    const request = {
      pathState,
      requestedPath: target,
      startupCwd: root,
      rules,
      defaultDecision: "allow",
    } as const;
    expect(
      evaluatePathByPattern({ ...request, context: "read" }).decision,
    ).toBe("allow");
    expect(
      evaluatePathByPattern({ ...request, context: "grep" }).decision,
    ).toBe("deny");
  });

  it("uses AST command semantics for Git paths and repository objects", () => {
    const root = "/workspace/project";

    expect(
      decideBashPathReferences({
        ...references({ root }),
        commandSegments: ["git -C /tmp/repository show HEAD~3:src/example.ts"],
      }),
    ).toBeUndefined();
    expect(
      decideBashPathReferences({
        ...references({ root }),
        commandSegments: ["git -C ../repository show HEAD~3:src/example.ts"],
      }),
    ).toMatchObject({
      decision: "deny",
      // Reported as the kernel receives it: `..` applies to what precedes it.
      path: [root, "..", "repository"].join("/"),
    });
  });

  it("evaluates input and output redirection targets", () => {
    const root = "/workspace/project";

    const decide = (command: string) =>
      decideBashPathReferences({
        ...references({ root }),
        commandSegments: [command],
      });
    expect(decide("git log > /tmp/history")).toBeUndefined();
    expect(decide("git log > history")).toMatchObject({
      decision: "deny",
      path: `${root}/history`,
    });
    expect(decide("node < ./input.json")).toMatchObject({
      decision: "deny",
      path: `${root}/input.json`,
    });
    expect(decide('node > "$OUTPUT"')).toMatchObject({
      decision: "ask",
      path: "$OUTPUT",
    });
  });
});
