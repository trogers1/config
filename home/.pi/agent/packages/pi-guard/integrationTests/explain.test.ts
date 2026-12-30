import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CompositionChainError,
  emptyPathPolicyState,
  formatExplanation,
  loadPathPolicies,
  noPathProtectionNotice,
  searchToolBlockedReason,
} from "../modules/core.lib";
import { explainPiPermission as explainPiPermissionIn } from "../modules/piToolOperations";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { thrownBy } from "./support/thrownBy";
import { createExtensionHarness } from "./support/extensionHarness";
import { builtinCompositionChains, policyConfig } from "../modules/policy";
import {
  resolveProfileConfigPath,
  type RawProfileConfig,
} from "../modules/profileConfig";
import type {
  CustomToolRule,
  ProfilePolicy,
  ReadPathRule,
  Rule,
  WritePathRule,
} from "../modules/policyHelpers";

/** Pi's `/permissions explain` of a policy, once it has taken effect. */
function explainPiPermission(
  request: Omit<Parameters<typeof explainPiPermissionIn>[0], "pathState">,
): ReturnType<typeof explainPiPermissionIn> {
  const runtime = piRuntimeInputs({});
  const pathState = loadPathPolicies({
    previous: emptyPathPolicyState(),
    policies: [request.policy],
    scopeRules: [],
    startupCwd: process.cwd(),
    home: runtime.home,
    guardPaths: runtime.guardPaths,
  });
  return explainPiPermissionIn({ pathState, ...request });
}

const startupCwd = "/workspace/project";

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

