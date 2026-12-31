import {
  applyImplicitAskTransforms,
  definePolicyConfig,
  finalizeResolvedProfile,
  profileTransformNames,
  runtimeRequirementProvenanceFor,
  type BuiltinProfileName,
  type ProfilePolicy,
  type ProfileTransformName,
} from "../policyHelpers";
import {
  findRuleSetName,
  ruleSetDefinition,
  ruleSetNames,
  type RuleSetName,
} from "../ruleSets.lib/index";
import type { RuntimeRequirementName } from "../runtimeRequirements";
import { runtimeInputsKey, type RuntimeInputs } from "../runtimeInputs";
import { createLruCache } from "./lruCache";
import {
  defaultCompositionChain,
  defaultProfile,
  defaultWithNetCompositionChain,
  defaultWithNetProfile,
} from "./base";
import {
  readOnlyCompositionChain,
  readOnlyProfile,
  workerCompositionChain,
  workerProfile,
} from "./core";
import {
  committerCompositionChain,
  committerProfile,
  gitFullCompositionChain,
  gitFullProfile,
} from "./git";
import {
  depsMutatorCompositionChain,
  depsMutatorProfile,
  noShellCompositionChain,
  noShellProfile,
  reviewerCompositionChain,
  reviewerProfile,
  scribeOnlyCompositionChain,
  scribeOnlyProfile,
} from "./scoped";
import {
  implementationOnlyCompositionChain,
  implementationOnlyProfile,
  testsHiddenCompositionChain,
  testsHiddenProfile,
  testsOnlyCompositionChain,
  testsOnlyProfile,
} from "./testWorkflows";

const builtinCompositionChains = {
  "builtin:default": defaultCompositionChain,
  "builtin:default-with-net": defaultWithNetCompositionChain,
  "builtin:worker": workerCompositionChain,
  "builtin:read-only": readOnlyCompositionChain,
  "builtin:tests-hidden": testsHiddenCompositionChain,
  "builtin:tests-only": testsOnlyCompositionChain,
  "builtin:committer": committerCompositionChain,
  "builtin:reviewer": reviewerCompositionChain,
  "builtin:scribe-only": scribeOnlyCompositionChain,
  "builtin:deps-mutator": depsMutatorCompositionChain,
  "builtin:no-shell": noShellCompositionChain,
  "builtin:implementation-only": implementationOnlyCompositionChain,
  "builtin:git-full": gitFullCompositionChain,
} as const satisfies Record<BuiltinProfileName, readonly string[]>;

/**
 * Resolve runtime requirements from the same ordered recipe that documents a
 * built-in profile. Requirements are never maintained beside composition.
 */
function selectorsInComposition({
  chain,
}: {
  readonly chain: readonly string[];
}): RuleSetName[] {
  for (const name of chain) {
    if (
      name.startsWith("ruleset:") &&
      findRuleSetName({ value: name }) === undefined
    ) {
      throw new Error(`Unknown rule set in built-in composition: '${name}'`);
    }
  }
  return ruleSetNames().filter((selector) => chain.includes(selector));
}

function isProfileTransformName(name: string): name is ProfileTransformName {
  return profileTransformNames.some((transform) => transform === name);
}

function resolveCompositionRuntime({
  chain,
  runtime,
}: {
  readonly chain: readonly string[];
  readonly runtime: RuntimeInputs;
}) {
  const selectors = selectorsInComposition({ chain });
  const requirements = [
    ...new Set(
      selectors.flatMap(
        (name) => ruleSetDefinition({ runtime, name }).runtimeRequirements,
      ),
    ),
  ];
  const provenance = runtimeRequirementProvenanceFor({
    requirements,
    provenance: requirements.reduce<
      Partial<Record<RuntimeRequirementName, readonly string[]>>
    >((result, requirement) => {
      result[requirement] = selectors.filter((selector) =>
        ruleSetDefinition({
          runtime,
          name: selector,
        }).runtimeRequirements.includes(requirement),
      );
      return result;
    }, {}),
  });
  return {
    implicitAskDecision: applyImplicitAskTransforms({
      transforms: chain.filter(isProfileTransformName),
    }),
    requirements,
    ruleSets: selectors,
    provenance,
  };
}

/** A runtime-bearing workflow must contribute its declared policy. */
function assertRuntimeWorkflowIsComposed({
  policy,
  chain,
  runtime,
}: {
  readonly policy: ProfilePolicy;
  readonly chain: readonly string[];
  readonly runtime: RuntimeInputs;
}): void {
  for (const name of selectorsInComposition({ chain })) {
    const definition = ruleSetDefinition({ runtime, name });
    if (definition.runtimeRequirements.length > 0) {
      for (const rule of definition.policy.tools?.bash ?? []) {
        if (
          !policy.tools.bash?.some(
            (candidate) =>
              candidate.pattern === rule.pattern &&
              candidate.decision === rule.decision,
          )
        ) {
          throw new Error(
            `Built-in composition '${name}' selects runtime requirements without its policy rule '${rule.pattern}'`,
          );
        }
      }
    }
  }
}

/**
 * Every shipped profile can run codemode and coordinate subagents. They come
 * first, so a profile's own equally specific rules (for example
 * `ruleset:subagents-off`) win the tie.
 */
