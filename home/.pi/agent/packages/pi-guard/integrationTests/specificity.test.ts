import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decideCustomTool } from "../modules/core.lib";
import { decideBashPathReferences } from "../modules/shell/pathPolicy";
import {
  definePolicyConfig,
  emptyResolvedRuntime,
  extendProfile,
  finalizeResolvedProfile,
  formatPolicyRuleConflictSummary,
} from "../modules/policyHelpers";
import type {
  CustomToolRule,
  ProfilePolicy,
  ReadPathRule,
  Rule,
  WritePathRule,
} from "../modules/policyHelpers";
import { evaluatePathByPattern } from "../modules/shell/pathPolicy";
import { decideBashCommand } from "./support/decideBashCommand";
import { loadGuardFloor } from "./support/loadGuardFloor";

const pathState = loadGuardFloor();

const startupCwd = "/workspace/project";

/** The path stage, deciding from `startupCwd` under the loaded floor. */
function evaluatePath(
  request: Omit<
    Parameters<typeof evaluatePathByPattern>[0],
    "pathState" | "startupCwd"
  >,
) {
  return evaluatePathByPattern({ pathState, startupCwd, ...request });
}

function bashProfile(rules: Rule[]): ProfilePolicy {
  return {
    tools: { bash: rules },
    readPaths: [{ pattern: "*", decision: "allow" }],
    writePaths: [{ pattern: "*", decision: "allow" }],
  };
}

function pathProfile(
  readPaths: ReadPathRule[],
  writePaths: WritePathRule[],
): ProfilePolicy {
  return {
    tools: {},
    readPaths,
    writePaths,
  };
}

function resolvedProfile(policy: ProfilePolicy) {
  return finalizeResolvedProfile({
    policy,
    runtime: emptyResolvedRuntime,
  });
}

