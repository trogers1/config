import path from "node:path";
import { canonicalPath } from "./canonicalPath";
import { protectedPathDefaultExplanation } from "./shell/pathPolicy";
import { dependencyCacheProtectedRules } from "./dependencyCaches";
import type { ProtectedPathRule } from "./policyHelpers";
import { runtimeRequirementDefinition } from "./runtimeRequirements";
import type { RuntimeInputs } from "./runtimeInputs";
import {
  decisionLogDefaultDirectory,
  decisionLogDirectoryName,
} from "./decisionLog";

const goRuntimeProtectedPaths = runtimeRequirementDefinition({
  name: "go-toolchain-cache",
}).protectedPathPatterns;

const decisionLogGuidance =
  "pi-guard's decision log records raw requests and feeds rule suggestions; agents may neither read nor change it.";

const credentialGuidance =
  "Pi credentials are protected even when other Pi configuration is readable.";

/** Deny guidance for Terraform variable files, which commonly hold credentials. */
export const terraformVariablesGuidance =
  'Terraform variable files often hold credentials, so they are protected by default. If this project\'s variable files are committed, non-secret configuration, ask the user whether to add a narrow protectedPathRules allow to their profile (for example, { "pattern": "terraform/envs/*.tfvars", "decision": "allow" }); do not edit the profile yourself.';

/**
 * Default secret and repository-metadata paths configured by standard
 * profiles, for the runtime the catalog is built for (Pi's credentials live
 * in its agent directory). P2 and P4 defaults that depend on the home
 * directory extend this function, not its callers.
 */
export function defaultProtectedPathRules({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): ProtectedPathRule[] {
  const credentialPaths = [
    path.join(runtime.home, ".pi", "agent", "auth.json"),
    path.resolve(runtime.agentDir, "auth.json"),
  ];
  const credentialProtectedRules = [
    ...new Set(
      credentialPaths.flatMap((filePath) => [
        filePath,
        // auth.json may be created after policy startup.
        canonicalPath({ filePath }),
      ]),
    ),
  ].map((pattern) => ({
    pattern,
    decision: "deny" as const,
    guidance: credentialGuidance,
  }));
  // Literal paths give the kernel sandbox a root to deny (it roots globs at
  // the startup directory); the globs below cover other homes at the gate.
  const decisionLogDirectory = decisionLogDefaultDirectory({
    home: runtime.home,
  });
  const decisionLogProtectedRules = [
    ...new Set(
      [
        decisionLogDirectory,
        // The directory is created on the first recorded decision.
        canonicalPath({ filePath: decisionLogDirectory }),
      ].flatMap((directory) => [directory, `${directory}/**`]),
    ),
  ].map((pattern) => ({
    pattern,
    decision: "deny" as const,
    guidance: decisionLogGuidance,
  }));
  return [
    ...credentialProtectedRules,
    ...decisionLogProtectedRules,
    {
      pattern: "**/.pi/agent/auth.json",
      decision: "deny",
      guidance: credentialGuidance,
    },
    ...["", "/**"].map((suffix) => ({
      pattern: `**/.pi/agent/${decisionLogDirectoryName}${suffix}`,
      decision: "deny" as const,
      guidance: decisionLogGuidance,
    })),
    {
      pattern: "**/.env*",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.env*/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.git",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.git/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.aws/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.azure/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.config/gcloud/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.config/gh/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.config/glab-cli/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.oci/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.docker/config.json",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    ...dependencyCacheProtectedRules,
    ...goRuntimeProtectedPaths.map((pattern) => ({
      pattern,
      decision: "deny" as const,
      guidance:
        "Go toolchain cache paths are protected from direct disclosure and mutation by the active profile.",
    })),
    {
      pattern: "**/.npmrc",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.pypirc",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.netrc",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.git-credentials",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.ssh/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.gnupg/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.kube/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.vault-token",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.password-store/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.config/sops/age/keys.txt",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.age/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    ...["**/*.tfvars", "**/*.tfvars.json"].map((pattern) => ({
      pattern,
      decision: "deny" as const,
      guidance: terraformVariablesGuidance,
    })),
    {
      pattern: "**/*.tfstate",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/*.tfstate.*",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/.pulumi/**",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/*.key",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/*.p12",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/*.pfx",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/*.jks",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    {
      pattern: "**/*.keystore",
      decision: "deny",
      guidance: protectedPathDefaultExplanation,
    },
    { pattern: "**/.env.template", decision: "allow" },
    { pattern: "**/.env.example", decision: "allow" },
    { pattern: "**/.env.sample", decision: "allow" },
  ];
}
