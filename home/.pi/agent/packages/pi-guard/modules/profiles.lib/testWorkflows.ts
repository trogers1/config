import type { RuntimeInputs } from "../runtimeInputs";
import { extendProfile } from "../policyHelpers";
import { ruleSetRegistry, testFilePatterns } from "../ruleSets.lib/index";
import { baseCompositionChain, baseProfile } from "./base";

export const testsHiddenCompositionChain = [
  ...baseCompositionChain,
  "ruleset:test-write-protection",
  "builtin:tests-hidden",
] as const;

export const testsOnlyCompositionChain = [
  ...baseCompositionChain,
  "builtin:tests-only",
] as const;

export const implementationOnlyCompositionChain = [
  ...baseCompositionChain,
  "ruleset:test-write-protection",
  "builtin:implementation-only",
] as const;

/**
 * Test files are hidden entirely: reads, writes, and broad searches from the
 * repository root all deny. The agent implements against test results.
 */
export function testsHiddenProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  return extendProfile(baseProfile({ runtime }), {
    description:
      "Tests-hidden profile: hides test files from reads and writes.",
    color: "orange",
    emoji: "🕶️",
    promptFile: "prompts/tests-hidden.md",
    sandbox: {
      network: "deny",
      allowLocalBinding: true,
      kernelUnenforcedProtectedPaths: [
        "**/.git",
        "**/.git/**",
        // The permission gate still denies direct agent reads and mutations,
        // while test-runner child processes can load the files they execute.
        ...testFilePatterns,
      ],
    },
    // Protected rules also make grep/ripgrep exclude tests during broad
    // searches whose requested path is the repository root.
    protectedPathRules: testFilePatterns.map((pattern) => ({
      pattern,
      decision: "deny" as const,
      guidance:
        "You are implementing only. Do not inspect test files; adjust the system from production code and test results instead.",
    })),
    readPaths: testFilePatterns.map((pattern) => ({
      pattern,
      decision: "deny" as const,
      guidance:
        "You are implementing only. Do not inspect test files; adjust the system from production code and test results instead.",
    })),
    writePaths: [
      ...(ruleSetRegistry({ runtime })["ruleset:test-write-protection"].policy
        .writePaths ?? []),
    ],
  });
}

/** Inverse of tests-hidden: may only write test files and /tmp. */
export function testsOnlyProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  return extendProfile(baseProfile({ runtime }), {
    description: "Tests-only profile: writes are restricted to test files.",
    color: "green",
    emoji: "🔬",
    promptFile: "prompts/tests-only.md",
    writePaths: [
      {
        pattern: "**",
        decision: "deny",
        contexts: ["edit", "write"],
        guidance:
          "This profile may only edit test files. Read the implementation, then make the requested change in tests.",
      },
      {
        pattern: "**",
        decision: "deny",
        contexts: ["bash"],
        guidance:
          "Proven Bash reader operands use readPaths. Write-capable or unproven operands and redirections are gated as writes and may only target test files and /tmp. Prefer the read, grep, find, and ls tools for implementation inspection.\n\nSuggested alternatives:\n- Use the read tool for concrete files\n- Use the grep tool for content searches\n- Use the find or ls tools for directory discovery",
      },
      ...testFilePatterns.map((pattern) => ({
        pattern,
        decision: "allow" as const,
      })),
      { pattern: "/tmp", decision: "allow" },
      { pattern: "/tmp/**", decision: "allow" },
      { pattern: "/private/tmp", decision: "allow" },
      { pattern: "/private/tmp/**", decision: "allow" },
    ],
  });
}

/** Tests stay readable as the specification; only writes to them deny. */
export function implementationOnlyProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  return extendProfile(baseProfile({ runtime }), {
    ...ruleSetRegistry({ runtime })["ruleset:test-write-protection"].policy,
    description: "Implementation-only profile: test-file writes are denied.",
    color: "orange",
    emoji: "🏗️",
  });
}