const sharedBuiltinRuleSetNames = [
  "ruleset:codemode",
  "ruleset:subagents",
] as const satisfies readonly RuleSetName[];

function withSharedBuiltinTools({
  policy,
  runtime,
}: {
  readonly policy: ProfilePolicy;
  readonly runtime: RuntimeInputs;
}): ProfilePolicy {
  const sharedTools = sharedBuiltinRuleSetNames.reduce<ProfilePolicy["tools"]>(
    (tools, name) => ({
      ...tools,
      ...ruleSetDefinition({ runtime, name }).policy.tools,
    }),
    {},
  );
  for (const toolName of Object.keys(sharedTools)) {
    if (Object.hasOwn(policy.tools, toolName))
      throw new Error(
        `Built-in profile declares '${toolName}', which the shared built-in rule sets own`,
      );
  }
  return { ...policy, tools: { ...sharedTools, ...policy.tools } };
}

function sharedBuiltinChain({
  chain,
}: {
  readonly chain: readonly string[];
}): readonly string[] {
  return [...sharedBuiltinRuleSetNames, ...chain];
}

function resolvedBuiltin({
  policy,
  chain,
  runtime,
}: {
  readonly policy: ProfilePolicy;
  readonly chain: readonly string[];
  readonly runtime: RuntimeInputs;
}) {
  const composedChain = sharedBuiltinChain({ chain });
  const composedPolicy = withSharedBuiltinTools({ policy, runtime });
  assertRuntimeWorkflowIsComposed({
    policy: composedPolicy,
    chain: composedChain,
    runtime,
  });
  const composition = resolveCompositionRuntime({
    chain: composedChain,
    runtime,
  });
  return finalizeResolvedProfile({
    policy: composedPolicy,
    runtime: composition,
  });
}

function deepFreeze({ value }: { readonly value: unknown }): void {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return;
  }
  for (const child of Object.values(value)) deepFreeze({ value: child });
  Object.freeze(value);
}

function createBuiltinPolicyConfig({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  const configured = definePolicyConfig({
    defaultProfile: "builtin:default",
    profiles: {
      "builtin:default": resolvedBuiltin({
        policy: defaultProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:default"],
      }),
      "builtin:default-with-net": resolvedBuiltin({
        policy: defaultWithNetProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:default-with-net"],
      }),
      "builtin:worker": resolvedBuiltin({
        policy: workerProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:worker"],
      }),
      "builtin:read-only": resolvedBuiltin({
        policy: readOnlyProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:read-only"],
      }),
      "builtin:tests-hidden": resolvedBuiltin({
        policy: testsHiddenProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:tests-hidden"],
      }),
      "builtin:tests-only": resolvedBuiltin({
        policy: testsOnlyProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:tests-only"],
      }),
      "builtin:committer": resolvedBuiltin({
        policy: committerProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:committer"],
      }),
      "builtin:reviewer": resolvedBuiltin({
        policy: reviewerProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:reviewer"],
      }),
      "builtin:scribe-only": resolvedBuiltin({
        policy: scribeOnlyProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:scribe-only"],
      }),
      "builtin:deps-mutator": resolvedBuiltin({
        policy: depsMutatorProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:deps-mutator"],
      }),
      "builtin:no-shell": resolvedBuiltin({
        policy: noShellProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:no-shell"],
      }),
      "builtin:implementation-only": resolvedBuiltin({
        policy: implementationOnlyProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:implementation-only"],
      }),
      "builtin:git-full": resolvedBuiltin({
        policy: gitFullProfile({ runtime }),
        runtime,
        chain: builtinCompositionChains["builtin:git-full"],
      }),
    } satisfies Record<BuiltinProfileName, ReturnType<typeof resolvedBuiltin>>,
  });

  deepFreeze({ value: configured });
  return configured;
}

type BuiltinPolicyConfig = ReturnType<typeof createBuiltinPolicyConfig>;
// A long-lived daemon serves sessions with distinct homes, agent directories
// and Guard paths, and builds a catalog for each distinct combination, so the
// cache keeps only the `builtinCatalogCacheLimit` most recently used ones.
// Session roots do not split it (`runtimeInputCatalogUse`).
export const builtinCatalogCacheLimit = 64;
const builtinConfigs = createLruCache<BuiltinPolicyConfig>({
  limit: builtinCatalogCacheLimit,
});

/**
 * Portable profiles shipped by the package, built once per runtime while it
 * stays among the most recently used (so a catalog keeps its identity). An
 * evicted runtime rebuilds an equal catalog. Local profiles live in user
 * config.
 */
export function builtinPolicyConfig({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): BuiltinPolicyConfig {
  return builtinConfigs.getOrCreate({
    key: runtimeInputsKey({ runtime }),
    create: () => createBuiltinPolicyConfig({ runtime }),
  });
}

/** Resolve a shipped explanation chain without asserting an unchecked key. */
export function builtinCompositionChain({
  name,
}: {
  readonly name: string;
}): readonly string[] | undefined {
  const chain = Object.entries(builtinCompositionChains).find(
    ([candidate]) => candidate === name,
  )?.[1];
  return chain === undefined ? undefined : sharedBuiltinChain({ chain });
}

export { createLruCache };

/**
 * Profile-specific recipes used by catalog checks. Resolution and
 * explanations prepend the shared built-in rule sets.
 */
export { builtinCompositionChains };