describe("permissions explain", () => {
  // Authored protected guidance is multiline; a deny explains it with the
  // same suggestions the runtime denial returns, indented in its block.
  const protectedEnvRule = {
    pattern: "**/.env*",
    decision: "deny",
    guidance: "Secrets stay local.\n\nAsk the user instead.",
  } as const;
  const protectedEnvGuidanceBlock = [
    "Protected-layer override: deny (**/.env*)",
    "  guidance:",
    "    Secrets stay local.",
    "",
    "    Ask the user instead.",
    "",
    "    Suggested alternatives:",
    "    - Use an explicitly approved file instead",
    "    - Ask the user for a redacted or safe-to-share value",
  ].join("\n");

  it.each([
    undefined,
    "literal",
    "subtree",
  ] satisfies ReadPathRule["pathMatch"][])(
    "displays the effective read match mode %s",
    (pathMatch) => {
      const rule = {
        pattern: "external-target",
        pathMatch,
        decision: "allow",
        contexts: ["read"],
      } satisfies ReadPathRule;
      const explanation = explainPiPermission({
        policy: {
          tools: {},
          readPaths: [rule],
          writePaths: [],
        } satisfies ProfilePolicy,
        profileName: "mode-explanation",
        rawConfig: {
          profiles: {
            "mode-explanation": {
              description: "Displays each read match mode.",
              readPaths: [rule],
            },
          },
        },
        tool: "read",
        input: rule.pattern,
        cwd: startupCwd,
      });
      expect(explanation.winner?.pathMatch).toBe(pathMatch ?? "glob");
      expect(formatExplanation(explanation)).toContain(
        `pathMatch=${pathMatch ?? "glob"}`,
      );
    },
  );
  it("registers the /permissions command (not a space-containing name)", () => {
    const harness = createExtensionHarness({ hasUI: false });
    expect(harness.commands.has("permissions")).toBe(true);
    expect(harness.commands.has("permissions explain")).toBe(false);
  });

  it("ranks bash rules by specificity and reports the winner", () => {
    const policy = bashProfile([
      { pattern: "git branch *", decision: "deny" },
      { pattern: "git branch --list", decision: "allow" },
      { pattern: "*", decision: "ask" },
    ]);

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "git branch --list",
      cwd: startupCwd,
    });

    expect(explanation.profile).toBe("builtin:default");
    expect(explanation.decision).toBe("allow");
    expect(explanation.winner?.pattern).toBe("git branch --list");
    expect(explanation.winner?.tiebreak).toBe("literal-segments");
    expect(explanation.matches.map((m) => m.pattern)).toEqual([
      "git branch --list",
      "git branch *",
      "*",
    ]);
  });

  it("shows the argument policy of a winning bash rule", () => {
    const rule = {
      pattern: "date",
      decision: "allow",
      argumentPolicy: "date-display",
    } satisfies Rule;
    const explanation = explainPiPermission({
      policy: bashProfile([rule]),
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: rule.pattern,
      cwd: startupCwd,
    });

    expect(explanation.winner?.argumentPolicy).toBe(rule.argumentPolicy);
    expect(formatExplanation(explanation)).toContain(
      `Winner: [${rule.decision}] ${rule.pattern} argumentPolicy=${rule.argumentPolicy} (`,
    );
  });

  it("escapes control characters in a rule pattern instead of printing them", () => {
    const command = "tool";
    const rule = {
      pattern: `${command}\u001b[2J`,
      decision: "allow",
    } satisfies Rule;
    const explanation = explainPiPermission({
      policy: bashProfile([rule]),
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: rule.pattern,
      cwd: startupCwd,
    });

    expect(explanation.winner?.pattern).toBe(rule.pattern);
    const shown = formatExplanation(explanation);
    // The request's own `Input:` line is not rule text, so it is out of scope.
    const ruleLines = shown
      .split("\n")
      .filter((line) => !line.startsWith("Input:"))
      .join("\n");
    expect(ruleLines).not.toContain("\u001b");
    expect(shown).toContain(
      `Winner: [${rule.decision}] ${command}\\u001b[2J (`,
    );
    expect(shown).toContain(`  [${rule.decision}] ${command}\\u001b[2J (`);
  });

  describe("escapes authored text containing control characters", () => {
    const escape = "\u001b";
    // The path globs only have `*` and `?`, so a rule pattern holding ESC
    // matches only a request that holds it too. The request's own `Input:`
    // line is out of scope; the guidance marker never appears in a request.
    const patternSequence = `${escape}[7m`;
    const guidanceSequence = `${escape}[2J`;
    // How the output shows each sequence, written out rather than computed.
    const shownPatternSequence = "\\u001b[7m";
    const shownGuidanceSequence = "\\u001b[2J";

    /** The explanation's lines other than the request's own `Input:`. */
    function ruleTextLines({
      explanation,
    }: {
      readonly explanation: Parameters<typeof formatExplanation>[0];
    }): string[] {
      return formatExplanation(explanation)
        .split("\n")
        .filter((line) => !line.startsWith("Input:"));
    }

    /**
     * The request's paths and command are echoed as given, so a line is
     * checked only when it shows the escaped rule pattern.
     */
    function expectRuleLinesEscaped({
      lines,
      shownPattern,
    }: {
      readonly lines: readonly string[];
      readonly shownPattern: string;
    }): void {
      const ruleLines = lines.filter((line) => line.includes(shownPattern));
      expect(ruleLines.length).toBeGreaterThan(0);
      expect(ruleLines.filter((line) => line.includes(escape))).toEqual([]);
    }

    it("in protected rules and their multiline guidance", () => {
      const rule = {
        pattern: `**/.env${patternSequence}*`,
        decision: "deny",
        guidance: `First line.\nSecond ${guidanceSequence} line.\n\nThird ${guidanceSequence} line.`,
      } as const;
      const explanation = explainPiPermission({
        policy: {
          ...bashProfile([{ pattern: "rm -rf *", decision: "deny" }]),
          protectedPathRules: [rule],
        },
        profileName: "builtin:default",
        rawConfig: undefined,
        tool: "bash",
        input: `rm -rf .env${patternSequence}`,
        cwd: startupCwd,
      });

      expect(explanation.protectedOverride?.pattern).toBe(rule.pattern);
      const lines = ruleTextLines({ explanation });
      const shownPattern = `**/.env${shownPatternSequence}*`;
      expectRuleLinesEscaped({ lines, shownPattern });
      expect(lines.filter((line) => line.includes(guidanceSequence))).toEqual(
        [],
      );
      const shown = lines.join("\n");
      expect(shown).toContain(
        `Protected-layer override: deny (${shownPattern})`,
      );
      expect(shown).toContain(`  [deny] ${shownPattern} (`);
      expect(shown).toContain(`    Second ${shownGuidanceSequence} line.`);
      expect(shown).toContain(`    Third ${shownGuidanceSequence} line.`);
    });

    it("in a path rule that denies a Bash path reference", () => {
      const rule = {
        pattern: `docs/a${patternSequence}`,
        decision: "deny",
        contexts: ["bash"],
      } as const satisfies WritePathRule;
      const explanation = explainPiPermission({
        policy: {
          ...bashProfile([{ pattern: "cp * *", decision: "allow" }]),
          writePaths: [rule],
        },
        profileName: "builtin:default",
        rawConfig: undefined,
        tool: "bash",
        input: `cp a.txt 'docs/a${patternSequence}'`,
        cwd: startupCwd,
      });

      expect(explanation.pathWinner?.pattern).toBe(rule.pattern);
      const lines = ruleTextLines({ explanation });
      const shownPattern = `docs/a${shownPatternSequence}`;
      expectRuleLinesEscaped({ lines, shownPattern });
      const shown = lines.join("\n");
      expect(shown).toContain(`Path-layer winner: [deny] ${shownPattern}`);
      expect(shown).toContain(`  [deny] ${shownPattern}`);
      expect(shown).toContain(
        `Bash path-reference rule: [deny] ${shownPattern}`,
      );
    });

    it("in the guidance of a denying Bash rule", () => {
      const rule = {
        pattern: "tool *",
        decision: "deny",
        guidance: `Use another tool.\nThen ${guidanceSequence} retry.`,
      } as const satisfies Rule;
      const explanation = explainPiPermission({
        policy: bashProfile([rule]),
        profileName: "builtin:default",
        rawConfig: undefined,
        tool: "bash",
        input: "tool run",
        cwd: startupCwd,
      });

      // The deny reason's own styling is intended, so only its guidance line
      // is checked.
      const guidanceLine = ruleTextLines({ explanation }).find((line) =>
        line.includes(`Then ${shownGuidanceSequence} retry.`),
      );
      expect(guidanceLine).toBeDefined();
      expect(guidanceLine).not.toContain(escape);
    });

    it("in the profile and composition names", () => {
      const name = `evil${patternSequence}name`;
      const explanation = explainPiPermission({
        policy: bashProfile([{ pattern: "tool", decision: "allow" }]),
        profileName: name,
        rawConfig: {
          profiles: {
            [name]: {
              description: "A profile whose name holds a control sequence.",
              extends: ["builtin:default"],
            },
          },
        },
        tool: "bash",
        input: "tool",
        cwd: startupCwd,
      });

      expect(explanation.compositionChain).toContain(`custom profile: ${name}`);
      const lines = ruleTextLines({ explanation });
      expect(lines.filter((line) => line.includes(escape))).toEqual([]);
      const shownName = `evil${shownPatternSequence}name`;
      expect(lines).toContain(`Profile: ${shownName}`);
      expect(
        lines.filter((line) => line.startsWith("Composition: ")).join("\n"),
      ).toContain(`custom profile: ${shownName}`);
    });
  });

  it("reports composition-order tiebreak for same-pattern rules", () => {
    const policy = bashProfile([
      { pattern: "git commit *", decision: "deny" },
      { pattern: "git commit *", decision: "allow" },
    ]);

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "git commit -m test",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("allow");
    expect(explanation.winner?.pattern).toBe("git commit *");
    expect(explanation.winner?.tiebreak).toBe("composition-order");
    expect(explanation.winner?.index).toBe(1);
  });

  it("reports literal-character tiebreak when segment counts tie", () => {
    const policy = bashProfile([
      { pattern: "git status *", decision: "allow" },
      { pattern: "git * --short", decision: "deny" },
    ]);

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "git status --short",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.winner?.pattern).toBe("git * --short");
    expect(explanation.winner?.tiebreak).toBe("literal-characters");
  });

  it("falls back to ask when no bash rules match", () => {
    const policy = bashProfile([]);

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "unknown-command",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("ask");
    expect(explanation.winner).toBeUndefined();
    expect(explanation.matches).toHaveLength(0);
    expect(explanation.fallback).toBe("ask");
  });

  it("reports the most restrictive decision for compound bash commands", () => {
    const policy = bashProfile([
      { pattern: "git status", decision: "allow" },
      { pattern: "rm -rf *", decision: "deny" },
    ]);

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "git status; rm -rf x",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.notes).toEqual(
      expect.arrayContaining([expect.stringContaining("Compound command")]),
    );
  });

  it("extracts &&-compound commands for ranking", () => {
    const policy = bashProfile([
      { pattern: "git status", decision: "allow" },
      { pattern: "rm -rf *", decision: "deny" },
    ]);

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "git status && rm -rf x",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
  });

  it("uses the enforcement deny-first scan across Bash path operands", () => {
    const policy: ProfilePolicy = {
      tools: { bash: [{ pattern: "cp *", decision: "allow" }] },
      readPaths: [{ pattern: "*", decision: "allow" }],
      writePaths: [
        { pattern: "ask/**", decision: "ask", contexts: ["bash"] },
        { pattern: "denied/**", decision: "deny", contexts: ["bash"] },
        { pattern: "**", decision: "allow", contexts: ["bash"] },
      ],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "cp source ask/file; cp source denied/file",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.notes).toEqual(
      expect.arrayContaining([expect.stringContaining("denied/**")]),
    );
  });

  it("reports the parse-error approval gate before evaluating Bash policy", () => {
    const explanation = explainPiPermission({
      policy: bashProfile([{ pattern: "git status *", decision: "allow" }]),
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "git status 'unterminated",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("ask");
    expect(explanation.notes).toEqual(
      expect.arrayContaining([
        expect.stringContaining("require approval before policy evaluation"),
      ]),
    );
  });

  it("reports a definite protected deny ahead of a parse-error approval gate", () => {
    const policy: ProfilePolicy = {
      ...bashProfile([{ pattern: "cat *", decision: "allow" }]),
      protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "cat .env 'unterminated",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.protectedOverride?.pattern).toBe("**/.env*");
    expect(explanation.notes).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "Bash path reference denied by protected-path policy.",
        ),
      ]),
    );
  });

  it("reports a bash protected-path override for non-reader commands", () => {
    const policy: ProfilePolicy = {
      ...bashProfile([{ pattern: "git add *", decision: "allow" }]),
      protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "git add .env",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.protectedOverride).toBeDefined();
    expect(explanation.protectedOverride?.pattern).toBe("**/.env*");
  });

  it("attributes Bash denial to the protected layer before command rules", () => {
    const policy: ProfilePolicy = {
      ...bashProfile([{ pattern: "rm -rf *", decision: "deny" }]),
      protectedPathRules: [protectedEnvRule],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "rm -rf .env",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.winner).toBeUndefined();
    expect(explanation.protectedOverride?.pattern).toBe("**/.env*");
    expect(formatExplanation(explanation)).toContain(protectedEnvGuidanceBlock);
  });

  it("surfaces ordinary writePaths bash-operand denies", () => {
    const policy: ProfilePolicy = {
      ...bashProfile([{ pattern: "cp * *", decision: "allow" }]),
      writePaths: [{ pattern: "src/**", decision: "deny", contexts: ["bash"] }],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "cp a.txt src/b.txt",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.notes).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Bash path-reference rule"),
      ]),
    );
  });

  it("explains bash path operands for non-reader commands via AST traversal", () => {
    const policy: ProfilePolicy = {
      ...bashProfile([{ pattern: "cp * *", decision: "allow" }]),
      writePaths: [
        { pattern: ".env.template", decision: "allow", contexts: ["bash"] },
        { pattern: "**", decision: "allow", contexts: ["bash"] },
      ],
      protectedPathRules: [
        { pattern: "**/.env*", decision: "deny" },
        { pattern: ".env.template", decision: "allow" },
      ],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "cp .env.template output",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("allow");
    expect(explanation.pathWinner?.pattern).toBe(".env.template");
    expect(formatExplanation(explanation)).toContain(
      "Path-layer winner: [allow] .env.template",
    );
    expect(formatExplanation(explanation)).toContain("Protected matches:");
  });

  it("tracks cd state across compound bash commands", () => {
    const policy: ProfilePolicy = {
      ...bashProfile([{ pattern: "cp * *", decision: "allow" }]),
      writePaths: [
        { pattern: "docs/**", decision: "deny", contexts: ["bash"] },
      ],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "cd docs && cp a b",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.notes).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Bash path-reference rule"),
      ]),
    );
  });

  it("explains read path rules with context filtering", () => {
    const policy = pathProfile(
      [
        { pattern: "docs/**", decision: "allow", contexts: ["read"] },
        { pattern: "**", decision: "deny" },
      ],
      [{ pattern: "*", decision: "allow" }],
    );

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "read",
      input: "docs/readme.md",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("allow");
    expect(explanation.winner?.pattern).toBe("docs/**");
    expect(explanation.matches.map((m) => m.pattern)).toEqual([
      "docs/**",
      "**",
    ]);
  });

  it("context filtering excludes rules that do not include the active context", () => {
    const policy = pathProfile(
      [
        { pattern: "docs/**", decision: "allow", contexts: ["read"] },
        { pattern: "**", decision: "deny", contexts: ["find"] },
      ],
      [{ pattern: "*", decision: "allow" }],
    );

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "read",
      input: "docs/readme.md",
      cwd: startupCwd,
    });

    expect(explanation.matches.map((m) => m.pattern)).toEqual(["docs/**"]);
  });

  it("explains Pi's grep as blocked whatever the rules allow", () => {
    const policy = pathProfile(
      [{ pattern: "**", decision: "allow", contexts: ["grep"] }],
      [{ pattern: "*", decision: "allow" }],
    );

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "grep",
      input: "docs/readme.md",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.notes).toEqual([searchToolBlockedReason]);
  });

  it("path tool fallback is allow when no rule matches", () => {
    const policy = pathProfile(
      [{ pattern: "src/**", decision: "deny", contexts: ["read"] }],
      [{ pattern: "*", decision: "allow" }],
    );

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "read",
      input: "docs/readme.md",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("allow");
    expect(explanation.fallback).toBe("allow");
  });

  it("reports protected-path override for reads", () => {
    const policy: ProfilePolicy = {
      ...pathProfile(
        [{ pattern: "**", decision: "allow" }],
        [{ pattern: "*", decision: "allow" }],
      ),
      protectedPathRules: [protectedEnvRule],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "read",
      input: ".env",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("deny");
    expect(explanation.protectedOverride).toBeDefined();
    expect(explanation.protectedOverride?.decision).toBe("deny");
    expect(explanation.protectedOverride?.pattern).toBe("**/.env*");
    // The path-tool and Bash explanations share one protected-guidance source.
    expect(formatExplanation(explanation)).toContain(protectedEnvGuidanceBlock);
  });

  describe("a Guard path that a protected allow would otherwise reach", () => {
    const [guardPath] = piRuntimeInputs({}).guardPaths;
    if (guardPath === undefined) throw new Error("Pi has a Guard path");
    const floorPattern = path.join(guardPath, "**");
    const guardFile = path.join(guardPath, "state", "x.json");
    // The tie case: as specific as the floor's own rule.
    const policy: ProfilePolicy = {
      ...pathProfile(
        [{ pattern: "**", decision: "allow" }],
        [{ pattern: "**", decision: "allow" }],
      ),
      tools: { bash: [{ pattern: "cat *", decision: "allow" }] },
      protectedPathRules: [{ pattern: `${guardPath}*/**`, decision: "allow" }],
    };

    it.each([
      { tool: "read", input: guardFile },
      { tool: "bash", input: `cat '${guardFile}'` },
    ] as const)(
      "names the floor's rule as the protected override for $tool",
      ({ tool, input }) => {
        const explanation = explainPiPermission({
          policy,
          profileName: "builtin:default",
          rawConfig: undefined,
          tool,
          input,
          cwd: startupCwd,
        });

        expect(explanation.decision).toBe("deny");
        expect(explanation.protectedOverride?.decision).toBe("deny");
        expect(explanation.protectedOverride?.pattern).toBe(floorPattern);
      },
    );
  });

  it("shows a more-specific protected allow and the protected rule ranking", () => {
    const policy: ProfilePolicy = {
      ...pathProfile(
        [{ pattern: "**", decision: "allow" }],
        [{ pattern: "*", decision: "allow" }],
      ),
      protectedPathRules: [
        protectedEnvRule,
        {
          pattern: ".env.template",
          decision: "allow",
          guidance: "Templates hold no secrets.",
        },
      ],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "read",
      input: ".env.template",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("allow");
    expect(explanation.protectedOverride).toMatchObject({
      decision: "allow",
      pattern: ".env.template",
    });
    expect(explanation.protectedMatches?.map((match) => match.pattern)).toEqual(
      [".env.template", "**/.env*"],
    );
    // An allowed exception keeps its own guidance and suggests nothing.
    expect(formatExplanation(explanation)).toContain(
      "Protected-layer winner: allow (.env.template)\n  guidance:\n    Templates hold no secrets.\n",
    );
    expect(formatExplanation(explanation)).not.toContain(
      "Suggested alternatives",
    );
  });

  it("matches path rules relative to startupCwd, not the current cwd", () => {
    const policy = pathProfile(
      [{ pattern: "src/**", decision: "allow", contexts: ["read"] }],
      [{ pattern: "*", decision: "deny" }],
    );

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "read",
      input: "/workspace/project/src/example.ts",
      cwd: "/workspace/project/subdir",
      startupCwd,
    });

    expect(explanation.decision).toBe("allow");
    expect(explanation.winner?.pattern).toBe("src/**");
  });

  it("explains custom tool rules by match specificity", () => {
    const policy: ProfilePolicy = {
      tools: {
        deploy: [
          { decision: "ask" },
          { decision: "deny", match: { action: "deploy" } },
          {
            decision: "allow",
            match: { action: "deploy", environment: "prod" },
          },
        ] as CustomToolRule[],
      },
      readPaths: [{ pattern: "*", decision: "allow" }],
      writePaths: [{ pattern: "*", decision: "allow" }],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "deploy",
      input: JSON.stringify({ action: "deploy", environment: "prod" }),
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("allow");
    expect(explanation.winner?.pattern).toBe(
      JSON.stringify({ action: "deploy", environment: "prod" }),
    );
    expect(explanation.matches).toHaveLength(3);
  });

  it("reports ask when custom tool rules exist but none match", () => {
    const policy: ProfilePolicy = {
      tools: {
        deploy: [
          { decision: "deny", match: { action: "deploy" } },
        ] as CustomToolRule[],
      },
      readPaths: [{ pattern: "*", decision: "allow" }],
      writePaths: [{ pattern: "*", decision: "allow" }],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "deploy",
      input: JSON.stringify({ action: "inspect" }),
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("ask");
    expect(explanation.matches).toHaveLength(0);
  });

  it("reports the profile's implicit ASK when no custom tool policy matches", () => {
    const policy: ProfilePolicy = {
      tools: {},
      readPaths: [{ pattern: "*", decision: "allow" }],
      writePaths: [{ pattern: "*", decision: "allow" }],
    };

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "unconfigured-tool",
      input: "any input",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("ask");
    // D15 (Phase 3 step 4): an unannotated tool also has no path protection.
    expect(explanation.notes).toEqual([
      "No custom tool policy matched 'unconfigured-tool'; the implicit ASK resolves as ask.",
      noPathProtectionNotice({ toolName: "unconfigured-tool" }),
    ]);
    expect(
      explainPiPermission({
        policy,
        profileName: "builtin:worker",
        rawConfig: undefined,
        tool: "unconfigured-tool",
        input: "any input",
        cwd: startupCwd,
        implicitAskDecision: "deny",
      }).decision,
    ).toBe("deny");
  });

  it("formats the explanation with required fields", () => {
    const policy = bashProfile([{ pattern: "git status", decision: "allow" }]);

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "git status",
      cwd: startupCwd,
    });
    const formatted = formatExplanation(explanation);

    expect(formatted).toContain("Profile: builtin:default");
    expect(formatted).toContain("Tool: bash");
    expect(formatted).toContain("Input: git status");
    expect(formatted).toContain("Decision: allow");
    expect(formatted).toContain("Winner:");
    expect(formatted).toContain("Matches:");
  });

  it("shows composition chain for built-in profiles", () => {
    const explanation = explainPiPermission({
      policy: policyConfig.profiles["builtin:default"].policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "git status",
      cwd: startupCwd,
    });

    expect(explanation.compositionChain).toEqual([
      "ruleset:codemode",
      "ruleset:subagents",
      ...builtinCompositionChains["builtin:default"],
    ]);
  });

  it("shows composition chain for custom profiles from raw config", () => {
    const rawConfig = {
      profiles: {
        "my-profile": {
          description: "A test profile.",
          extends: ["builtin:default"],
          transforms: ["transform:deny-asks"],
        },
      },
    } satisfies RawProfileConfig;

    const explanation = explainPiPermission({
      policy: policyConfig.profiles["builtin:default"].policy,
      profileName: "my-profile",
      tool: "bash",
      input: "git status",
      cwd: startupCwd,
      startupCwd,
      rawConfig,
    });

    expect(explanation.compositionChain).toEqual([
      "ruleset:codemode",
      "ruleset:subagents",
      ...builtinCompositionChains["builtin:default"],
      "transform:deny-asks",
      "custom profile: my-profile",
    ]);
  });

  it("resolves absolute path patterns correctly", () => {
    const policy = pathProfile(
      [{ pattern: "/tmp/**", decision: "allow", contexts: ["read"] }],
      [{ pattern: "*", decision: "allow" }],
    );

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "read",
      input: "/tmp/file.txt",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("allow");
    expect(explanation.winner?.pattern).toBe("/tmp/**");
  });

  it("normalizes bash commands before ranking", () => {
    const policy = bashProfile([
      { pattern: "git status", decision: "allow" },
      { pattern: "*", decision: "ask" },
    ]);

    const explanation = explainPiPermission({
      policy,
      profileName: "builtin:default",
      rawConfig: undefined,
      tool: "bash",
      input: "  git   status  ",
      cwd: startupCwd,
    });

    expect(explanation.decision).toBe("allow");
    expect(explanation.winner?.pattern).toBe("git status");
  });
});

