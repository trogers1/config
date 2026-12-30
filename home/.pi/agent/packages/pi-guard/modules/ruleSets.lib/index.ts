import type { ProfilePolicy } from "../policyHelpers";
import {
  xcodeCacheNamespace,
  type RuntimeRequirementName,
} from "../runtimeRequirements";
import {
  cacheNamespaceDenialHint,
  type SandboxDenialHint,
} from "../sandboxDenialHints";
import { runtimeInputsKey, type RuntimeInputs } from "../runtimeInputs";
import {
  codemodeToolRules,
  subagentOffToolRules,
  subagentToolRules,
} from "./agentTools";
import { defaultGitRules, gitCommitRules, gitRefsRules } from "./git";
import { defaultGuardRules } from "./guards";
import { defaultProtectedPathRules } from "../protectedPaths";
import {
  dependencyMutationAllowRules,
  dependencyMutationGuardRules,
  packageManagerRules,
} from "./packageManagers";
import { goTestRules } from "./go";
import { typeScriptNodeTestRules } from "./node";
import { rustDependencyManagementRules, rustTestRules } from "./rust";
import { vitestRules } from "./vitest";
import { xcodeDevelopmentRules } from "./xcode";
import {
  defaultReadPaths,
  defaultWritePaths,
  docsWritePathRules,
  installedResourceReadRules,
  readOnlyPathRules,
  readOnlyWritePathRules,
  testFilePatterns,
  testWriteProtectionRules,
  workspaceHarnessConfigAskRules,
  workspaceHarnessConfigFiles,
} from "./paths";
import { defaultShellRules, readOnlyShellRules } from "./shell";

type RuleSetPolicy = Partial<
  Pick<
    ProfilePolicy,
    "tools" | "readPaths" | "writePaths" | "protectedPathRules"
  >
>;
export type RuleSetDefinition = {
  readonly policy: RuleSetPolicy;
  readonly runtimeRequirements: readonly RuntimeRequirementName[];
  /** Advice after a sandboxed command in a profile selecting this set is denied. */
  readonly sandboxDenialHints?: readonly SandboxDenialHint[];
};

/**
 * Every shipped rule set, by name. The registry below must define exactly
 * these (checked by its `satisfies`), so names never drift from the catalog.
 */
const ruleSetNameList = [
  "ruleset:shell",
  "ruleset:git",
  "ruleset:packageManagers",
  "ruleset:deps-mutations-guard",
  "ruleset:deps-mutations-allow",
  "ruleset:shell-guards",
  "ruleset:path-guards",
  "ruleset:harness-config-ask",
  "ruleset:read-only-shell",
  "ruleset:read-only-path",
  "ruleset:git-commit",
  "ruleset:git-refs",
  "ruleset:go-runtime-commands",
  "ruleset:typescript-node-test",
  "ruleset:rust-test",
  "ruleset:rust-dep-management",
  "ruleset:xcode-development",
  "ruleset:maestro-deps",
  "ruleset:vitest",
  "ruleset:docs-write",
  "ruleset:test-write-protection",
  "ruleset:codemode",
  "ruleset:subagents",
  "ruleset:subagents-off",
] as const;
export type RuleSetName = (typeof ruleSetNameList)[number];

