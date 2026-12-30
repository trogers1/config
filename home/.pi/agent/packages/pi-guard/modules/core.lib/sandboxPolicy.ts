import path from "node:path";
import {
  canonicalPath,
  expandHome,
  floorComparablePath,
  guardRoots,
  HomeDirectoryError,
  isAncestorOf,
  isEqualOrUnder,
  PathResolutionError,
} from "../canonicalPath";
import type {
  DurableDecision,
  PathContext,
  ProfilePolicy,
  Rule,
  SandboxConfig,
  WritePathRule,
} from "../policyHelpers";
import { credentialWaiverReason } from "../protectedPaths";
import type { RuntimeInputs } from "../runtimeInputs";
import { isCredentialFloorRule } from "../shell/pathPolicy";
import type { ExecPolicy, ExecSpec } from "./execSpec";

export type SandboxRuleSource =
  "profile" | "protected" | "subagent" | "sandbox";

export type SandboxPathRule = {
  pattern: string;
  decision: DurableDecision;
  context: PathContext | "any";
  source: SandboxRuleSource;
  guidance?: string;
};

/**
 * The roots an `ExecSpec` carries, derived from it so they cannot drift, plus
 * what translation alone needs. Mutable, because the session adds to them
 * after translating; `ExecPolicy`'s own roots are readonly.
 */
export type SandboxFilesystemSpec = {
  startupCwd: string;
  scopeRoots: string[];
} & { [Roots in keyof ExecSpec["filesystem"]]: string[] };

export type SandboxSpec = {
  profile: string;
  network: ExecPolicy["network"];
  /** Permit local Unix-domain and loopback listeners without external network access. */
  allowLocalBinding: boolean;
  /** Permit macOS Apple Events and LaunchServices handoffs (for example `open`). */
  allowAppleEvents: boolean;
  /** Audited exact Mach services selected by runtime-bearing rule sets. */
  allowMachLookup?: readonly string[];
  filesystem: SandboxFilesystemSpec;
  readRules: SandboxPathRule[];
  writeRules: SandboxPathRule[];
};

export type CoverageItem = {
  pattern: string;
  source: string;
  reason?: string;
};

export type CoverageReport = {
  uncoveredRestrictions: CoverageItem[];
  waivedRestrictions: CoverageItem[];
  untranslatedAllows: CoverageItem[];
  noKernelMeaning: CoverageItem[];
};

export type SandboxTranslationResult =
  | { kind: "active"; spec: SandboxSpec; report: CoverageReport }
  | { kind: "unavailable"; reason: string; report: CoverageReport };

/** `pattern` with `~` expanded, alongside the roots SRT enforces. */
type CompiledPath = { expanded: string; roots: string[] };

/** Characters that make a path, or one of its segments, a glob. */
const sandboxGlobCharacters = /[*?[\]]/;

/**
 * `pattern` with `~` expanded, or why it cannot be: a home that is not
 * absolute leaves the restriction uncovered, so the sandbox is unavailable
 * rather than enforcing it at the wrong root.
 */
function expandedSandboxPattern({
  pattern,
  home,
}: {
  readonly pattern: string;
  readonly home: RuntimeInputs["home"];
}): string | { reason: string } {
  try {
    return expandHome({ value: pattern, home });
  } catch (error) {
    if (error instanceof HomeDirectoryError) return { reason: error.message };
    throw error;
  }
}

/**
 * Compile paths for SRT's platform backends. A literal `/**` is the runtime's
 * subpath shorthand. When a globbed prefix has that suffix, preserve its
 * descendant match explicitly: SRT otherwise strips the suffix while
 * preparing the platform-specific policy.
 */