describe("the composition chain comes only from the caller's profile file", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const directory of directories.splice(0))
      fs.rmSync(directory, { recursive: true, force: true });
  });
  const directories: string[] = [];

  function explainProfile({
    profileName,
    rawConfig,
  }: {
    readonly profileName: string;
    readonly rawConfig: RawProfileConfig | undefined;
  }) {
    return explainPiPermission({
      policy: policyConfig.profiles["builtin:default"].policy,
      profileName,
      rawConfig,
      tool: "bash",
      input: "git status",
      cwd: startupCwd,
    });
  }

  it("refuses a profile its file does not define, never reading the file on disk", () => {
    // The file Guard reads by default defines the profile; explain must not
    // look at it.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-"));
    directories.push(directory);
    vi.stubEnv("HOME", directory);
    const configPath = resolveProfileConfigPath({});
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const profileName = "on-disk-only";
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        profiles: {
          [profileName]: {
            description: "Defined only on disk.",
            extends: ["builtin:default"],
          },
        },
      } satisfies RawProfileConfig),
    );
    const error = thrownBy({
      run: () => explainProfile({ profileName, rawConfig: undefined }),
    });
    expect(error).toBeInstanceOf(CompositionChainError);
    expect(error).toMatchObject({
      reason: "missing-definition",
      explainedProfile: profileName,
      offendingProfile: profileName,
    });
    expect(error).toEqual(
      new CompositionChainError({
        reason: "missing-definition",
        explainedProfile: profileName,
        offendingProfile: profileName,
        extendedBy: undefined,
      }),
    );
  });

  it("refuses a profile that extends one its file does not define", () => {
    const missing = "missing-parent";
    expect(
      thrownBy({
        run: () =>
          explainProfile({
            profileName: "child",
            rawConfig: {
              profiles: {
                child: { description: "A child.", extends: [missing] },
              },
            },
          }),
      }),
    ).toMatchObject({
      reason: "missing-definition",
      explainedProfile: "child",
      offendingProfile: missing,
    });
  });

  it("names the profile explained and the one extending a missing parent", () => {
    const missing = "missing-parent";
    const explained = "grandchild";
    const child = "child";
    const error = thrownBy({
      run: () =>
        explainProfile({
          profileName: explained,
          rawConfig: {
            profiles: {
              [explained]: { description: "A grandchild.", extends: [child] },
              [child]: { description: "A child.", extends: [missing] },
            },
          },
        }),
    });
    expect(error).toBeInstanceOf(CompositionChainError);
    expect(error).toMatchObject({
      reason: "missing-definition",
      explainedProfile: explained,
      offendingProfile: missing,
    });
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining(
        `'${child}' extends '${missing}', which is not defined`,
      ),
    );
  });

  it("refuses an extends cycle", () => {
    const error = thrownBy({
      run: () =>
        explainProfile({
          profileName: "first",
          rawConfig: {
            profiles: {
              first: { description: "First.", extends: ["second"] },
              second: { description: "Second.", extends: ["first"] },
            },
          },
        }),
    });
    expect(error).toBeInstanceOf(CompositionChainError);
    expect(error).toMatchObject({ reason: "cycle" });
  });

  it("names the profile where an extends cycle closes", () => {
    const explained = "entry";
    const closing = "first";
    const error = thrownBy({
      run: () =>
        explainProfile({
          profileName: explained,
          rawConfig: {
            profiles: {
              [explained]: { description: "Entry.", extends: [closing] },
              [closing]: { description: "First.", extends: ["second"] },
              second: { description: "Second.", extends: [closing] },
            },
          },
        }),
    });
    expect(error).toBeInstanceOf(CompositionChainError);
    expect(error).toMatchObject({
      reason: "cycle",
      explainedProfile: explained,
      offendingProfile: closing,
    });
    expect(error).toHaveProperty(
      "message",
      expect.stringContaining(`'${closing}'`),
    );
  });
});