function createRuleSetRegistry({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  // Shared by every rule set that uses them, as one value each.
  const installedResources = installedResourceReadRules({ runtime });
  const protectedPathRules = defaultProtectedPathRules({ runtime });
  return {
    "ruleset:shell": {
      policy: { tools: { bash: defaultShellRules } },
      runtimeRequirements: [],
    },
    "ruleset:git": {
      policy: { tools: { bash: defaultGitRules } },
      runtimeRequirements: [],
    },
    "ruleset:packageManagers": {
      policy: { tools: { bash: packageManagerRules } },
      runtimeRequirements: [],
    },
    "ruleset:deps-mutations-guard": {
      policy: { tools: { bash: dependencyMutationGuardRules } },
      runtimeRequirements: [],
    },
    "ruleset:deps-mutations-allow": {
      policy: { tools: { bash: dependencyMutationAllowRules } },
      runtimeRequirements: [],
    },
    "ruleset:shell-guards": {
      policy: { tools: { bash: defaultGuardRules } },
      runtimeRequirements: [],
    },
    "ruleset:path-guards": {
      policy: {
        readPaths: defaultReadPaths({ installedResources }),
        writePaths: defaultWritePaths(),
        protectedPathRules,
      },
      runtimeRequirements: [],
    },
    "ruleset:harness-config-ask": {
      policy: { writePaths: workspaceHarnessConfigAskRules() },
      runtimeRequirements: [],
    },
    "ruleset:read-only-shell": {
      policy: { tools: { bash: readOnlyShellRules } },
      runtimeRequirements: [],
    },
    "ruleset:read-only-path": {
      policy: {
        readPaths: readOnlyPathRules({ installedResources }),
        writePaths: readOnlyWritePathRules,
        protectedPathRules,
      },
      runtimeRequirements: [],
    },
    "ruleset:git-commit": {
      policy: {
        tools: { bash: gitCommitRules },
        writePaths: [{ pattern: "/dev/null", decision: "allow" }],
      },
      runtimeRequirements: [],
    },
    "ruleset:git-refs": {
      policy: { tools: { bash: gitRefsRules } },
      runtimeRequirements: [],
    },
    "ruleset:go-runtime-commands": {
      policy: { tools: { bash: goTestRules } },
      runtimeRequirements: ["go-toolchain-cache"],
    },
    "ruleset:typescript-node-test": {
      policy: { tools: { bash: typeScriptNodeTestRules } },
      runtimeRequirements: [],
    },
    "ruleset:rust-test": {
      policy: { tools: { bash: rustTestRules } },
      runtimeRequirements: ["rust-toolchain-cache"],
    },
    "ruleset:rust-dep-management": {
      policy: { tools: { bash: rustDependencyManagementRules } },
      runtimeRequirements: [
        "rust-toolchain-cache",
        "rust-toolchain-management",
      ],
    },
    [xcodeCacheNamespace.owner]: {
      policy: { tools: { bash: xcodeDevelopmentRules } },
      runtimeRequirements: ["xcode-development"],
      sandboxDenialHints: [
        cacheNamespaceDenialHint({
          namespace: xcodeCacheNamespace,
          home: runtime.home,
        }),
      ],
    },
    "ruleset:maestro-deps": {
      policy: {},
      runtimeRequirements: ["maestro-deps"],
    },
    "ruleset:vitest": {
      policy: { tools: { bash: vitestRules } },
      runtimeRequirements: ["vitest-vite-temp"],
    },
    "ruleset:docs-write": {
      policy: { writePaths: docsWritePathRules },
      runtimeRequirements: [],
    },
    "ruleset:test-write-protection": {
      policy: { writePaths: testWriteProtectionRules },
      runtimeRequirements: [],
    },
    "ruleset:codemode": {
      policy: { tools: codemodeToolRules },
      runtimeRequirements: [],
    },
    "ruleset:subagents": {
      policy: { tools: subagentToolRules },
      runtimeRequirements: [],
    },
    "ruleset:subagents-off": {
      policy: { tools: subagentOffToolRules },
      runtimeRequirements: [],
    },
  } as const satisfies Record<RuleSetName, RuleSetDefinition>;
}

export type RuleSetRegistry = ReturnType<typeof createRuleSetRegistry>;

const registries = new Map<string, RuleSetRegistry>();

/**
 * The shipped rule sets for a runtime, built once per runtime: their
 * installed-resource rules read the filesystem when built.
 */
export function ruleSetRegistry({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): RuleSetRegistry {
  const key = runtimeInputsKey({ runtime });
  const existing = registries.get(key);
  if (existing) return existing;
  const created = createRuleSetRegistry({ runtime });
  registries.set(key, created);
  return created;
}

export function ruleSetNames(): RuleSetName[] {
  return [...ruleSetNameList];
}

/** The shipped rule-set name equal to `value`, or undefined for any other. */
export function findRuleSetName({
  value,
}: {
  readonly value: string;
}): RuleSetName | undefined {
  return ruleSetNameList.find((name) => name === value);
}

export function ruleSetDefinition({
  name,
  runtime,
}: {
  readonly name: RuleSetName;
  readonly runtime: RuntimeInputs;
}): RuleSetDefinition {
  return ruleSetRegistry({ runtime })[name];
}

/** Hints for a resolved profile's selected rule sets. Unknown names fail loudly. */
export function sandboxDenialHintsFor({
  ruleSets,
  runtime,
}: {
  readonly ruleSets: readonly string[];
  readonly runtime: RuntimeInputs;
}): SandboxDenialHint[] {
  return ruleSets.flatMap((selected) => {
    const name = findRuleSetName({ value: selected });
    if (!name)
      throw new Error(`Unknown rule set in resolved profile: '${selected}'`);
    return ruleSetDefinition({ name, runtime }).sandboxDenialHints ?? [];
  });
}

export { defaultGuardRules, testFilePatterns, workspaceHarnessConfigFiles };
