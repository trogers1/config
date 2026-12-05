import type { RuntimeInputs } from "../runtimeInputs";
import {
  applyPolicyTransforms,
  extendProfile,
  type ProfilePolicy,
} from "../policyHelpers";
import { ruleSetRegistry } from "../ruleSets.lib/index";
import {
  baseCompositionChain,
  baseProfile,
  gitMetadataKernelWaiver,
} from "./base";

export const workerCompositionChain = [
  ...baseCompositionChain,
  "transform:deny-asks",
  "builtin:worker",
] as const;

export const readOnlyCompositionChain = [
  "ruleset:read-only-path",
  "ruleset:read-only-shell",
  "builtin:read-only",
] as const;

/** The default working posture with every `ask` escalated to `deny`. */
export function workerProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  return applyPolicyTransforms(
    extendProfile(baseProfile({ runtime }), {
      description: "Worker profile: turns approval prompts into denials.",
      color: "magenta",
      emoji: "⚙️",
    }),
    ["transform:deny-asks"],
  );
}

/**
 * Read-only posture. Composed entirely from the shipped read-only shell and
 * path rule sets; writes stay limited to tmp/handoff/progress.
 */
function readOnlyShellPosture({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  return ruleSetRegistry({ runtime })["ruleset:read-only-shell"];
}
function readOnlyPathPosture({ runtime }: { readonly runtime: RuntimeInputs }) {
  return ruleSetRegistry({ runtime })["ruleset:read-only-path"];
}

export function readOnlyProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): ProfilePolicy {
  return {
    description:
      "Read-only inspection profile; writes limited to temporary and handoff files.",
    color: "green",
    emoji: "🔎",
    sandbox: {
      network: "deny",
      kernelUnenforcedProtectedPaths: gitMetadataKernelWaiver,
    },
    tools: readOnlyShellPosture({ runtime }).policy.tools,
    readPaths: readOnlyPathPosture({ runtime }).policy.readPaths,
    writePaths: readOnlyPathPosture({ runtime }).policy.writePaths,
    protectedPathRules: readOnlyPathPosture({ runtime }).policy
      .protectedPathRules,
  };
}