function compilePath({
  pattern,
  cwd,
  home,
}: {
  readonly pattern: string;
  /** The working directory relative patterns resolve against. */
  readonly cwd: string;
  /** The session's home `~` expands to. */
  readonly home: RuntimeInputs["home"];
}): CompiledPath | { reason: string } {
  if (!pattern.trim()) return { reason: "empty path pattern" };
  const expanded = expandedSandboxPattern({ pattern, home });
  if (typeof expanded !== "string") return expanded;

  // SRT's Linux implementation silently drops globbed write restrictions.
  // A glob deny cannot safely be approximated by its static prefix: it would
  // either expose existing matches or block unrelated future paths. Keep
  // macOS support, where SRT has native glob enforcement, but make Linux
  // profiles fail closed unless the profile explicitly waives that deny.
  if (process.platform === "linux" && sandboxGlobCharacters.test(expanded)) {
    return {
      reason:
        "Linux sandbox backend cannot enforce glob path patterns exactly; use a literal path or an explicit protected-path waiver",
    };
  }

  if (expanded === "*" || expanded === "**") return { expanded, roots: [cwd] };

  const descendantSuffix = "/**";
  const withoutDescendants = expanded.endsWith(descendantSuffix)
    ? expanded.slice(0, -descendantSuffix.length)
    : expanded;
  const hasGlobPrefix = sandboxGlobCharacters.test(withoutDescendants);
  const runtimePattern = hasGlobPrefix
    ? expanded.endsWith(descendantSuffix)
      ? `${expanded}/*`
      : expanded
    : withoutDescendants;
  return { expanded, roots: [path.resolve(cwd, runtimePattern)] };
}

function isCompiledPath(
  value: ReturnType<typeof compilePath>,
): value is CompiledPath {
  return "roots" in value;
}

const guardFloorReadAllowReason =
  "the Guard-path floor denies reads of Guard's own paths in the kernel, and a read allow that can reach them would override that deny";

/**
 * Whether a protected read allow could re-open a Guard root. SRT lets a
 * read allow beat a deny, so the floor's deny cannot hold against it.
 * A glob is judged by its literal prefix (the segments before the first
 * one containing a wildcard): the allow can reach a Guard root when that
 * prefix is equal to, under, or above one. A literal path only reaches a
 * root it is equal to or under; a literal ancestor is safe, because SRT
 * re-emits the nested literal deny. A prefix that cannot be canonicalized
 * (a looping link, say) counts as reaching one, so the allow fails closed.
 */
function readAllowReachesGuardRoot({
  expanded,
  cwd,
  guardPaths,
}: {
  /** The allow's pattern with `~` already expanded by `compilePath`. */
  readonly expanded: CompiledPath["expanded"];
  readonly cwd: string;
  readonly guardPaths: RuntimeInputs["guardPaths"];
}): boolean {
  const segments = path.resolve(cwd, expanded).split(path.sep);
  const wildcardAt = segments.findIndex((segment) =>
    sandboxGlobCharacters.test(segment),
  );
  const isGlob = wildcardAt !== -1;
  const prefix =
    (isGlob ? segments.slice(0, wildcardAt) : segments).join(path.sep) ||
    path.sep;
  let canonicalPrefix: string;
  try {
    canonicalPrefix = canonicalPath({ filePath: prefix });
  } catch (error) {
    if (error instanceof PathResolutionError) return true;
    throw error;
  }
  const roots = guardRoots({ guardPaths });
  return [prefix, canonicalPrefix].some((candidate) =>
    roots.some(
      (root) =>
        isEqualOrUnder({ candidate, root }) ||
        (isGlob && isAncestorOf({ ancestor: candidate, root })),
    ),
  );
}

const credentialFloorReadAllowReason =
  "the credential floor denies reads of Pi's auth.json in the kernel, and a read allow that can match it would override that deny";

/**
 * SRT's glob-to-regex translation (`*` and `?` stay in a segment, `**`
 * crosses them), matched case-insensitively so it errs toward a match on
 * a case-insensitive filesystem.
 */
function sandboxGlobRegex({ glob }: { readonly glob: string }): RegExp {
  const source = glob
    .replace(/[.^$+{}()|\\]/g, "\\$&")
    .replace(/\[([^\]]*?)$/g, "\\[$1")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, "(.*/)?")
    .replace(/\u0001/g, ".*");
  return new RegExp(`^${source}$`, "i");
}

/**
 * Whether `glob` matches `candidate` as spelled or, on darwin, with both
 * folded as the floor folds paths. Both are tried because folding can turn
 * one character into several, which `?` would then miss. Only the glob's
 * non-ASCII runs are folded: lowercasing an ASCII range such as `[A-_]`
 * would invert it. A class holding a non-ASCII character counts as `**`: it
 * can fold to several characters, and a range can include `/`.
 */
function sandboxGlobMatches({
  glob,
  candidate,
}: {
  readonly glob: string;
  readonly candidate: string;
}): boolean {
  if (sandboxGlobRegex({ glob }).test(candidate)) return true;
  if (process.platform !== "darwin") return false;
  const folded = glob
    .normalize("NFC")
    .replace(/\[[^\]]*[^ -~\]][^\]]*\]/g, "**")
    .replace(/[^ -~]+/g, (run) => floorComparablePath({ filePath: run }));
  return sandboxGlobRegex({ glob: folded }).test(
    floorComparablePath({ filePath: candidate }),
  );
}

