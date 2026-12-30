import path from "node:path";
import {
  canonicalPath,
  expandHome,
  guardRoots,
  isEqualOrUnder,
  PathResolutionError,
} from "./canonicalPath";
import {
  credentialGuidance,
  guardPathGuidance,
  protectedPathDefaultExplanation,
} from "./shell/pathPolicy";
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

/**
 * The deny rules for the `auth.json` in each of `agentDirs`, spelled and
 * canonical (auth.json may be created after policy startup).
 */
function credentialRules({
  agentDirs,
}: {
  readonly agentDirs: readonly string[];
}): ProtectedPathRule[] {
  return [
    ...new Set(
      agentDirs.flatMap((agentDir) => {
        const filePath = path.resolve(agentDir, "auth.json");
        return [filePath, canonicalPath({ filePath })];
      }),
    ),
  ].map((pattern) => ({
    pattern,
    decision: "deny" as const,
    guidance: credentialGuidance,
  }));
}

/** The agent directories every session of `runtime` has, reported ones aside. */
function catalogAgentDirs({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): string[] {
  return [path.join(runtime.home, ".pi", "agent"), runtime.agentDir];
}

/**
 * The deny rules for Guard's own files: each Guard path, its canonical
 * form, and everything beneath either. Built here once, for both the
 * default catalog and the floor every adopted profile receives.
 */
function guardFloorRules({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): ProtectedPathRule[] {
  return guardRoots({ guardPaths: runtime.guardPaths }).flatMap((guardPath) =>
    [guardPath, path.join(guardPath, "**")].map((pattern) => ({
      pattern,
      decision: "deny" as const,
      guidance: guardPathGuidance,
    })),
  );
}

/**
 * Whether `pattern`, `~`-expanded, or its canonical form is one of `roots`
 * (Guard roots, or credential files) or lies beneath one. A relative
 * pattern or glob names no fixed place.
 */
function namesFloorPath({
  pattern,
  roots,
  home,
}: {
  readonly pattern: string;
  readonly roots: readonly string[];
  readonly home: string;
}): boolean {
  const spelled = expandHome({ value: pattern, home });
  if (!path.isAbsolute(spelled)) return false;
  return [spelled, canonicalPath({ filePath: spelled })].some((candidate) =>
    roots.some((root) => isEqualOrUnder({ candidate, root })),
  );
}

/** The waiver form of namesFloorPath: an unresolvable waiver is a configuration error. */
function waiverNamesFloorPath({
  waiver,
  roots,
  home,
}: {
  readonly waiver: string;
  readonly roots: readonly string[];
  readonly home: string;
}): boolean {
  try {
    return namesFloorPath({ pattern: waiver, roots, home });
  } catch (error) {
    if (!(error instanceof PathResolutionError)) throw error;
    throw new GuardPathWaiverError({
      waiver,
      reason: `it could not be resolved (${error.message})`,
    });
  }
}

/**
 * A kernel waiver that names a path a floor protects (a Guard path or a Pi
 * credential file), which is never waived.
 */
export class GuardPathWaiverError extends Error {
  constructor({
    waiver,
    reason = "it names a Guard path; Guard paths are always kernel-enforced and cannot be waived",
  }: {
    readonly waiver: string;
    readonly reason?: string;
  }) {
    super(
      `sandbox.kernelUnenforcedProtectedPaths entry '${waiver}': ${reason}`,
    );
    this.name = "GuardPathWaiverError";
  }
}

/** Why a waiver naming a Pi credential file is refused. */
export const credentialWaiverReason =
  "it names a Pi credential file; Pi credentials are always kernel-enforced and cannot be waived";

/**
 * Throws GuardPathWaiverError for the first of `waivers` that names a
 * Guard path or a Pi credential file, so a profile cannot lift the kernel
 * deny on either. A reported agent directory belongs to one session, not to
 * the profile, so its credentials do not fail the load; the kernel
 * translation ignores a waiver of them.
 */
export function assertNoFloorPathWaiver({
  runtime,
  waivers,
}: {
  readonly runtime: RuntimeInputs;
  readonly waivers: readonly string[];
}): void {
  const roots = guardRoots({ guardPaths: runtime.guardPaths });
  const credentialFiles = credentialRules({
    agentDirs: catalogAgentDirs({ runtime }),
  }).map(({ pattern }) => pattern);
  for (const waiver of waivers) {
    if (waiverNamesFloorPath({ waiver, roots, home: runtime.home }))
      throw new GuardPathWaiverError({ waiver });
    if (
      waiverNamesFloorPath({
        waiver,
        roots: credentialFiles,
        home: runtime.home,
      })
    )
      throw new GuardPathWaiverError({
        waiver,
        reason: credentialWaiverReason,
      });
  }
}

/**
 * The result of the Guard-path floor: the rules in effect, and the allow or
 * ask rules it dropped for naming a Guard path (`dropped`) or a credential
 * file (`droppedCredentials`).
 */
export type GuardFlooredRules = {
  readonly rules: ProtectedPathRule[];
  readonly dropped: ProtectedPathRule[];
  readonly droppedCredentials: ProtectedPathRule[];
};

/**
 * One line per protected-path rule the credential floor dropped, the
 * credential counterpart of `formatDroppedProtectedRules`.
 */
export function formatDroppedCredentialRules({
  dropped,
}: {
  readonly dropped: Readonly<Record<string, readonly ProtectedPathRule[]>>;
}): string[] {
  return Object.entries(dropped).flatMap(([profileName, rules]) =>
    rules.map(
      (rule) =>
        `Profile '${profileName}': ${rule.decision} rule '${rule.pattern}' names a Pi credential file and was dropped; Pi credentials are always denied.`,
    ),
  );
}

/**
 * `rules` with the D23 Guard-path floor applied: the floor's deny rules
 * first, then every rule that is not one of them. The prepend only keeps
 * the shipped profiles' lists identical; it gives no precedence, because on
 * a tie the later rule wins. The gate's clamp (`floorDenial` in
 * shell/pathPolicy) is what makes the floor decisive. A profile's own allow
 * or ask rule under a Guard path is dropped here as well, so the rules a
 * profile lists are not rules the clamp makes dead.
 *
 * The floor is deny-only. A profile cannot yet opt a Guard path into ASK:
 * that opt-in lands with D23's trusted-UI diff review (M6/M8).
 *
 * The floor also denies Pi's credentials (F11): the `auth.json` of
 * `<home>/.pi/agent`, of `runtime.agentDir` and of each reported agent
 * directory (P-1), spelled and canonical. Those denies are absolute: the
 * gate denies a credential file whenever the ranked rules do not
 * (`credentialFloorRule`), and the kernel translation skips a protected
 * read allow that could match one, so a profile's allow, however spelled
 * (`<dir>/auth.json*`, relative, unanchored), cannot open it. A profile's
 * own allow or ask naming a credential file is dropped and reported
 * (`droppedCredentials`). The floor is the only reader of
 * `reportedAgentDirs`, so a reported directory never feeds an allow, and
 * it adds them per session instead of through the catalog (P-4).
 */
export function applyGuardFloor({
  runtime,
  rules,
}: {
  readonly runtime: RuntimeInputs;
  readonly rules: readonly ProtectedPathRule[];
}): GuardFlooredRules {
  // Reported first, then the catalog's two, so a profile built on the
  // catalog keeps its list exactly (the catalog's own copies are removed).
  const credentials = credentialRules({
    agentDirs: [...runtime.reportedAgentDirs, ...catalogAgentDirs({ runtime })],
  });
  const floor = [...guardFloorRules({ runtime }), ...credentials];
  const roots = guardRoots({ guardPaths: runtime.guardPaths });
  const credentialFiles = credentials.map(({ pattern }) => pattern);
  const underGuardPath = ({ pattern }: { readonly pattern: string }) =>
    namesFloorPath({ pattern, roots, home: runtime.home });
  const namesCredential = ({ pattern }: { readonly pattern: string }) =>
    namesFloorPath({ pattern, roots: credentialFiles, home: runtime.home });
  const inFloor = (rule: ProtectedPathRule) =>
    floor.some(
      ({ pattern, decision }) =>
        pattern === rule.pattern && decision === rule.decision,
    );
  const isDropped = (rule: ProtectedPathRule) =>
    !inFloor(rule) && rule.decision !== "deny" && underGuardPath(rule);
  const isDroppedCredential = (rule: ProtectedPathRule) =>
    !inFloor(rule) &&
    rule.decision !== "deny" &&
    !underGuardPath(rule) &&
    namesCredential(rule);
  return {
    rules: [
      ...floor,
      ...rules.filter(
        (rule) =>
          !inFloor(rule) && !isDropped(rule) && !isDroppedCredential(rule),
      ),
    ],
    dropped: rules.filter(isDropped),
    droppedCredentials: rules.filter(isDroppedCredential),
  };
}

/** Deny guidance for Terraform variable files, which commonly hold credentials. */
export const terraformVariablesGuidance =
  'Terraform variable files often hold credentials, so they are protected by default. If this project\'s variable files are committed, non-secret configuration, ask the user whether to add a narrow protectedPathRules allow to their profile (for example, { "pattern": "terraform/envs/*.tfvars", "decision": "allow" }); do not edit the profile yourself.';

const decisionLogGuidance =
  "pi-guard's decision log records raw requests and feeds rule suggestions; agents may neither read nor change it.";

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
    ...guardFloorRules({ runtime }),
    ...credentialRules({ agentDirs: catalogAgentDirs({ runtime }) }),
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
