import type { RuntimeInputs } from "../runtimeInputs";
import type { ProfilePolicy, Rule } from "../policyHelpers";
import { ruleSetDefinition, type RuleSetName } from "../ruleSets.lib/index";

/** Bash rules composed from the named rule sets, in composition order. */
export function bashRules({
  names,
  runtime,
}: {
  readonly names: readonly RuleSetName[];
  readonly runtime: RuntimeInputs;
}): Rule[] {
  return names.flatMap(
    (name) => ruleSetDefinition({ runtime, name }).policy.tools?.bash ?? [],
  );
}

// This is both the construction recipe and the provenance source for the
// standard posture: the explainer cannot drift from its composed inputs.
const baseRuleSetNames = [
  "ruleset:shell",
  "ruleset:git",
  "ruleset:packageManagers",
  "ruleset:deps-mutations-guard",
  "ruleset:shell-guards",
  "ruleset:path-guards",
  "ruleset:go-runtime-commands",
  "ruleset:rust-test",
] as const;

// The standard posture that derived built-ins extend. They name it
// `builtin:default`, but only the default profiles themselves compose
// `ruleset:harness-config-ask` (defaultCompositionChain).
export const baseCompositionChain = [
  ...baseRuleSetNames,
  "builtin:default",
] as const;

/** `builtin:default`: the standard posture plus the harness-config asks. */
export const defaultCompositionChain = [
  ...baseRuleSetNames,
  "ruleset:harness-config-ask",
  "builtin:default",
] as const;

export const defaultWithNetCompositionChain = [
  ...defaultCompositionChain,
  "builtin:default-with-net",
] as const;

// Git is only usable when its metadata can be read and, for mutation tiers,
// written. Command rules still determine which Git operations are permitted.
export const gitMetadataKernelWaiver = ["**/.git", "**/.git/**"];

// Linked worktrees keep their mutable rebase and index state in the main
// worktree's .git directory, which may be anywhere outside Pi's startup
// directory. Git mutation profiles must therefore open Git metadata globally,
// rather than assuming a particular checkout layout. Direct .git access
// remains blocked by the permission gate.
export const gitMetadataSandboxWritePaths = ["/**/.git", "/**/.git/**"];

/**
 * The standard posture every permissive profile derives from. Composed
 * entirely from rule sets: read-mostly shell/git/package-manager rules,
 * dependency-mutation guards, destructive shell guards, and path guards.
 */
export function baseProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): ProfilePolicy {
  return {
    description:
      "Default general-purpose main session with guarded shell and no network.",
    color: "blue",
    emoji: "🛠️",
    // Local IPC is required by common build and test tools (for example tsx),
    // while external network access remains denied.
    sandbox: {
      network: "deny",
      allowLocalBinding: true,
      kernelUnenforcedProtectedPaths: gitMetadataKernelWaiver,
    },
    // No promptFile means: keep Pi's normal system prompt unchanged.
    // Tool policies resolve by specificity first; composition order only breaks ties.
    // For bash, patterns match normalized command segments.
    // For path-based tools, patterns match paths relative to pi's startup directory.
    // Outside paths appear as ../..., so use ../** to gate external access.
    tools: {
      bash: bashRules({ names: baseRuleSetNames, runtime }),
    },
    readPaths: [
      ...(ruleSetDefinition({ runtime, name: "ruleset:path-guards" }).policy
        .readPaths ?? []),
    ],
    writePaths: [
      ...(ruleSetDefinition({ runtime, name: "ruleset:path-guards" }).policy
        .writePaths ?? []),
    ],
    protectedPathRules: [
      ...(ruleSetDefinition({ runtime, name: "ruleset:path-guards" }).policy
        .protectedPathRules ?? []),
    ],
  };
}

/**
 * `builtin:default`: the standard posture, asking before agent writes to
 * workspace harness config (P2). Derived built-ins extend `baseProfile`
 * instead and keep their own write decisions for these files.
 */
export function defaultProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): ProfilePolicy {
  return {
    ...baseProfile({ runtime }),
    writePaths: [
      ...baseProfile({ runtime }).writePaths,
      ...(ruleSetDefinition({ runtime, name: "ruleset:harness-config-ask" })
        .policy.writePaths ?? []),
    ],
  };
}

/** Standard posture with an explicit opt-in to unrestricted networking. */
export function defaultWithNetProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): ProfilePolicy {
  return {
    ...defaultProfile({ runtime }),
    description: "Default profile with unrestricted sandbox network access.",
    sandbox: {
      ...baseProfile({ runtime }).sandbox,
      network: "allow",
      kernelUnenforcedProtectedPaths: gitMetadataKernelWaiver,
    },
  };
}
