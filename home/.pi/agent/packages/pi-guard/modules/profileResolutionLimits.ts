import type {
  ProfilePolicyFragment,
  SandboxPathArrayName,
} from "./policyHelpers";

/**
 * How much policy one profile file may resolve to, in entries
 * (`policyEntries`). `extends` repeats and nests, so a file of a few KB can
 * ask for more than memory holds; these refuse it before the copy is made.
 */
export const profileResolutionLimits = {
  /** One profile. */
  profileEntries: 8_000,
  /**
   * One profile's protected-path rules, by number. Every merge compares them
   * in pairs, so the time taken grows with the square of this.
   */
  profileProtectedRules: 500,
  /** The file's own profiles together, each with all it inherits: what is kept. */
  resolvedEntries: 100_000,
  /** Copied while merging, kept or not: the work of getting there. */
  mergedEntries: 500_000,
  /**
   * The characters of the file's directory globs together. Each is matched
   * against every session's root when a source is reviewed.
   */
  directoryGlobCharacters: 2_000,
} as const;

/** An entry with more text than this counts once for each such length. */
export const charactersPerEntry = 1_000;

const entriesFor = ({ value }: { readonly value: unknown }): number =>
  Math.ceil(JSON.stringify(value).length / charactersPerEntry);

/** A single text, which is free up to an entry's length. */
const longText = ({
  text,
}: {
  readonly text: string | null | undefined;
}): readonly string[] =>
  typeof text === "string" && text.length > charactersPerEntry ? [text] : [];

/**
 * The entries of a policy: what a merge copies. Its rules, sandbox paths,
 * tool names and annotated tool arguments, each ordinarily once, and any long
 * text. Keyed by type: a new policy field fails to compile until it is counted.
 */
export function policyEntries({
  policy,
}: {
  readonly policy: ProfilePolicyFragment;
}): number {
  const sandbox = policy.sandbox === false ? undefined : policy.sandbox;
  const sandboxPaths = {
    extraWritePaths: sandbox?.extraWritePaths ?? [],
    extraDenyReadPaths: sandbox?.extraDenyReadPaths ?? [],
    extraDenyWritePaths: sandbox?.extraDenyWritePaths ?? [],
    kernelUnenforcedProtectedPaths:
      sandbox?.kernelUnenforcedProtectedPaths ?? [],
  } satisfies Record<SandboxPathArrayName, readonly string[]>;
  const copied = {
    description: longText({ text: policy.description }),
    emoji: longText({ text: policy.emoji }),
    promptFile: longText({ text: policy.promptFile }),
    tools: Object.entries(policy.tools ?? {}).flatMap(
      ([toolName, rules]): readonly unknown[] => [toolName, ...(rules ?? [])],
    ),
    readPaths: policy.readPaths ?? [],
    writePaths: policy.writePaths ?? [],
    protectedPathRules: policy.protectedPathRules ?? [],
    toolPathArguments: Object.entries(policy.toolPathArguments ?? {}).flatMap(
      ([toolName, roles]) => [toolName, ...Object.keys(roles)],
    ),
    sandbox: Object.values(sandboxPaths).flat(),
    // `color` is one of a few names; no merge keeps `directoryGlobs`.
  } satisfies Record<
    Exclude<keyof ProfilePolicyFragment, "color" | "directoryGlobs">,
    readonly unknown[]
  >;
  return Object.values(copied)
    .flat()
    .reduce<number>((total, value) => total + entriesFor({ value }), 0);
}
