import type { RuntimeInputs } from "../runtimeInputs";
import { extendProfile } from "../policyHelpers";
import { ruleSetRegistry } from "../ruleSets.lib/index";
import {
  baseCompositionChain,
  baseProfile,
  gitMetadataKernelWaiver,
  gitMetadataSandboxWritePaths,
} from "./base";

export const committerCompositionChain = [
  ...baseCompositionChain,
  "ruleset:git-commit",
  "builtin:committer",
] as const;

export const gitFullCompositionChain = [
  ...committerCompositionChain,
  "ruleset:git-refs",
  "builtin:git-full",
] as const;

/** Local git mutation tier: stage, commit, and rewrite local history. */
export function committerProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  return extendProfile(baseProfile({ runtime }), {
    ...ruleSetRegistry({ runtime })["ruleset:git-commit"].policy,
    description:
      "Git committer profile: stage, commit, and rewrite local history.",
    color: "red",
    sandbox: {
      network: "deny",
      allowLocalBinding: true,
      extraWritePaths: gitMetadataSandboxWritePaths,
      kernelUnenforcedProtectedPaths: gitMetadataKernelWaiver,
    },
    emoji: "⚠️",
  });
}

/** Full git control: the committer tier plus ref and remote mutation. */
export function gitFullProfile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  return extendProfile(committerProfile({ runtime }), {
    ...ruleSetRegistry({ runtime })["ruleset:git-refs"].policy,
    description:
      "Full Git profile: commit, push, branches, tags, and switching.",
    color: "red",
    sandbox: {
      network: "allow",
      allowLocalBinding: true,
      extraWritePaths: gitMetadataSandboxWritePaths,
      kernelUnenforcedProtectedPaths: gitMetadataKernelWaiver,
    },
    emoji: "🔥",
  });
}
