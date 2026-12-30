import {
  cacheNamespaceWritePaths,
  type CacheNamespace,
} from "./sandboxDenialHints";

/** Audited runtime-only filesystem requirements. */
export type RuntimeRequirementDefinition = {
  readonly sandboxWritePaths: readonly string[];
  /** Direct Pi access remains denied even when a selected child needs these roots. */
  readonly protectedPathPatterns: readonly string[];
  /**
   * Exact macOS Mach service names; no wildcard or global IPC exception.
   * core.lib's `execSpecSchema` enforces the no-wildcard rule on
   * `allowMachLookup`.
   */
  readonly sandboxMachServices?: readonly string[];
  /** Narrow filenames beneath Darwin's validated current-user scratch root. */
  readonly sandboxUserTemporaryFilePatterns?: readonly string[];
};

/**
 * Project-chosen caches outside the workspace (for example an e2e runner's
 * simulator build cache) go under this prefix; the rest of Caches stays closed.
 */
export const xcodeCacheNamespace = {
  root: "~/Library/Caches",
  prefix: "xcode-",
  owner: "ruleset:xcode-development",
} as const satisfies CacheNamespace;

/** Vite creates this exact workspace directory while Vitest executes. */
export const vitestViteTemporaryWritePaths = [
  "node_modules/.vite-temp",
] as const;

/**
 * The ordered definitions are the single vocabulary and audit record. A Map
 * preserves the key union without an Object.keys assertion.
 */
const runtimeRequirementDefinitions = [
  [
    "go-toolchain-cache",
    {
      sandboxWritePaths: [
        "~/Library/Caches/go-build",
        "~/Library/Caches/go-build/**",
        "~/go/pkg/mod",
        "~/go/pkg/mod/**",
        "~/go/pkg/sumdb",
        "~/go/pkg/sumdb/**",
      ],
      protectedPathPatterns: [
        "**/Library/Caches/go-build",
        "**/Library/Caches/go-build/**",
        "**/go/pkg/mod",
        "**/go/pkg/mod/**",
        "**/go/pkg/sumdb",
        "**/go/pkg/sumdb/**",
      ],
    },
  ],
  [
    "rust-toolchain-cache",
    {
      sandboxWritePaths: [
        "~/.cargo/registry",
        "~/.cargo/registry/**",
        "~/.cargo/git",
        "~/.cargo/git/**",
        "~/.cargo/.package-cache",
        "~/.cargo/.package-cache-mutate",
        "~/.cargo/.global-cache",
      ],
      protectedPathPatterns: [],
    },
  ],
  [
    "rust-toolchain-management",
    {
      sandboxWritePaths: [
        "~/.rustup",
        "~/.cargo/bin",
        "~/.cargo/.crates.toml",
        "~/.cargo/.crates2.json",
      ],
      protectedPathPatterns: [],
    },
  ],
  [
    "xcode-development",
    {
      sandboxWritePaths: [
        "~/Library/Developer/CoreSimulator",
        "~/Library/Logs/CoreSimulator",
        "~/Library/Developer/Xcode/DerivedData",
        "~/Library/Caches/com.apple.dt.Xcode",
        "~/Library/Caches/org.llvm.clang",
        ...cacheNamespaceWritePaths({ namespace: xcodeCacheNamespace }),
      ],
      protectedPathPatterns: [],
      sandboxUserTemporaryFilePatterns: ["xcrun_db", "xcrun_db-*"],
      sandboxMachServices: [
        "com.apple.CoreSimulator.CoreSimulatorService",
        "com.apple.CoreSimulator.simdiskimaged",
      ],
    },
  ],
  [
    "maestro-deps",
    {
      sandboxWritePaths: ["~/.maestro/deps", "~/Library/Logs/maestro"],
      protectedPathPatterns: [],
    },
  ],
  [
    "vitest-vite-temp",
    {
      sandboxWritePaths: vitestViteTemporaryWritePaths,
      protectedPathPatterns: [],
    },
  ],
] as const satisfies readonly (readonly [
  string,
  RuntimeRequirementDefinition,
])[];

export type RuntimeRequirementName =
  (typeof runtimeRequirementDefinitions)[number][0];
export const runtimeRequirementNames = runtimeRequirementDefinitions.map(
  ([name]) => name,
);
const runtimeRequirementRegistry = new Map<
  RuntimeRequirementName,
  RuntimeRequirementDefinition
>(runtimeRequirementDefinitions);

export function isRuntimeRequirementName({
  value,
}: {
  readonly value: unknown;
}): boolean {
  return (
    typeof value === "string" &&
    runtimeRequirementNames.some((name) => name === value)
  );
}

export function runtimeRequirementDefinition({
  name,
}: {
  readonly name: RuntimeRequirementName;
}): RuntimeRequirementDefinition {
  const definition = runtimeRequirementRegistry.get(name);
  if (!definition) {
    throw new Error(`Unknown runtime requirement '${name}'`);
  }
  return definition;
}

/** Resolve only audited paths. Requirements are mandatory resolved state. */
export function resolveRuntimeRequirementWritePaths({
  requirements,
}: {
  readonly requirements: readonly RuntimeRequirementName[];
}): string[] {
  return requirements.flatMap(
    (name) => runtimeRequirementDefinition({ name }).sandboxWritePaths,
  );
}
