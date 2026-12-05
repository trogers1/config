import type { RuntimeInputs } from "../runtimeInputs";
import type { ProfilePolicy } from "../policyHelpers";
import { extendProfile } from "../policyHelpers";
import { ruleSetRegistry } from "../ruleSets.lib/index";
import {
  dependencyCacheKernelWaiver,
  dependencyCacheSandboxWritePaths,
} from "../dependencyCaches";
import {
  baseCompositionChain,
  baseProfile,
  bashRules,
  gitMetadataKernelWaiver,
} from "./base";
import { readOnlyCompositionChain, readOnlyProfile } from "./core";

export const reviewerCompositionChain = [
  ...readOnlyCompositionChain,
  "ruleset:typescript-node-test",
  "ruleset:rust-test",
  "ruleset:go-runtime-commands",
  "ruleset:vitest",
  "builtin:reviewer",
] as const;

export const scribeOnlyCompositionChain = [
  ...baseCompositionChain,
  "ruleset:docs-write",
  "builtin:scribe-only",
] as const;

export const depsMutatorCompositionChain = [
  "ruleset:shell",
  "ruleset:git",
  "ruleset:packageManagers",
  "ruleset:deps-mutations-allow",
  "ruleset:shell-guards",
  "ruleset:path-guards",
  "ruleset:go-runtime-commands",
  "ruleset:rust-dep-management",
  "builtin:deps-mutator",
] as const;

// no-shell retains default path policy but deliberately replaces, rather than
// extends, default Bash rules; do not report discarded shell rule sets.
export const noShellCompositionChain = [
  "ruleset:path-guards",
  "builtin:no-shell",
] as const;

/** Read code and run tests/builds; writes stay tmp + handoff + progress. */
export function reviewerProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  return extendProfile(
    extendProfile(
      extendProfile(
        extendProfile(
          readOnlyProfile({ runtime }),
          ruleSetRegistry({ runtime })["ruleset:typescript-node-test"].policy,
        ),
        ruleSetRegistry({ runtime })["ruleset:rust-test"].policy,
      ),
      ruleSetRegistry({ runtime })["ruleset:go-runtime-commands"].policy,
    ),
    {
      ...ruleSetRegistry({ runtime })["ruleset:vitest"].policy,
      description:
        "Reviewer profile: read-only review with test and build commands.",
      color: "cyan",
      emoji: "🧐",
    },
  );
}

/** Writes gated to Markdown documentation, docs/, and /tmp scratch. */
export function scribeOnlyProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  return extendProfile(baseProfile({ runtime }), {
    ...ruleSetRegistry({ runtime })["ruleset:docs-write"].policy,
    description:
      "Docs scribe profile: writes restricted to Markdown, docs, and /tmp.",
    color: "white",
    emoji: "📜",
  });
}

export function depsMutatorProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): ProfilePolicy {
  return {
    ...baseProfile({ runtime }),
    description:
      "Dependency mutator profile: allows package-manager mutations.",
    color: "yellow",
    sandbox: {
      network: "allow",
      extraWritePaths: [...dependencyCacheSandboxWritePaths],
      kernelUnenforcedProtectedPaths: [
        ...gitMetadataKernelWaiver,
        ...dependencyCacheKernelWaiver,
      ],
    },
    emoji: "📦",
    // Same composition as builtin:default with the dependency-mutation guard
    // rule set swapped for its allow twin.
    tools: {
      bash: bashRules({
        runtime,
        names: [
          "ruleset:shell",
          "ruleset:git",
          "ruleset:packageManagers",
          "ruleset:deps-mutations-allow",
          "ruleset:shell-guards",
          "ruleset:go-runtime-commands",
          "ruleset:rust-dep-management",
        ],
      }),
    },
  };
}

export function noShellProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): ProfilePolicy {
  return {
    ...baseProfile({ runtime }),
    description:
      "No-shell profile: default path policy with all Bash commands denied.",
    color: "green",
    emoji: "🛡️",
    tools: {
      ...baseProfile({ runtime }).tools,
      // `*` has specificity zero, so a deny fallback must replace the inherited
      // bash rules outright; appending would lose to every more specific allow.
      bash: [
        {
          pattern: "*",
          decision: "deny",
          guidance:
            "The no-shell profile denies all Bash commands. Use Pi's structured tools instead.\n\nSuggested alternatives:\n- Use the read tool for concrete files\n- Use the grep tool for content searches\n- Use the find or ls tools for directory discovery\n- Use the edit and write tools for file changes",
        },
      ],
    },
  };
}