/**
 * Whether a protected read allow could match one of `credentialFiles` (the
 * credential floor's denies, spelled and canonical). Unlike a Guard root,
 * a credential is one file, so a glob is matched against it rather than
 * judged by its prefix: `<dir>/auth.json*`, `<dir>/**` or `**\/auth.json`
 * match, while the shipped `**\/.env.example` does not. The glob is
 * tried as spelled and with its literal prefix canonicalized; a literal
 * reaches a file it equals. A prefix that cannot be canonicalized counts as
 * a match, so the allow fails closed.
 */
function readAllowMatchesCredential({
  expanded,
  cwd,
  credentialFiles,
}: {
  readonly expanded: CompiledPath["expanded"];
  readonly cwd: string;
  readonly credentialFiles: readonly string[];
}): boolean {
  if (credentialFiles.length === 0) return false;
  const resolved = path.resolve(cwd, expanded);
  const segments = resolved.split(path.sep);
  const wildcardAt = segments.findIndex((segment) =>
    sandboxGlobCharacters.test(segment),
  );
  const prefixEnd = wildcardAt === -1 ? segments.length : wildcardAt;
  const prefix = segments.slice(0, prefixEnd).join(path.sep) || path.sep;
  const rest = segments.slice(prefixEnd).join(path.sep);
  let canonicalPrefix: string;
  try {
    canonicalPrefix = canonicalPath({ filePath: prefix });
  } catch (error) {
    if (error instanceof PathResolutionError) return true;
    throw error;
  }
  const globs = [
    resolved,
    rest ? path.join(canonicalPrefix, rest) : canonicalPrefix,
  ];
  return globs.some((glob) =>
    credentialFiles.some((candidate) =>
      wildcardAt === -1
        ? isEqualOrUnder({ candidate: glob, root: candidate })
        : sandboxGlobMatches({ glob, candidate }),
    ),
  );
}

function emptyReport(): CoverageReport {
  return {
    uncoveredRestrictions: [],
    waivedRestrictions: [],
    untranslatedAllows: [],
    noKernelMeaning: [],
  };
}

function addUncovered(
  report: CoverageReport,
  pattern: string,
  source: string,
  reason: string,
): void {
  report.uncoveredRestrictions.push({ pattern, source, reason });
}

function addUntranslatedAllow(
  report: CoverageReport,
  pattern: string,
  source: string,
  reason: string,
): void {
  report.untranslatedAllows.push({ pattern, source, reason });
}

function isBashWriteRule(rule: WritePathRule): boolean {
  return !rule.contexts?.length || rule.contexts.includes("bash");
}

/** `roots` resolved, without repeats, in sorted order. */
export function normalizeRoots(roots: string[]): string[] {
  return [...new Set(roots.map((root) => path.resolve(root)))].sort();
}

