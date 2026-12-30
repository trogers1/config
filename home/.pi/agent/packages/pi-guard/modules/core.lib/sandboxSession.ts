import path from "node:path";
import {
  parseResolvedProfile,
  type ResolvedProfile,
  type Rule,
  type SandboxConfig,
} from "../policyHelpers";
import { guardRoots } from "../canonicalPath";
import type { RuntimeInputs } from "../runtimeInputs";
import {
  resolveRuntimeRequirementWritePaths,
  runtimeRequirementDefinition,
} from "../runtimeRequirements";
import { matchesGlobPattern } from "../shell/pathPolicy";
import {
  normalizeRoots,
  translatePolicy,
  type SandboxTranslationResult,
} from "./sandboxPolicy";

/** Darwin's `/private/var` and `/var` name the same tree. */
const privateVarPrefix = /^\/private\/var\//;

function withoutPrivatePrefix({ value }: { readonly value: string }): string {
  return value.replace(privateVarPrefix, "/var/");
}

/**
 * Both spellings of `directory`: the canonical `/private/var/...` and its
 * `/var/...` alias, which the kernel and a caller may each use.
 */
function bothSpellings({
  directory,
}: {
  readonly directory: string;
}): string[] {
  return [directory, withoutPrivatePrefix({ value: directory })];
}

/**
 * Whether the OS-selected user temp root is opened by `root`: an equal or
 * enclosing literal root, or a glob that matches it.
 */
function coversUserTemporaryDirectory({
  root,
  userTemporaryDirectory,
}: {
  readonly root: string;
  readonly userTemporaryDirectory: string;
}): boolean {
  const normalizedRoot = withoutPrivatePrefix({
    value: root,
  }).replace(/\/\*\*\/\*$/, "");
  const normalizedTemp = withoutPrivatePrefix({
    value: userTemporaryDirectory,
  });
  return (
    normalizedTemp === normalizedRoot ||
    normalizedTemp.startsWith(`${normalizedRoot}${path.sep}`) ||
    matchesGlobPattern(normalizedRoot, normalizedTemp)
  );
}

/** What a session's sandbox is translated from. */
export type SessionSandboxInputs = {
  readonly profile: string;
  /** Policy and internal runtime metadata, validated here. */
  readonly resolvedProfile: ResolvedProfile;
  readonly startupCwd: string;
  /** The session's home `~` patterns expand to. */
  readonly home: RuntimeInputs["home"];
  /**
   * Guard's own files, which no profile can open for writing: the D23 floor
   * at the kernel, added to the write denies whatever the profile allows.
   */
  readonly guardPaths: RuntimeInputs["guardPaths"];
  readonly subagentScopes?: readonly Rule[] | undefined;
};

/**
 * The outcome of translating one session's sandbox policy. `none` means the
 * profile has no sandbox. Otherwise `translation` is what the backend runs
 * with and `cacheKey` names every input it was derived from: equal keys
 * translate identically.
 */
export type SessionSandboxTranslation =
  | { readonly kind: "none" }
  | {
      readonly kind: "translated";
      readonly translation: SandboxTranslationResult;
      readonly onUnavailable: NonNullable<SandboxConfig["onUnavailable"]>;
      readonly cacheKey: string;
    };

/**
 * Translate a session's sandbox policy: the profile's own sandbox, plus the
 * audited runtime requirements it selects, the session's scratch directory,
 * the OS user-temp exception and any subagent scope. The pure half of the
 * session's sandbox lifecycle; probing a backend, caching and preparing it
 * stay with the executor.
 *
 * Both directories are lazy inputs, because resolving them touches the OS:
 * `resolveUserTemporaryDirectory` can fail or spawn a process and is called
 * at most once, only when the policy needs it, and returns undefined where the
 * OS has no such root; `resolveScratchDirectory` creates the session's
 * directory and is called once, only for a profile that has a sandbox.
 */
