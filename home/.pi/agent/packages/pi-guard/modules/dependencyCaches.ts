import type { ProtectedPathRule } from "./policyHelpers";

/**
 * Package-manager cache paths that the dependency-mutator profile may waive
 * at the sandbox kernel layer. Direct access remains Pi Guard-gated.
 */
/** Absolute-home cache roots granted to the sandboxed dependency process. */
export const dependencyCacheSandboxWritePaths = [
  "~/.npm",
  "~/.npm/**",
  "~/.cache/pnpm",
  "~/.cache/pnpm/**",
  "~/Library/pnpm/store",
  "~/Library/pnpm/store/**",
  "~/.cache/yarn",
  "~/.cache/yarn/**",
  "~/.bun/install/cache",
  "~/.bun/install/cache/**",
  "~/.cache/pip",
  "~/.cache/pip/**",
  "~/.m2/repository",
  "~/.m2/repository/**",
  "~/.gradle/caches",
  "~/.gradle/caches/**",
] as const;

/**
 * pnpm's package stores. pnpm links each `node_modules` entry into one, so
 * reads through those links are exempt from the store rules (see
 * `linkFollowingProtectedRules`); other caches are only read directly.
 */
export const pnpmStoreKernelWaiver = [
  "**/.cache/pnpm",
  "**/.cache/pnpm/**",
  "**/Library/pnpm/store",
  "**/Library/pnpm/store/**",
] as const;

export const dependencyCacheKernelWaiver = [
  "**/.npm",
  "**/.npm/**",
  ...pnpmStoreKernelWaiver,
  "**/.cache/yarn",
  "**/.cache/yarn/**",
  "**/.bun/install/cache",
  "**/.bun/install/cache/**",
  "**/.cache/pip",
  "**/.cache/pip/**",
  "**/.m2/repository",
  "**/.m2/repository/**",
  "**/.gradle/caches",
  "**/.gradle/caches/**",
] as const;

export const dependencyCacheGuidance =
  "Package-manager cache paths are protected from direct disclosure and mutation by the active profile.";

/**
 * The default protected rules for dependency caches. The pnpm-store rules
 * are kept as these exact objects so the `node_modules` read exemption
 * drops only them, never a profile's own rule with the same pattern; that
 * identity is load-bearing (a cloned policy loses the exemption and fails
 * closed).
 */
export const dependencyCacheProtectedRules = dependencyCacheKernelWaiver.map(
  (pattern) => ({
    pattern,
    decision: "deny" as const,
    guidance: dependencyCacheGuidance,
  }),
);

export const pnpmStoreProtectedRules: ReadonlySet<ProtectedPathRule> = new Set(
  dependencyCacheProtectedRules.filter((rule) =>
    pnpmStoreKernelWaiver.some((pattern) => pattern === rule.pattern),
  ),
);