function isWithin(candidate: string, root: string): boolean {
  // Darwin /var and /private/var name the same tree. Compare consistently so
  // an ASK/deny using one spelling cannot disappear beneath an aliased allow.
  if (process.platform === "darwin") {
    candidate = candidate.replace(/^\/var\//, "/private/var/");
    root = root.replace(/^\/var\//, "/private/var/");
  }
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate === root || candidate.startsWith(prefix);
}

/** Return the narrower representable root, or no intersection. */
function intersectRoot(left: string, right: string): string | undefined {
  if (isWithin(left, right)) return left;
  if (isWithin(right, left)) return right;
  return undefined;
}

function intersectWithScopes(
  writableRoots: string[],
  scopeRoots: string[] | undefined,
): string[] {
  if (scopeRoots === undefined) return writableRoots;
  return normalizeRoots(
    writableRoots.flatMap((writable) =>
      scopeRoots.flatMap((scope) => {
        const intersection = intersectRoot(writable, scope);
        return intersection === undefined ? [] : [intersection];
      }),
    ),
  );
}

function isWaived(pattern: string, waivers: readonly string[]): boolean {
  return waivers.includes(pattern);
}

function globMatchesPath(pattern: string, candidate: string): boolean {
  const expression = `^${pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*")}$`;
  return new RegExp(expression).test(candidate);
}

function literalCharacterCount(pattern: string): number {
  return pattern.replace(/[?*\[\]]/g, "").length;
}

function hasUnrepresentableProtectedPrecedence(
  rules: ReadonlyArray<
    NonNullable<ProfilePolicy["protectedPathRules"]>[number]
  >,
): boolean {
  return rules.some(
    (deny) =>
      deny.decision === "deny" &&
      rules.some(
        (allow) =>
          allow.decision === "allow" &&
          literalCharacterCount(deny.pattern) >
            literalCharacterCount(allow.pattern) &&
          globMatchesPath(allow.pattern, deny.pattern),
      ),
  );
}

function sandboxConfig(
  value: ProfilePolicy["sandbox"],
): SandboxConfig | undefined {
  return typeof value === "object" && value !== null ? value : undefined;
}

/**
 * Compile only policy facts that have a filesystem meaning for Bash. Any
 * unrepresentable deny/ask is a fail-closed coverage gap; an unrepresentable
 * allow remains denied by the kernel and is reported as a compatibility cost.
 */
export function translatePolicy({
  policy,
  profileName,
  workingDirectory,
  home,
  guardPaths,
  subagentScopes = [],
}: {
  readonly policy: ProfilePolicy;
  readonly profileName: string;
  /** The directory Bash runs in, which relative patterns resolve against. */
  readonly workingDirectory: string;
  /** The session's home `~` expands to. */
  readonly home: RuntimeInputs["home"];
  /** Guard's own paths: protected read allows that reach them are skipped. */
  readonly guardPaths: RuntimeInputs["guardPaths"];
  readonly subagentScopes?: readonly Rule[];
}): SandboxTranslationResult {
  const sandbox = sandboxConfig(policy.sandbox);
  const report = emptyReport();
  if (!sandbox) {
    return {
      kind: "unavailable",
      reason: "sandbox is disabled for this profile",
      report,
    };
  }

  const cwd = path.resolve(workingDirectory);
  const protectedRules = policy.protectedPathRules ?? [];
  if (hasUnrepresentableProtectedPrecedence(protectedRules)) {
    report.uncoveredRestrictions.push({
      pattern: "protectedPathRules",
      source: "protected",
      reason:
        "a more-specific protected deny falls within a protected allow exception, which the runtime cannot represent safely",
    });
    return {
      kind: "unavailable",
      reason: `sandbox policy for '${profileName}' contains protected-path precedence the backend cannot enforce exactly`,
      report,
    };
  }
  const readDenyRoots: string[] = [];
  const readAllowRoots: string[] = [];
  const writeAllowRoots: string[] = [];
  const writeDenyRoots: string[] = [];
  const parentBoundaryDenyRoots: string[] = [];
  const writeAsks: { rule: WritePathRule; roots: string[] }[] = [];
  const extraWriteRoots: string[] = [];
  const readRules: SandboxPathRule[] = [];
  const writeRules: SandboxPathRule[] = [];
  let missingRestriction = false;

  // readPaths gates dedicated tools and proven Bash operands at the permission
  // boundary, but does not constrain arbitrary subprocess reads in the kernel.
  if ((policy.readPaths?.length ?? 0) > 0) {
    report.noKernelMeaning.push({
      pattern: "readPaths",
      source: "profile",
      reason:
        "ordinary readPaths gate dedicated tools and proven Bash operands, not arbitrary subprocess reads; kernel read restrictions derive from protected paths",
    });
  }

  const credentialFiles = protectedRules
    .filter((rule) => isCredentialFloorRule({ rule }))
    .map(({ pattern }) => pattern);
  // The credential floor is absolute (F11): no waiver lifts it. The loader
  // rejects one that names a known credential; this also covers the agent
  // directories a client reports.
  const waivers = sandbox.kernelUnenforcedProtectedPaths ?? [];
  for (const pattern of waivers)
    if (credentialFiles.includes(pattern))
      report.noKernelMeaning.push({
        pattern,
        source: "sandbox",
        reason: `waiver ignored: ${credentialWaiverReason}`,
      });
  for (const rule of protectedRules) {
    if (
      rule.decision === "deny" &&
      !credentialFiles.includes(rule.pattern) &&
      isWaived(rule.pattern, waivers)
    ) {
      report.waivedRestrictions.push({
        pattern: rule.pattern,
        source: "protected",
      });
      continue;
    }

    const compiled = compilePath({ pattern: rule.pattern, cwd, home });
    if (!isCompiledPath(compiled)) {
      if (rule.decision === "allow") {
        addUntranslatedAllow(
          report,
          rule.pattern,
          "protected",
          compiled.reason,
        );
      } else {
        addUncovered(report, rule.pattern, "protected", compiled.reason);
        missingRestriction = true;
      }
      continue;
    }

    if (rule.decision === "deny") {
      readDenyRoots.push(...compiled.roots);
      writeDenyRoots.push(...compiled.roots);
      readRules.push({
        pattern: rule.pattern,
        decision: "deny",
        context: "any",
        source: "protected",
        guidance: rule.guidance,
      });
      writeRules.push({
        pattern: rule.pattern,
        decision: "deny",
        context: "any",
        source: "protected",
        guidance: rule.guidance,
      });
    } else if (rule.decision === "allow") {
      if (
        readAllowReachesGuardRoot({
          expanded: compiled.expanded,
          cwd,
          guardPaths,
        })
      ) {
        addUntranslatedAllow(
          report,
          rule.pattern,
          "protected",
          guardFloorReadAllowReason,
        );
        continue;
      }
      if (
        readAllowMatchesCredential({
          expanded: compiled.expanded,
          cwd,
          credentialFiles,
        })
      ) {
        addUntranslatedAllow(
          report,
          rule.pattern,
          "protected",
          credentialFloorReadAllowReason,
        );
        continue;
      }
      // SRT's read allow exceptions take precedence over deny. A protected
      // allow never grants write access; ordinary Bash write rules must do so.
      readAllowRoots.push(...compiled.roots);
      readRules.push({
        pattern: rule.pattern,
        decision: "allow",
        context: "any",
        source: "protected",
        guidance: rule.guidance,
      });
    }
  }

  for (const rule of policy.writePaths ?? []) {
    if (!isBashWriteRule(rule)) continue;
    const compiled = compilePath({ pattern: rule.pattern, cwd, home });
    if (!isCompiledPath(compiled)) {
      if (rule.decision === "allow") {
        addUntranslatedAllow(report, rule.pattern, "profile", compiled.reason);
      } else {
        addUncovered(report, rule.pattern, "profile", compiled.reason);
        missingRestriction = true;
      }
      continue;
    }

    if (rule.decision === "allow") {
      writeAllowRoots.push(...compiled.roots);
    } else if (rule.decision === "ask") {
      // Resolve asks separately: configured extra roots can preauthorize an
      // entire ask region, but must never remove an explicit deny.
      writeAsks.push({ rule, roots: compiled.roots });
      continue;
    } else if (rule.pattern === ".." || rule.pattern === "../**") {
      // These gate patterns refer outside startup CWD, not to its contents.
      // Keep their provenance when a deny-asks transform changes the decision.
      parentBoundaryDenyRoots.push(...compiled.roots);
    } else {
      writeDenyRoots.push(...compiled.roots);
    }
    writeRules.push({
      pattern: rule.pattern,
      decision: rule.decision === "allow" ? "allow" : "deny",
      context: rule.contexts?.includes("bash") ? "bash" : "any",
      source: "profile",
      guidance: rule.guidance,
    });
  }

  for (const pattern of sandbox.extraWritePaths ?? []) {
    const compiled = compilePath({ pattern, cwd, home });
    if (!isCompiledPath(compiled)) {
      addUntranslatedAllow(report, pattern, "sandbox", compiled.reason);
    } else {
      writeAllowRoots.push(...compiled.roots);
      extraWriteRoots.push(...compiled.roots);
      writeRules.push({
        pattern,
        decision: "allow",
        context: "any",
        source: "sandbox",
      });
    }
  }
  for (const pattern of sandbox.extraDenyReadPaths ?? []) {
    const compiled = compilePath({ pattern, cwd, home });
    if (!isCompiledPath(compiled)) {
      addUncovered(report, pattern, "sandbox", compiled.reason);
      missingRestriction = true;
    } else {
      readDenyRoots.push(...compiled.roots);
      readRules.push({
        pattern,
        decision: "deny",
        context: "any",
        source: "sandbox",
      });
    }
  }
  for (const pattern of sandbox.extraDenyWritePaths ?? []) {
    const compiled = compilePath({ pattern, cwd, home });
    if (!isCompiledPath(compiled)) {
      addUncovered(report, pattern, "sandbox", compiled.reason);
      missingRestriction = true;
    } else {
      writeDenyRoots.push(...compiled.roots);
      writeRules.push({
        pattern,
        decision: "deny",
        context: "any",
        source: "sandbox",
      });
    }
  }

  const askDenyRoots: string[] = [];
  for (const { rule, roots } of writeAsks) {
    // Only literal containment proves coverage. In particular, a narrow extra
    // root must not erase a parent ask and expose other policy-allowed paths.
    const preauthorized = roots.every(
      (ask) =>
        !sandboxGlobCharacters.test(ask) &&
        extraWriteRoots.some(
          (extra) => !sandboxGlobCharacters.test(extra) && isWithin(ask, extra),
        ),
    );
    if (preauthorized) {
      report.waivedRestrictions.push({
        pattern: rule.pattern,
        source: "profile",
        reason:
          "Bash ask region fully preauthorized by configured sandbox.extraWritePaths; the ordinary permission gate is unchanged",
      });
    } else {
      askDenyRoots.push(...roots);
      writeRules.push({
        pattern: rule.pattern,
        decision: "deny",
        context: rule.contexts?.includes("bash") ? "bash" : "any",
        source: "profile",
        guidance: rule.guidance,
      });
    }
  }

  const scopeRoots: string[] | undefined =
    subagentScopes.length === 0 ? undefined : [];
  if (scopeRoots) {
    for (const rule of subagentScopes) {
      if (rule.decision !== "allow") continue;
      const compiled = compilePath({ pattern: rule.pattern, cwd, home });
      if (!isCompiledPath(compiled)) {
        addUncovered(report, rule.pattern, "subagent", compiled.reason);
        missingRestriction = true;
      } else {
        scopeRoots.push(...compiled.roots);
      }
    }
  }

  if (missingRestriction) {
    return {
      kind: "unavailable",
      reason: `sandbox policy for '${profileName}' contains restrictions the portable backend cannot enforce exactly`,
      report,
    };
  }

  const writable = intersectWithScopes(
    normalizeRoots(writeAllowRoots),
    scopeRoots && normalizeRoots(scopeRoots),
  );
  // Relative parent-boundary denies must not close startup CWD. Clip them to
  // opened roots outside it. A wider grant containing CWD cannot be subtracted
  // safely, so it retains the tighter deny and is reported below.
  const parentBoundaryDenies = parentBoundaryDenyRoots.flatMap((deny) =>
    writable.flatMap((allow) => {
      if (isWithin(allow, cwd)) return [];
      const overlap = intersectRoot(deny, allow);
      return overlap === undefined ? [] : [overlap];
    }),
  );
  // Ordinary parent asks must not close the startup workspace either. Retain
  // them only inside an opened root; other explicit denies also constrain
  // descendant grants. SRT denies always take precedence over allows.
  const relevantAsks = askDenyRoots.filter((ask) =>
    writable.some((allow) => isWithin(ask, allow)),
  );
  const effectiveWriteDenies = normalizeRoots([
    ...writeDenyRoots,
    ...parentBoundaryDenies,
    ...relevantAsks,
  ]).filter((deny) => {
    const overlapsOpenedRoot = writable.some(
      (allow) => isWithin(deny, allow) || isWithin(allow, deny),
    );
    if (!overlapsOpenedRoot) return false;
    for (const allow of writable.filter((allow) => isWithin(allow, deny))) {
      addUntranslatedAllow(
        report,
        allow,
        "profile",
        `SRT deny precedence cannot reopen '${allow}' beneath denied '${deny}'`,
      );
    }
    return true;
  });

  const spec: SandboxSpec = {
    profile: profileName,
    network: sandbox.network,
    allowLocalBinding: sandbox.allowLocalBinding ?? false,
    allowAppleEvents: sandbox.allowAppleEvents ?? false,
    filesystem: {
      startupCwd: cwd,
      readAllowRoots: normalizeRoots(readAllowRoots),
      readDenyRoots: normalizeRoots(readDenyRoots),
      writeAllowRoots: writable,
      writeDenyRoots: effectiveWriteDenies,
      scopeRoots: scopeRoots ? normalizeRoots(scopeRoots) : [],
    },
    readRules,
    writeRules,
  };
  // The compile-time check that a translated spec is the policy half of an
  // ExecSpec run: execSpecFor takes it as-is.
  return { kind: "active", report, spec: spec satisfies ExecPolicy };
}
