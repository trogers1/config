import { expandHome } from "./canonicalPath";

/**
 * Advice appended after a sandboxed command fails with a kernel-sandbox denial.
 * Hints are advisory only: they never change a decision or grant access.
 * Built-in rule sets contribute hints through their registry entry's
 * `sandboxDenialHints`; guard-wide advice belongs in `systemDenialHints` below.
 */
export type SandboxDenialHint = {
  /** Stable identifier, used to deduplicate hints from several sources. */
  readonly id: string;
  /** Advice for this denied output, or undefined when the hint does not apply. */
  readonly advise: (input: { readonly output: string }) => string | undefined;
};

/** Hints owned by guard itself rather than by a selected rule set. */
const systemDenialHints: readonly SandboxDenialHint[] = [];

/** Select advisory hints for a failed command that looks like a sandbox denial. */
export function collectSandboxDenialHints({
  output,
  denialSignatures,
  hints,
}: {
  readonly output: string;
  /** The active backend's denial signatures; no match means no advice. */
  readonly denialSignatures: readonly RegExp[];
  readonly hints: readonly SandboxDenialHint[];
}): string[] {
  if (!denialSignatures.some((signature) => output.search(signature) !== -1))
    return [];
  const seen = new Set<string>();
  return [...systemDenialHints, ...hints].flatMap((hint) => {
    if (seen.has(hint.id)) return [];
    seen.add(hint.id);
    const advice = hint.advise({ output });
    return advice ? [advice] : [];
  });
}

/** A writable namespace for project-chosen caches, such as `~/Library/Caches/xcode-*`. */
export type CacheNamespace = {
  readonly root: string;
  readonly prefix: string;
  /** The rule set that grants the namespace, named in advice. */
  readonly owner: string;
};

/** The namespace directories themselves and everything beneath them. */
export function cacheNamespaceWritePaths({
  namespace,
}: {
  readonly namespace: CacheNamespace;
}): string[] {
  const pattern = `${namespace.root}/${namespace.prefix}*`;
  return [pattern, `${pattern}/**`];
}

function escapeRegExp({ value }: { readonly value: string }): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Points blocked cache writes beside the namespace at the allowed spelling. */
export function cacheNamespaceDenialHint({
  namespace,
  home,
}: {
  readonly namespace: CacheNamespace;
  /** The session's home (`RuntimeInputs.home`) a `~` root expands to. */
  readonly home: string;
}): SandboxDenialHint {
  return {
    id: `cache-namespace:${namespace.root}/${namespace.prefix}`,
    advise({ output }) {
      const roots = [
        namespace.root,
        expandHome({ value: namespace.root, home }),
      ];
      const pattern = new RegExp(
        `(?:${roots.map((value) => escapeRegExp({ value })).join("|")})/([^/\\s'"\`:,;)]+)`,
        "g",
      );
      for (const [, name] of output.matchAll(pattern)) {
        if (name?.startsWith(namespace.prefix) || !name) continue;
        return `pi-guard hint: if the cache write was blocked, point the tool's cache at ${namespace.root}/${namespace.prefix}* (per ${namespace.owner}) or at a folder in the workspace. Use the tool's cache-directory option or environment variable.`;
      }
      return undefined;
    },
  };
}