export function translateSessionSandbox({
  profile,
  resolvedProfile,
  startupCwd,
  home,
  guardPaths,
  subagentScopes,
  resolveScratchDirectory,
  resolveUserTemporaryDirectory,
}: SessionSandboxInputs & {
  /** The session's scratch directory, which `TMPDIR` points at. */
  readonly resolveScratchDirectory: () => string;
  readonly resolveUserTemporaryDirectory: () => string | undefined;
}): SessionSandboxTranslation {
  const { policy: resolvedPolicy, runtime } = parseResolvedProfile({
    unverifiedProfile: resolvedProfile,
  });
  const sandbox = resolvedPolicy.sandbox;
  if (typeof sandbox !== "object" || sandbox === null) {
    return { kind: "none" };
  }

  let resolvedUserTemporaryDirectory: { value: string | undefined } | undefined;
  const userTemporary = (): string | undefined => {
    resolvedUserTemporaryDirectory ??= {
      value: resolveUserTemporaryDirectory(),
    };
    return resolvedUserTemporaryDirectory.value;
  };

  // SRT overwrites TMPDIR for filesystem-sandboxed children. Its private
  // directory and selected audited requirements are operational roots, not
  // workspace access, so preserve them when a subagent scope narrows writes.
  const scopedUserTemporaryDirectory = subagentScopes?.length
    ? userTemporary()
    : undefined;
  const parentTranslation = scopedUserTemporaryDirectory
    ? translatePolicy({
        policy: resolvedPolicy,
        profileName: profile,
        workingDirectory: startupCwd,
        home,
        guardPaths,
      })
    : undefined;
  // This is a task-scope exception, never a new parent/role grant. Preserve
  // only the exact OS-selected user scratch root that the parent already opens.
  const coversUserTemp = (root: string): boolean =>
    scopedUserTemporaryDirectory !== undefined &&
    coversUserTemporaryDirectory({
      root,
      userTemporaryDirectory: scopedUserTemporaryDirectory,
    });
  const authorizedUserTemp =
    scopedUserTemporaryDirectory &&
    parentTranslation?.kind === "active" &&
    parentTranslation.spec.filesystem.writeAllowRoots.some(coversUserTemp) &&
    !parentTranslation.spec.filesystem.writeDenyRoots.some(coversUserTemp)
      ? bothSpellings({ directory: scopedUserTemporaryDirectory })
      : [];
  const userTemporaryFilePatterns = runtime.requirements.flatMap(
    (name) =>
      runtimeRequirementDefinition({ name }).sandboxUserTemporaryFilePatterns ??
      [],
  );
  const runtimeUserTemporaryDirectory = userTemporaryFilePatterns.length
    ? userTemporary()
    : undefined;
  const runtimeTemporaryPaths = runtimeUserTemporaryDirectory
    ? userTemporaryFilePatterns.flatMap((pattern) =>
        bothSpellings({
          directory: path.join(runtimeUserTemporaryDirectory, pattern),
        }),
      )
    : [];
  const runtimeWritePaths = [
    ...runtimeTemporaryPaths,
    ...resolveRuntimeRequirementWritePaths({
      requirements: runtime.requirements,
    }),
    resolveScratchDirectory(),
  ];
  const policy = {
    ...resolvedPolicy,
    sandbox: {
      ...sandbox,
      extraWritePaths: [
        ...(sandbox.extraWritePaths ?? []),
        ...runtimeWritePaths,
      ],
    },
  };
  const scopes: Rule[] = subagentScopes?.length
    ? [
        ...subagentScopes,
        ...runtimeWritePaths.map((pattern) => ({
          pattern,
          decision: "allow" as const,
        })),
      ]
    : [];
  const allowMachLookup = [
    ...new Set(
      runtime.requirements.flatMap(
        (name) =>
          runtimeRequirementDefinition({ name }).sandboxMachServices ?? [],
      ),
    ),
  ];
  // The key omits the session root because Pi's sandbox cache is per process.
  // A daemon-side cache must add it: the mandatory denies are anchored at the
  // session root.
  const cacheKey = JSON.stringify({
    allowMachLookup,
    profile,
    policy,
    startupCwd,
    home,
    guardPaths,
    subagentScopes: scopes,
    authorizedUserTemp,
  });

  const translation = translatePolicy({
    policy,
    profileName: profile,
    workingDirectory: startupCwd,
    home,
    guardPaths,
    subagentScopes: scopes,
  });
  const onUnavailable = sandbox.onUnavailable ?? "block";
  if (translation.kind === "unavailable") {
    return { kind: "translated", translation, onUnavailable, cacheKey };
  }

  translation.spec.allowMachLookup = allowMachLookup;

  // The floor is appended after translation, unconditionally: the overlap
  // filter in translatePolicy would drop a deny that a broad allow root or a
  // subagent scope covers. A sandbox of kind "none" has no kernel floor; for
  // Pi-native tools the gate's containment clamp is the guarantee.
  translation.spec.filesystem.writeDenyRoots = normalizeRoots([
    ...translation.spec.filesystem.writeDenyRoots,
    ...guardRoots({ guardPaths }),
  ]);
  // Reads are floored the same way. A protected read allow that can reach a
  // Guard root was skipped in translatePolicy, so nothing overrides this deny.
  translation.spec.filesystem.readDenyRoots = normalizeRoots([
    ...translation.spec.filesystem.readDenyRoots,
    ...guardRoots({ guardPaths }),
  ]);

  // The scratch directory went into extraWritePaths before translation. After
  // it, add only the authorized user-temp root (putting that in extraWritePaths
  // would preauthorize parent ASK rules) and re-add the parent's deny and ask
  // roots, including those the scope clipped out of the child workspace.
  if (authorizedUserTemp.length && parentTranslation?.kind === "active") {
    // Scoped translation keeps the parent denies that lie inside the scope,
    // so re-adding all of them repeats those; `ExecSpec` refuses repeats.
    const { filesystem } = translation.spec;
    filesystem.writeAllowRoots = normalizeRoots([
      ...filesystem.writeAllowRoots,
      ...authorizedUserTemp,
    ]);
    filesystem.writeDenyRoots = normalizeRoots([
      ...filesystem.writeDenyRoots,
      ...parentTranslation.spec.filesystem.writeDenyRoots,
    ]);
  }
  return { kind: "translated", translation, onUnavailable, cacheKey };
}