describe("specificity-first rule resolution", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("git branch --list allow beats git branch * deny even when the deny is declared last", () => {
    const policy = bashProfile([
      { pattern: "git branch --list", decision: "allow" },
      { pattern: "git branch *", decision: "deny" },
    ]);
    expect(
      decideBashCommand({ command: "git branch --list", policy: policy }),
    ).toBe("allow");
  });

  it("npm exec * deny beats npm * ask even when ask is declared last", () => {
    const policy = bashProfile([
      { pattern: "npm exec *", decision: "deny" },
      { pattern: "npm *", decision: "ask" },
    ]);
    expect(
      decideBashCommand({ command: "npm exec cowsay", policy: policy }),
    ).toBe("deny");
  });

  it("find -delete guard beats find * allow even when allow is declared last", () => {
    const policy = bashProfile([
      { pattern: "find * -delete*", decision: "deny" },
      { pattern: "find *", decision: "allow" },
    ]);
    expect(
      decideBashCommand({ command: "find . -delete", policy: policy }),
    ).toBe("deny");
  });

  it('echo "---" allow beats echo * deny even when deny is declared last', () => {
    const policy = bashProfile([
      { pattern: 'echo "---"', decision: "allow" },
      { pattern: "echo *", decision: "deny" },
    ]);
    expect(decideBashCommand({ command: 'echo "---"', policy: policy })).toBe(
      "allow",
    );
  });

  it("* is a true fallback that only decides when nothing else matches", () => {
    const policy = bashProfile([
      { pattern: "specific", decision: "allow" },
      { pattern: "*", decision: "deny" },
    ]);
    expect(decideBashCommand({ command: "specific", policy: policy })).toBe(
      "allow",
    );
    expect(decideBashCommand({ command: "other", policy: policy })).toBe(
      "deny",
    );
  });

  it("same-pattern ties resolve by composition order", () => {
    const base = bashProfile([{ pattern: "git commit *", decision: "deny" }]);
    const child = extendProfile(base, {
      tools: { bash: [{ pattern: "git commit *", decision: "allow" }] },
    });
    expect(
      decideBashCommand({ command: "git commit -m test", policy: child }),
    ).toBe("allow");
  });

  it("metric ties resolve deterministically by composition order", () => {
    const policy = bashProfile([
      { pattern: "git * --output *", decision: "deny" },
      { pattern: "git checkout *", decision: "allow" },
    ]);
    expect(
      decideBashCommand({
        command: "git checkout main --output file",
        policy: policy,
      }),
    ).toBe("allow");
  });

  it("readPaths allow a specific subpath under a broad deny even when the allow is declared first", () => {
    const policy = pathProfile(
      [
        { pattern: "docs/**", decision: "allow" },
        { pattern: "**", decision: "deny" },
      ],
      [{ pattern: "*", decision: "allow" }],
    );
    const absolute = path.resolve(startupCwd, "docs/readme.md");
    expect(
      evaluatePath({
        requestedPath: absolute,
        rules: policy.readPaths,
        defaultDecision: "allow",
        context: "read",
      }),
    ).toMatchObject({ decision: "allow" });
  });

  it("writePaths allow a specific subpath under a broad deny even when the allow is declared first", () => {
    const policy = pathProfile(
      [{ pattern: "*", decision: "allow" }],
      [
        { pattern: "generated/**", decision: "allow" },
        { pattern: "**", decision: "deny" },
      ],
    );
    const absolute = path.resolve(startupCwd, "generated/out.ts");
    expect(
      evaluatePath({
        requestedPath: absolute,
        rules: policy.writePaths,
        defaultDecision: "allow",
        context: "write",
      }),
    ).toMatchObject({ decision: "allow" });
  });

  it("longer literal character count wins when literal token count ties, regardless of order", () => {
    const policy = bashProfile([
      { pattern: "git * --short", decision: "deny" },
      { pattern: "git status *", decision: "allow" },
    ]);
    expect(
      decideBashCommand({ command: "git status --short", policy: policy }),
    ).toBe("deny");
  });

  it("command ? matches exactly one non-space character", () => {
    const policy = bashProfile([{ pattern: "echo ?", decision: "allow" }]);
    expect(decideBashCommand({ command: "echo x", policy: policy })).toBe(
      "allow",
    );
    expect(decideBashCommand({ command: "echo xy", policy: policy })).toBe(
      "ask",
    );
  });

  it("literal brackets count toward command specificity", () => {
    const policy = bashProfile([
      { pattern: "echo [x]*", decision: "allow" },
      { pattern: "echo *ab", decision: "deny" },
    ]);
    expect(decideBashCommand({ command: "echo [x]ab", policy: policy })).toBe(
      "allow",
    );
  });

  it("path ? matches exactly one non-separator character", () => {
    const policy = pathProfile(
      [{ pattern: "docs/?.md", decision: "allow" }],
      [{ pattern: "*", decision: "deny" }],
    );
    const exact = path.resolve(startupCwd, "docs/a.md");
    const tooLong = path.resolve(startupCwd, "docs/ab.md");
    expect(
      evaluatePath({
        requestedPath: exact,
        rules: policy.readPaths,
        defaultDecision: "deny",
        context: "read",
      }),
    ).toMatchObject({ decision: "allow" });
    expect(
      evaluatePath({
        requestedPath: tooLong,
        rules: policy.readPaths,
        defaultDecision: "deny",
        context: "read",
      }),
    ).toMatchObject({ decision: "deny" });
  });

  it("literal brackets count toward path specificity", () => {
    const policy = pathProfile(
      [{ pattern: "docs/[x]/**", decision: "allow" }],
      [{ pattern: "docs/*/**", decision: "deny" }],
    );
    const absolute = path.resolve(startupCwd, "docs/[x]/guide.md");
    expect(
      evaluatePath({
        requestedPath: absolute,
        rules: policy.readPaths,
        defaultDecision: "deny",
        context: "read",
      }),
    ).toMatchObject({ decision: "allow" });
  });

  it("custom tool resolution treats bare rules as a fallback", () => {
    const rules: CustomToolRule[] = [
      { decision: "ask" },
      { decision: "deny", match: { action: "deploy" } },
    ];

    expect(
      decideCustomTool({ input: { action: "deploy" }, rules: rules }),
    ).toMatchObject({
      decision: "deny",
    });
    expect(
      decideCustomTool({ input: { action: "inspect" }, rules: rules }),
    ).toMatchObject({
      decision: "ask",
    });
  });

  it("custom tool resolution prefers more constrained match objects", () => {
    const rules: CustomToolRule[] = [
      { decision: "deny", match: { action: "deploy" } },
      {
        decision: "allow",
        match: { action: "deploy", environment: "prod" },
      },
    ];

    expect(
      decideCustomTool({
        input: { action: "deploy", environment: "prod" },
        rules: rules,
      }),
    ).toMatchObject({ decision: "allow" });
  });

  it("custom tool resolution prefers more literal patterns when match shapes tie", () => {
    const rules: CustomToolRule[] = [
      { decision: "allow", match: { action: "deploy" } },
      { decision: "deny", match: { action: "depl?y" } },
    ];

    expect(
      decideCustomTool({ input: { action: "deploy" }, rules: rules }),
    ).toMatchObject({
      decision: "allow",
    });
  });

  it("custom tool resolution breaks ties by composition order", () => {
    const base = {
      tools: { deploy: [{ decision: "deny", match: { action: "deploy" } }] },
      readPaths: [{ pattern: "*", decision: "allow" }],
      writePaths: [{ pattern: "*", decision: "allow" }],
    } satisfies ProfilePolicy;
    const child = extendProfile(base, {
      tools: { deploy: [{ decision: "allow", match: { action: "deploy" } }] },
    });

    expect(
      decideCustomTool({
        input: { action: "deploy" },
        rules: child.tools.deploy ?? [],
      }),
    ).toMatchObject({
      decision: "allow",
    });
  });

  it("readPaths break ties by composition order when specificity is equal", () => {
    const base = pathProfile(
      [{ pattern: "docs/*", decision: "allow" }],
      [{ pattern: "*", decision: "allow" }],
    );
    const child = extendProfile(base, {
      readPaths: [{ pattern: "docs/*", decision: "deny" }],
    });
    const absolute = path.resolve(startupCwd, "docs/guide.md");

    expect(
      evaluatePath({
        requestedPath: absolute,
        rules: child.readPaths,
        defaultDecision: "ask",
        context: "read",
      }),
    ).toMatchObject({ decision: "deny" });
  });

  it("hides built-in profile conflicts unless DEBUG=true", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const conflicted = bashProfile([
      { pattern: "git status", decision: "allow" },
      { pattern: "git status", decision: "deny" },
    ]);
    const config = {
      defaultProfile: "builtin:default" as const,
      profiles: { "builtin:default": resolvedProfile(conflicted) },
    };

    definePolicyConfig(config);
    expect(warnSpy).not.toHaveBeenCalled();

    process.env.DEBUG = "true";
    definePolicyConfig(config);
    expect(warnSpy).toHaveBeenCalledWith(
      formatPolicyRuleConflictSummary({ profileNames: ["builtin:default"] }),
    );
    delete process.env.DEBUG;
  });

  it("summarizes all conflicting profiles in one warning", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const conflicted = bashProfile([
      { pattern: "echo conflict", decision: "allow" },
      { pattern: "echo conflict", decision: "deny" },
    ]);

    definePolicyConfig({
      defaultProfile: "example-one",
      profiles: {
        "example-one": resolvedProfile(conflicted),
        "example-two": resolvedProfile(conflicted),
      },
    });

    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      formatPolicyRuleConflictSummary({
        profileNames: ["example-one", "example-two"],
      }),
    );
  });

  it("warns for path conflicts with overlapping contexts", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const conflicted = pathProfile(
      [
        { pattern: "docs/*", decision: "allow", contexts: ["read"] },
        { pattern: "docs/*", decision: "deny", contexts: ["read", "grep"] },
      ],
      [{ pattern: "*", decision: "allow" }],
    );

    definePolicyConfig({
      defaultProfile: "path-conflicted",
      profiles: { "path-conflicted": resolvedProfile(conflicted) },
    });

    expect(warnSpy).toHaveBeenCalledWith(
      formatPolicyRuleConflictSummary({ profileNames: ["path-conflicted"] }),
    );
  });

  it("does not warn for path rules whose contexts cannot overlap", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const profile = pathProfile(
      [
        { pattern: "docs/*", decision: "allow", contexts: ["read"] },
        { pattern: "docs/*", decision: "deny", contexts: ["grep"] },
      ],
      [{ pattern: "*", decision: "allow" }],
    );

    definePolicyConfig({
      defaultProfile: "disjoint-contexts",
      profiles: { "disjoint-contexts": resolvedProfile(profile) },
    });

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("warns for semantically identical custom-tool conflicts regardless of property order", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const conflicted = {
      tools: {
        deploy: [
          {
            decision: "allow",
            match: { action: "deploy", environment: "prod" },
          },
          {
            decision: "deny",
            match: { environment: "prod", action: "deploy" },
          },
        ],
      },
      readPaths: [{ pattern: "*", decision: "allow" }],
      writePaths: [{ pattern: "*", decision: "allow" }],
    } satisfies ProfilePolicy;

    definePolicyConfig({
      defaultProfile: "deploy-conflicted",
      profiles: { "deploy-conflicted": resolvedProfile(conflicted) },
    });

    expect(warnSpy).toHaveBeenCalledWith(
      formatPolicyRuleConflictSummary({ profileNames: ["deploy-conflicted"] }),
    );
  });

  it("protected layer short-circuits read, write, and bash path-operand evaluation regardless of ordinary rules", () => {
    const policy = {
      ...bashProfile([{ pattern: "*", decision: "allow" }]),
      writePaths: [{ pattern: "*", decision: "allow" }],
      protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
    } satisfies ProfilePolicy;
    const absolute = path.resolve(startupCwd, ".env");
    expect(
      evaluatePath({
        requestedPath: absolute,
        rules: policy.readPaths,
        defaultDecision: "allow",
        context: "read",
        protectedPathRules: policy.protectedPathRules,
      }),
    ).toMatchObject({ decision: "deny" });
    expect(
      evaluatePath({
        requestedPath: absolute,
        rules: policy.writePaths,
        defaultDecision: "allow",
        context: "write",
        protectedPathRules: policy.protectedPathRules,
      }),
    ).toMatchObject({ decision: "deny" });
    expect(
      decideBashPathReferences({
        pathState,
        commandSegments: ["cat .env"],
        startupCwd,
        cwd: startupCwd,
        activePolicy: policy,
        protectedPathRules: policy.protectedPathRules,
      }),
    ).toMatchObject({ decision: "deny" });
  });
});
