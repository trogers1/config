import { existsSync, statSync } from "node:fs";
import path from "node:path";
import {
  parse,
  type CaseItem,
  type Command,
  type CommandExpansionPart,
  type CompoundList,
  type Node,
  type ProcessSubstitutionPart,
  type Script,
  type Statement,
  type Word,
  type WordPart,
} from "unbash";
import type {
  Decision,
  DurableDecision,
  PathContext,
  PathRule,
  ProfilePolicy,
  ProtectedPathRule,
  ReadPathRule,
  Rule,
} from "../policyHelpers";
import {
  pathRuleSpecificity,
  rankMatchingRules,
  type RankedItem,
} from "../ruleSpecificity";
import {
  canonicalPath,
  expandHome,
  guardRoots,
  isEqualOrUnder,
  isHomeRelative,
  joinUnnormalized,
  namesOtherHome,
  PathResolutionError,
} from "../canonicalPath";
import { pnpmStoreProtectedRules } from "../dependencyCaches";
import type { RuntimeInputs } from "../runtimeInputs";
import { decisionStrictness, hasReadPathContext } from "../policyHelpers";
import {
  classifyCommandTokens,
  isRipgrepCommand,
  ripgrepSearchRoots,
} from "./classify";
import { hasShellWildcard, hasUnquotedWildcard, isDynamicWord } from "./parse";

export type PolicyDecision = {
  decision: Decision;
  rule?: PathRule;
};

type PathPolicyTrace = {
  protectedMatches: Array<RankedItem<ProtectedPathRule>>;
  pathMatches: Array<RankedItem<PathRule>>;
};

export type PathPolicyDecision = PolicyDecision & {
  matchPath: string;
  /** The path whose decision won: the spelling, or what it reaches. */
  decidedPath: string;
  /**
   * What the spelling reaches through links, shown to the user whenever it
   * differs, since a saved rule is resolved through them too. The
   * spelling itself when Guard did not resolve it (a deny decided first,
   * or an unresolvable path).
   */
  reachedPath: string;
  trace?: PathPolicyTrace;
};

export type BashPathReferenceTrace = PathPolicyTrace & {
  path: string;
  /** What `path` reaches through links, when that differs from it. */
  reachedPath?: string;
  matchPath: string;
  /** The ordinary collection used by enforcement for this reference. */
  kind: "read" | "write";
  context: PathContext;
  /** Effective ordinary decision after specificity and context filtering. */
  decision: Decision;
};

export type BashPathReferenceAnalysis = {
  decision?: DecisionWithPath;
  trace?: BashPathReferenceTrace;
  /** Every concrete reference encountered, in shell encounter order. */
  traces: readonly BashPathReferenceTrace[];
  /** ASK reasons that cannot be represented by a concrete path rule. */
  nonAuthorableAsks: readonly string[];
};

type CwdState = {
  cwd: string;
  known: boolean;
};

type DecisionWithPath = PolicyDecision & { path: string; matchPath: string };

type PathToken = ReturnType<typeof classifyCommandTokens>[number];

type BashPathTraceSink = {
  first?: BashPathReferenceTrace;
  blocking?: BashPathReferenceTrace;
  traces: BashPathReferenceTrace[];
  nonAuthorableAsks: string[];
  /** Every ripgrep call reached, when the caller collects them. */
  searches?: RipgrepSearch[];
  /** Every simple command reached, when the caller collects them. */
  commands?: CommandLocation[];
};

/**
 * A simple command the analysis reached, and the cwd it starts in: the
 * directory a Bash rule's `cwd` is matched against.
 */
export type CommandLocation = {
  /** The command's offset in the analyzed command text. */
  readonly pos: number;
  readonly state: CwdState;
};

/** A ripgrep call the analysis reached, and the cwd it starts in. */
export type RipgrepSearch = {
  /** The call's offsets in the analyzed command text. */
  readonly pos: number;
  readonly end: number;
  readonly state: CwdState;
  /** See `ripgrepSearchRoots`. */
  readonly roots: readonly string[] | undefined;
};

function recordBashPathTrace(
  sink: BashPathTraceSink | undefined,
  trace: BashPathReferenceTrace,
  decision: Decision,
): void {
  if (!sink) return;
  sink.traces.push(trace);
  if (!sink.first) sink.first = trace;
  if (decision !== "allow" && !sink.blocking) sink.blocking = trace;
}

function pathTraceFromDecision(
  decision: PolicyDecision & {
    readonly trace?: PathPolicyTrace;
    readonly reachedPath?: string;
  },
  path: string,
  matchPath: string,
  context: PathContext,
  kind: "read" | "write" = context === "bash" ||
  context === "write" ||
  context === "edit"
    ? "write"
    : "read",
): BashPathReferenceTrace {
  return {
    path,
    matchPath,
    kind,
    context,
    decision: decision.decision,
    protectedMatches: decision.trace?.protectedMatches ?? [],
    pathMatches: decision.trace?.pathMatches ?? [],
    ...(decision.reachedPath === undefined || decision.reachedPath === path
      ? {}
      : { reachedPath: decision.reachedPath }),
  };
}

/** What a Bash path analysis is asked about, and the state it reads. */
type BashPathReferenceRequest = {
  readonly pathState: PathPolicyState;
  readonly commandSegments: readonly string[];
  readonly startupCwd: string;
  readonly cwd: string;
  readonly activePolicy: ProfilePolicy;
  readonly protectedPathRules?: readonly ProtectedPathRule[];
  readonly stopOnAsk?: boolean;
};

export function analyzeBashPathReferences({
  pathState,
  commandSegments,
  startupCwd,
  cwd,
  activePolicy,
  protectedPathRules = [],
  stopOnAsk = true,
}: BashPathReferenceRequest): BashPathReferenceAnalysis {
  let state: CwdState = { cwd, known: true };
  const traceSink: BashPathTraceSink = { traces: [], nonAuthorableAsks: [] };

  for (const segment of commandSegments) {
    const script = parse(segment);
    const result = analyzeScript(
      pathState,
      script,
      state,
      startupCwd,
      activePolicy,
      protectedPathRules,
      stopOnAsk,
      traceSink,
    );
    state = result.state;
    if (result.decision) {
      return {
        decision: result.decision,
        trace: result.trace ?? traceSink.blocking ?? traceSink.first,
        traces: traceSink.traces,
        nonAuthorableAsks: traceSink.nonAuthorableAsks,
      };
    }
  }

  return {
    trace: traceSink.blocking ?? traceSink.first,
    traces: traceSink.traces,
    nonAuthorableAsks: traceSink.nonAuthorableAsks,
  };
}

export function decideBashPathReferences(
  request: BashPathReferenceRequest,
): DecisionWithPath | undefined {
  return analyzeBashPathReferences(request).decision;
}

/** Evaluate only the always-first protected-path stage for Bash operands. */
export function decideProtectedBashPathReferences({
  pathState,
  commandSegments,
  startupCwd,
  cwd,
  protectedPathRules,
}: Omit<
  BashPathReferenceRequest,
  "activePolicy" | "stopOnAsk" | "protectedPathRules"
> & {
  readonly protectedPathRules: readonly ProtectedPathRule[];
}): DecisionWithPath | undefined {
  const decision = decideBashPathReferences({
    pathState,
    commandSegments,
    startupCwd,
    cwd,
    activePolicy: ruleFreePolicy,
    protectedPathRules,
    stopOnAsk: false,
  });
  return decision?.decision === "deny" ? decision : undefined;
}

/** A policy with no path or tool rules, for analyses of one stage. */
const ruleFreePolicy: ProfilePolicy = {
  tools: {},
  readPaths: [],
  writePaths: [],
};

/**
 * Every ripgrep call in `command` the Bash analysis reaches, with the cwd
 * the analysis tracks for it (the same `cd` modeling the gate uses). A call
 * the analysis does not reach is missing: one after an operand the gate
 * denies for any policy (an unresolvable path), so its command is denied.
 */
export function ripgrepSearches({
  pathState,
  command,
  startupCwd,
  cwd,
}: {
  readonly pathState: PathPolicyState;
  readonly command: string;
  readonly startupCwd: string;
  readonly cwd: string;
}): readonly RipgrepSearch[] {
  const searches: RipgrepSearch[] = [];
  analyzeScript(
    pathState,
    parse(command),
    { cwd, known: true },
    startupCwd,
    ruleFreePolicy,
    [],
    false,
    { traces: [], nonAuthorableAsks: [], searches },
  );
  return searches;
}

/**
 * Every simple command in `command` the Bash analysis reaches, with the cwd
 * it starts in, through the same `cd` modeling `ripgrepSearches` uses. A
 * command the analysis does not reach is missing; callers treat its cwd as
 * unknown.
 */
export function commandLocations({
  pathState,
  command,
  startupCwd,
  cwd,
}: {
  readonly pathState: PathPolicyState;
  readonly command: string;
  readonly startupCwd: string;
  readonly cwd: string;
}): readonly CommandLocation[] {
  const commands: CommandLocation[] = [];
  analyzeScript(
    pathState,
    parse(command),
    { cwd, known: true },
    startupCwd,
    ruleFreePolicy,
    [],
    false,
    { traces: [], nonAuthorableAsks: [], commands },
  );
  return commands;
}

/**
 * Whether path pattern `pattern` covers directory `directory`, as a path
 * rule with `decision` would match it: on the spelled path and on the path
 * it reaches through links. An allow must cover both, matched with its
 * load-time resolution, so a link cannot carry an allow somewhere else; a
 * deny or ask covers either, so a link only makes it cover more. A pattern
 * or directory Guard cannot resolve covers nothing for an allow and
 * everything for a deny or ask (fail closed).
 */
export function pathPatternCovers({
  pathState,
  pattern,
  decision,
  directory,
  startupCwd,
}: {
  readonly pathState: PathPolicyState;
  readonly pattern: string;
  readonly decision: Decision;
  readonly directory: string;
  readonly startupCwd: string;
}): boolean {
  if (!path.isAbsolute(directory))
    throw new Error(`Directory must be absolute: ${directory}`);
  const rule = { pattern, decision };
  const spelled =
    rankPathRules(pathState, directory, startupCwd, [rule]).length > 0;
  let reached: boolean;
  try {
    const canonical = canonicalRules({
      pathState,
      rules: [rule],
      resolveAllows: true,
    });
    if (canonical.unresolvableAllows.length > 0) return false;
    const startupDirectory = startupAnchor({ pathState, startupCwd });
    if ("error" in startupDirectory) throw startupDirectory.error;
    reached =
      rankPathRules(
        pathState,
        canonicalPath({ filePath: directory }),
        startupDirectory.resolved,
        canonical.matching,
      ).length > 0;
  } catch (error) {
    if (
      error instanceof RuleResolutionError ||
      error instanceof PathResolutionError
    )
      return decision !== "allow";
    throw error;
  }
  return decision === "allow" ? spelled && reached : spelled || reached;
}

/**
 * Why a ripgrep search cannot be given its protected-path exclusions: a
 * root spelled so its reported paths cannot be predicted, or a protected
 * rule Guard cannot resolve (with the gate's guidance for it).
 */
export class SearchExclusionError extends Error {
  constructor({
    reason,
    cause,
  }: {
    readonly reason: string;
    readonly cause?: Error;
  }) {
    super(reason, { cause });
    this.name = "SearchExclusionError";
  }
}

/** Why a search path that does not exist yet is refused. */
export function missingSearchRootReason({
  root,
}: {
  readonly root: string;
}): string {
  return `Guard cannot place protected-path exclusions under the ripgrep search path ${JSON.stringify(root)}: it does not exist when Guard checks the command, so how ripgrep will report paths under it is unknown. Create it in a separate command first, then search it.`;
}

/** Why a search whose tracked cwd is not a directory is refused. */
export function searchCwdReason({ cwd }: { readonly cwd: string }): string {
  return `Guard cannot place protected-path exclusions in a ripgrep search run from ${JSON.stringify(cwd)}: it is not a directory when Guard checks the command, so the \`cd\` before the search would fail and leave ripgrep somewhere else. Change into an existing directory first.`;
}

/** Why a search root spelled with `.`, `..` or `//` segments is refused. */
export function searchRootSpellingReason({
  root,
  plain,
}: {
  readonly root: string;
  /** The same directory spelled plainly. */
  readonly plain: string;
}): string {
  return `Guard cannot place protected-path exclusions under the ripgrep search path ${JSON.stringify(root)}: ripgrep matches globs against the path as spelled, and this spelling has '.', '..' or repeated '/' segments. Spell it plainly, for example ${JSON.stringify(plain)}.`;
}

/**
 * The globs, without their `!`, that exclude what protected denies cover
 * from a ripgrep search. ripgrep matches a glob against each file's path as
 * it reports it: the search root as spelled (one leading `./` dropped)
 * joined with the file's place under it, made relative when an absolute
 * root lies under ripgrep's real working directory. A glob containing `/`
 * is anchored to the start of that path, so an absolute or startup-relative
 * rule matches nothing as written.
 *
 * Each rule is applied under every root: every variant the gate matches it
 * with (its written and resolved prefixes, `canonicalRule`), against both
 * the root's spelled and reached directory, becomes the rest of the
 * pattern below that directory, prefixed with how ripgrep spells the root.
 * Rules starting with `**` match anywhere and are kept as written, and every
 * anchored rule is also kept as `**` followed by its absolute pattern, which
 * matches wherever ripgrep reports absolute paths. With an unknown cwd or
 * root only those two forms apply; the gate asks for such a search.
 *
 * Path text is escaped for ripgrep's glob syntax: a root and the
 * directories it is reached through entirely, a rule's pattern except its
 * `*` and `?`, the only wildcards Guard matches rules with.
 *
 * Throws SearchExclusionError for a cwd that is not a directory (its `cd`
 * would fail), for a root that does not exist or is not spelled plainly, for a protected rule Guard cannot resolve, and for a
 * startup directory or root Guard cannot resolve (with the gate's
 * guidance). Roots naming another user's home (`~name`) get only the
 * root-independent forms; the gate asks for them. Known limit: with
 * `--follow`, a protected directory reached through a link inside the
 * searched tree is spelled through the link and not excluded.
 */
export function protectedSearchGlobs({
  pathState,
  roots,
  cwd,
  searchCwd,
  startupCwd,
  protectedPathRules,
}: {
  readonly pathState: PathPolicyState;
  /** The search's operands as the shell passes them (`ripgrepSearchRoots`); undefined when unknown. */
  readonly roots: readonly string[] | undefined;
  /** Where relative roots are resolved from; undefined when unknown. */
  readonly cwd: string | undefined;
  /** ripgrep's own working directory; undefined when unknown. */
  readonly searchCwd: string | undefined;
  readonly startupCwd: string;
  readonly protectedPathRules: readonly ProtectedPathRule[];
}): readonly string[] {
  try {
    return protectedSearchGlobsOrThrow({
      pathState,
      roots,
      cwd,
      searchCwd,
      startupCwd,
      protectedPathRules,
    });
  } catch (error) {
    if (error instanceof RuleResolutionError)
      throw new SearchExclusionError({
        reason: unresolvableRuleGuidance({
          rule: error.rule,
          error: error.resolution,
        }),
        cause: error,
      });
    if (error instanceof PathResolutionError)
      throw new SearchExclusionError({
        reason: unresolvablePathGuidance({ error }),
        cause: error,
      });
    throw error;
  }
}

function protectedSearchGlobsOrThrow({
  pathState,
  roots,
  cwd,
  searchCwd,
  startupCwd,
  protectedPathRules,
}: Parameters<typeof protectedSearchGlobs>[0]): readonly string[] {
  const denies = protectedPathRules.filter((rule) => rule.decision === "deny");
  const patterns = [
    ...new Set(
      canonicalRules({
        pathState,
        rules: denies,
        resolveAllows: false,
      }).matching.map((rule) => rulePattern({ pathState, rule })),
    ),
  ];
  // Relative rules name places under the startup directory, spelled and
  // as it led at load; the gate denies when that cannot be resolved.
  const startup = startupAnchor({ pathState, startupCwd });
  if ("error" in startup) throw startup.error;
  const startupDirectories = [
    ...new Set([path.resolve(startupCwd), startup.resolved]),
  ];
  // Each anchored rule as the directory it is joined under (literal) and
  // its pattern below that directory.
  const anchored = patterns
    .filter((pattern) => !isUnanchoredPattern({ pattern }))
    .flatMap((pattern) =>
      pattern.startsWith("/")
        ? [{ directory: "", pattern }]
        : startupDirectories.map((directory) => ({ directory, pattern })),
    );
  // A failed `cd` leaves the shell where it was, not where Guard tracks it.
  if (
    cwd !== undefined &&
    !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
  )
    throw new SearchExclusionError({ reason: searchCwdReason({ cwd }) });
  const rootGlobs =
    roots === undefined || cwd === undefined || searchCwd === undefined
      ? []
      : roots
          .filter((root) => !namesOtherHome({ value: root }))
          .flatMap((root) =>
            searchRootGlobs({ pathState, root, cwd, searchCwd, anchored }),
          );
  return [
    ...new Set([
      ...patterns
        .filter((pattern) => isUnanchoredPattern({ pattern }))
        .map((pattern) => escapeRuleGlob({ pattern })),
      ...anchored.map(
        ({ directory, pattern }) =>
          `**${escapeGlobLiteral({ text: directory })}${escapeRuleGlob({ pattern: directory === "" ? pattern : `/${pattern}` })}`,
      ),
      ...rootGlobs,
    ]),
  ];
}

/** A pattern ripgrep matches at any depth as written. */
function isUnanchoredPattern({
  pattern,
}: {
  readonly pattern: string;
}): boolean {
  return pattern === "**" || pattern.startsWith("**/");
}

/** ripgrep's glob syntax characters, escaped in literal path text. */
const globSyntax = /[\\[\]{},*?]/g;
/** The same, less the wildcards Guard's own rule patterns use. */
const ruleGlobSyntax = /[\\[\]{},]/g;

/** `text` as a glob matching only itself. */
function escapeGlobLiteral({ text }: { readonly text: string }): string {
  return text.replace(globSyntax, (char) => `\\${char}`);
}

/** A rule pattern as a ripgrep glob: its `*` and `?` stay wildcards. */
function escapeRuleGlob({ pattern }: { readonly pattern: string }): string {
  return pattern.replace(ruleGlobSyntax, (char) => `\\${char}`);
}

/** The globs placing each anchored pattern under one search root. */
function searchRootGlobs({
  pathState,
  root,
  cwd,
  searchCwd,
  anchored,
}: {
  readonly pathState: PathPolicyState;
  readonly root: string;
  readonly cwd: string;
  readonly searchCwd: string;
  readonly anchored: readonly {
    readonly directory: string;
    readonly pattern: string;
  }[];
}): readonly string[] {
  const value = expandSessionHome({ pathState, value: root });
  const location = joinUnnormalized({ base: path.resolve(cwd), value });
  // How ripgrep will report a root created later in the command is unknown.
  if (!existsSync(location))
    throw new SearchExclusionError({
      reason: missingSearchRootReason({ root }),
    });
  const prefixes = searchPathPrefixes({ root, value, searchCwd });
  const directories = new Set([
    path.resolve(location),
    canonicalPath({ filePath: location }),
  ]);
  const rests = new Set(
    anchored.flatMap(({ directory: base, pattern }) =>
      [...directories].flatMap((directory) =>
        patternBelow({
          pattern: [
            ...pathSegments({ value: base }).map((segment) => ({
              segment,
              literal: true,
            })),
            ...pathSegments({ value: pattern }).map((segment) => ({
              segment,
              literal: false,
            })),
          ],
          directory: pathSegments({ value: directory }),
        }),
      ),
    ),
  );
  return prefixes.flatMap((prefix) =>
    [...rests].map((rest) => (prefix === "" ? rest : `${prefix}/${rest}`)),
  );
}

/**
 * How ripgrep spells paths under a root, as glob prefixes: an absolute
 * root as itself after `**` (a glob's leading `/` only anchors it), and
 * also relative to ripgrep's real working directory when it lies under it,
 * since ripgrep strips that directory before matching; a relative root as
 * spelled, less one leading `./`.
 */
function searchPathPrefixes({
  root,
  value,
  searchCwd,
}: {
  readonly root: string;
  /** `root` with `~` expanded. */
  readonly value: string;
  readonly searchCwd: string;
}): readonly string[] {
  // ripgrep drops one trailing `/` of a root; more stay in what it reports.
  const spelled = value === "/" ? value : value.replace(/\/$/, "");
  if (path.isAbsolute(spelled)) {
    requirePlainSpelling({ root, spelled });
    const realCwd = canonicalPath({ filePath: searchCwd });
    const relative =
      spelled === realCwd
        ? ""
        : spelled.startsWith(`${realCwd}/`)
          ? spelled.slice(realCwd.length + 1)
          : undefined;
    return [
      `**${escapeGlobLiteral({ text: spelled === "/" ? "" : spelled })}`,
      ...(relative === undefined
        ? []
        : [escapeGlobLiteral({ text: relative })]),
    ];
  }
  // ripgrep joins a root and what lies under it with one `/` unless the
  // root already ends with one, then drops one leading `./` to match.
  const joined = `${spelled}/`.replace(/^\.\//, "");
  if (joined === "") return [""];
  // `./` and `.//dir` keep a leading `/` once their `./` is dropped.
  if (path.isAbsolute(joined))
    throw new SearchExclusionError({
      reason: searchRootSpellingReason({
        root,
        plain: plainSpelling({ spelled }),
      }),
    });
  const relative = joined.slice(0, -1);
  requirePlainSpelling({ root, spelled: relative });
  return [escapeGlobLiteral({ text: relative })];
}

/** `spelled` without `.`, `..` or repeated or trailing `/` segments. */
function plainSpelling({ spelled }: { readonly spelled: string }): string {
  return path.posix.normalize(spelled).replace(/(.)\/+$/, "$1");
}

/** Throws SearchExclusionError unless `spelled` is in normal form. */
function requirePlainSpelling({
  root,
  spelled,
}: {
  readonly root: string;
  readonly spelled: string;
}): void {
  const plain = plainSpelling({ spelled });
  if (plain !== spelled)
    throw new SearchExclusionError({
      reason: searchRootSpellingReason({ root, plain }),
    });
}

function pathSegments({ value }: { readonly value: string }): string[] {
  return value.split("/").filter((segment) => segment !== "");
}

/** One segment of an anchored rule: literal directory text or pattern. */
type RuleSegment = { readonly segment: string; readonly literal: boolean };

/**
 * The rest of `pattern` below `directory`, as the ripgrep globs matching
 * what lies under it: each way the pattern's leading segments can match the
 * directory's (a `**` matches any number of them). Empty when the pattern
 * matches nothing below it.
 */
function patternBelow({
  pattern,
  directory,
}: {
  readonly pattern: readonly RuleSegment[];
  readonly directory: readonly string[];
}): readonly string[] {
  const [first, ...rest] = pattern;
  if (directory.length === 0)
    return pattern.length === 0
      ? []
      : [
          pattern
            .map(({ segment, literal }) =>
              literal
                ? escapeGlobLiteral({ text: segment })
                : escapeRuleGlob({ pattern: segment }),
            )
            .join("/"),
        ];
  if (first === undefined) return [];
  if (!first.literal && first.segment === "**")
    return [
      ...patternBelow({ pattern, directory: directory.slice(1) }),
      ...patternBelow({ pattern: rest, directory }),
    ];
  const matches = first.literal
    ? first.segment === directory[0]
    : matchesGlobPattern(first.segment, directory[0]);
  return matches
    ? patternBelow({ pattern: rest, directory: directory.slice(1) })
    : [];
}

/** The explanation a protected-path deny gives when its rule has none. */
export const protectedPathDefaultExplanation =
  "This path is protected from disclosure and mutation by the active profile.";
const protectedPathSuggestedAlternatives =
  "Suggested alternatives:\n- Use an explicitly approved file instead\n- Ask the user for a redacted or safe-to-share value";

/**
 * Guidance for a protected-path deny. Omitted guidance uses the default
 * explanation; blank authored guidance contributes only the suggestions.
 */
export function protectedPathGuidance({
  authoredGuidance,
}: {
  readonly authoredGuidance: string | undefined;
}): string {
  const explanation = authoredGuidance ?? protectedPathDefaultExplanation;
  return explanation.trim()
    ? `${explanation}\n\n${protectedPathSuggestedAlternatives}`
    : protectedPathSuggestedAlternatives;
}

const resolutionAdvice = {
  loop: "- A symbolic link on this path loops or cannot be followed; repair or remove it, or name its target directly",
  access:
    "- A directory on this path cannot be searched; ask the user to fix its permissions, or use a path Guard can read",
  wildcard:
    "- Name the directory before '..' instead of matching it with a wildcard",
  other: "- Check that the path and every directory on it can be read",
} as const satisfies Record<PathResolutionError["reason"], string>;

/** Guidance for a request whose filesystem target could not be determined. */
export function unresolvablePathGuidance({
  error,
}: {
  readonly error: PathResolutionError;
}): string {
  return `Guard could not determine where this path leads, so the request is denied. ${error.message}\n\nSuggested alternatives:\n${resolutionAdvice[error.reason]}\n- Ask the user for the file's contents or a safe path`;
}

/**
 * Guidance when a rule's own pattern cannot be resolved. Every request the
 * spelling does not already deny is denied until the profile or the
 * directory is fixed, since Guard cannot tell what the rule covers.
 */
export function unresolvableRuleGuidance({
  rule,
  error,
}: {
  readonly rule: { readonly pattern: string };
  readonly error: PathResolutionError;
}): string {
  return `The active profile's path rule '${rule.pattern}' cannot be resolved, so Guard denies path requests until it is fixed. ${error.message}\n\nSuggested alternatives:\n${resolutionAdvice[error.reason]}\n- Ask the user to correct or remove the rule in the profile`;
}

/** The shape every path rule shares, as `resolvePathRules` matches it. */
type PathRuleShape = {
  readonly pattern: string;
  readonly decision: Decision;
  readonly pathMatch?: ReadPathRule["pathMatch"];
  readonly contexts?: readonly PathContext[];
};

/** A rule whose pattern cannot be resolved through links. */
class RuleResolutionError extends Error {
  readonly rule: { readonly pattern: string };
  readonly resolution: PathResolutionError;

  constructor({
    rule,
    resolution,
  }: {
    readonly rule: { readonly pattern: string };
    readonly resolution: PathResolutionError;
  }) {
    super(`Path rule ${rule.pattern}: ${resolution.message}`, {
      cause: resolution,
    });
    this.name = "RuleResolutionError";
    this.rule = rule;
    this.resolution = resolution;
  }
}

/** Wildcards that end a pattern's literal prefix (see globToRegExpSource). */
const globWildcard = /[*?]/;

/** A literal prefix or startup directory as resolved when its policy loaded. */
type LoadedResolution =
  { readonly resolved: string } | { readonly error: PathResolutionError };

/**
 * What `loadPathPolicies` loaded for one session: the home `~` expands to
 * (the session's `RuntimeInputs.home`, never the process's `HOME`), Guard's
 * own paths and their canonical forms (`guardRoots`), which the floor's
 * clamp compares every request against, and `resolutions`.
 *
 * `resolutions` are rule prefixes and startup directories as resolved
 * through links when a policy was loaded, keyed by their text. Allows match only this load-time
 * resolution, never a fresh one: an allow widens what a reached path may
 * be, so if it followed a link's current target, an agent could re-point
 * a link the allow names (or create one where it names a missing
 * directory) and move the allow onto another target. Resolving at load,
 * before any tool call is gated, means only links present when the user's
 * policy took effect count, such as the system's `/tmp -> /private/tmp`.
 * Denies and asks match both this resolution and the current one, so a
 * re-pointed link only makes them cover more.
 *
 * An entry is never replaced, not even by a later load: if a reload (a
 * saved rule, an edited file) re-resolved prefixes, an agent could
 * re-point a link first and have the user's next save move an allow, or
 * take a deny's original target away. Only text not yet seen in this
 * session, such as a newly saved rule, is resolved at its load. The cost:
 * a link the user deliberately changes takes effect for allows that name
 * it only after a restart. The map is mutable because a startup directory
 * first seen in a request is resolved then and kept (`startupAnchor`).
 */
export type PathPolicyState = {
  readonly home: RuntimeInputs["home"] | undefined;
  readonly guardRoots: readonly string[] | undefined;
  readonly resolutions: Map<string, LoadedResolution>;
};

/**
 * A state nothing has been loaded into: a request that needs the home, the
 * Guard paths or a load-time resolution throws PathPolicyNotLoadedError.
 */
export function emptyPathPolicyState(): PathPolicyState {
  return { home: undefined, guardRoots: undefined, resolutions: new Map() };
}

/**
 * Guard's own paths and their canonical forms, as `pathState` loaded them;
 * throws until a policy has loaded them.
 */
function loadedGuardPathRoots({
  pathState,
  subject,
}: {
  readonly pathState: PathPolicyState;
  readonly subject: string;
}): readonly string[] {
  if (pathState.guardRoots === undefined)
    throw new PathPolicyNotLoadedError({ subject });
  return pathState.guardRoots;
}

/** What a denied request under a Guard path is told. */
export const guardPathGuidance =
  "Guard's own files are protected: they hold its sockets, profiles, authority state and audit log.";

/** What a denied request for a Pi credential file (`auth.json`) is told. */
export const credentialGuidance =
  "Pi credentials are protected even when other Pi configuration is readable.";

/**
 * Whether `rule` is one of the credential floor's denies (`credentialRules`
 * in protectedPaths): a deny of an absolute path carrying
 * `credentialGuidance`. The floor gives every adopted profile these rules
 * and replaces a profile's own rule with the same pattern, so the gate and
 * the kernel translation find the credential files in the rules they
 * already receive. A profile's own deny written the same way only becomes
 * as absolute as the floor's; it can never allow anything.
 */
export function isCredentialFloorRule({
  rule,
}: {
  readonly rule: ProtectedPathRule;
}): boolean {
  return (
    rule.decision === "deny" &&
    rule.guidance === credentialGuidance &&
    path.isAbsolute(rule.pattern)
  );
}

/**
 * A request needed what `loadPathPolicies` loads (the session home, or a
 * path's load-time resolution) before any policy was loaded for it.
 */
export class PathPolicyNotLoadedError extends Error {
  /** The operand, rule pattern or path that needed the loaded policy. */
  readonly subject: string;

  constructor({ subject }: { readonly subject: string }) {
    super(
      `Path policy for ${subject} was not loaded; call loadPathPolicies with the session's home when the policy takes effect`,
    );
    this.name = "PathPolicyNotLoadedError";
    this.subject = subject;
  }
}

/** The loaded session home a `~` operand or rule expands under. */
function sessionHome({
  pathState,
  value,
}: {
  readonly pathState: PathPolicyState;
  readonly value: string;
}): RuntimeInputs["home"] {
  if (pathState.home === undefined)
    throw new PathPolicyNotLoadedError({ subject: value });
  return pathState.home;
}

/** `value` with a leading `~` expanded under the session home. */
export function expandSessionHome({
  pathState,
  value,
}: {
  readonly pathState: PathPolicyState;
  readonly value: string;
}): string {
  if (!isHomeRelative({ value })) return value;
  return expandHome({ value, home: sessionHome({ pathState, value }) });
}

function resolveForLoad({
  filePath,
}: {
  readonly filePath: string;
}): LoadedResolution {
  try {
    return { resolved: canonicalPath({ filePath }) };
  } catch (error) {
    if (error instanceof PathResolutionError) return { error };
    throw error;
  }
}

/**
 * A rule's pattern as written, with a leading `~` expanded as the shell
 * expands an operand's (`expandHome`), so a `~/…` rule names the same
 * paths a `~/…` request does. Every rule match, resolution and ranking
 * starts here; a link target never does. `~` is the home `pathState`
 * was loaded under.
 */
function expandedPattern({
  pathState,
  rule,
}: {
  readonly pathState: PathPolicyState;
  readonly rule: { readonly pattern: string };
}): string {
  if (!rule.pattern.startsWith("~")) return rule.pattern;
  return expandHome({
    value: rule.pattern,
    home: sessionHome({ pathState, value: rule.pattern }),
  });
}

/**
 * The specificity a rule is ranked by: its written pattern with `~`
 * expanded, never a link target. The gate and `/permissions` explain both
 * score rules through this.
 */
export function rankedPathRuleSpecificity({
  pathState,
  rule,
}: {
  readonly pathState: PathPolicyState;
  readonly rule: Parameters<typeof pathRuleSpecificity>[0]["rule"];
}): ReturnType<typeof pathRuleSpecificity> {
  return pathRuleSpecificity({
    rule: { ...rule, pattern: expandedPattern({ pathState, rule }) },
  });
}

/** The pattern a rule is matched with: its resolved form, if it has one. */
function rulePattern({
  pathState,
  rule,
}: {
  readonly pathState: PathPolicyState;
  readonly rule: { readonly pattern: string; readonly matchPattern?: string };
}): string {
  return rule.matchPattern ?? expandedPattern({ pathState, rule });
}

/** The literal prefix an absolute rule resolves (all of an exact path). */
function literalPrefix({
  pathState,
  rule,
}: {
  readonly pathState: PathPolicyState;
  readonly rule: PathRuleShape;
}): {
  readonly prefix: string;
  readonly rest: readonly string[];
} {
  const segments = expandedPattern({ pathState, rule }).split("/");
  const wildcardAt =
    rule.pathMatch === undefined
      ? segments.findIndex((segment) => globWildcard.test(segment))
      : -1;
  const literalCount = wildcardAt === -1 ? segments.length : wildcardAt;
  return {
    prefix: segments.slice(0, literalCount).join("/") || "/",
    rest: segments.slice(literalCount),
  };
}

/**
 * Resolve every absolute rule prefix of `policies`, and `startupCwd`,
 * through links, into a new state seeded with `previous`'s resolutions,
 * which it never replaces (see `PathPolicyState`). Call it whenever a
 * policy takes effect, before any request it governs, and decide that
 * policy's requests with the state it returns.
 */
export function loadPathPolicies({
  previous,
  policies,
  scopeRules,
  startupCwd,
  home,
  guardPaths,
}: {
  /** The session's state before this load, whose resolutions are kept. */
  readonly previous: PathPolicyState;
  readonly policies: ReadonlyArray<
    Pick<
      ProfilePolicy,
      "readPaths" | "writePaths" | "protectedPathRules" | "tools"
    >
  >;
  /** Rules evaluated beside the policies (the subagent scope). */
  readonly scopeRules: readonly PathRuleShape[];
  readonly startupCwd: string;
  /** The session's home, which `~` expands to. */
  readonly home: RuntimeInputs["home"];
  /** Guard's own paths (`RuntimeInputs.guardPaths`), which every request is clamped away from. */
  readonly guardPaths: RuntimeInputs["guardPaths"];
}): PathPolicyState {
  // Only a whole load sets the home its rules' `~` expands to, and it
  // loads every rule list that expands `~` under that home; a session's
  // directory loads alone and keeps it. The new state is returned only
  // once every rule has expanded, so a home `~` cannot expand under
  // (`HomeDirectoryError`) leaves the session's previous state in place.
  const roots = guardRoots({ guardPaths });
  const state: PathPolicyState = {
    home,
    guardRoots: roots,
    resolutions: new Map(previous.resolutions),
  };
  const rules = [
    ...policies.flatMap((policy) => [
      ...policy.readPaths,
      ...policy.writePaths,
      ...(policy.protectedPathRules ?? []),
      // A Bash rule's cwd is matched as a path pattern.
      ...(policy.tools.bash ?? []).flatMap(({ cwd, decision }) =>
        cwd === undefined ? [] : [{ pattern: cwd, decision }],
      ),
    ]),
    ...scopeRules,
  ];
  const prefixes = rules
    .filter((rule) =>
      expandedPattern({ pathState: state, rule }).startsWith("/"),
    )
    .map((rule) => literalPrefix({ pathState: state, rule }).prefix);
  const filePaths = [path.resolve(startupCwd), ...prefixes];
  loadNewResolutions({ pathState: state, filePaths });
  return state;
}

/** Resolve a session's working directory before any request it roots. */
export function loadStartupDirectory({
  pathState,
  startupCwd,
}: {
  readonly pathState: PathPolicyState;
  readonly startupCwd: string;
}): void {
  loadNewResolutions({ pathState, filePaths: [path.resolve(startupCwd)] });
}

/** Resolve each of `filePaths` not yet in `pathState`; never replaces one. */
function loadNewResolutions({
  pathState,
  filePaths,
}: {
  readonly pathState: PathPolicyState;
  readonly filePaths: readonly string[];
}): void {
  for (const filePath of filePaths.filter(
    (candidate) => !pathState.resolutions.has(candidate),
  ))
    pathState.resolutions.set(filePath, resolveForLoad({ filePath }));
}

function loadedResolution({
  pathState,
  filePath,
}: {
  readonly pathState: PathPolicyState;
  readonly filePath: string;
}): LoadedResolution {
  const loaded = pathState.resolutions.get(filePath);
  if (loaded === undefined)
    throw new PathPolicyNotLoadedError({ subject: filePath });
  return loaded;
}

/**
 * Where `startupCwd` led when it was loaded. A session's working directory
 * is loaded when the session starts; a startup directory first seen in a
 * request instead is resolved then and kept, never refreshed. That is
 * safe because those directories come from the process's or session's
 * working directory, which the system reports as a real path, so it
 * resolves to itself.
 */
function startupAnchor({
  pathState,
  startupCwd,
}: {
  readonly pathState: PathPolicyState;
  readonly startupCwd: string;
}): LoadedResolution {
  loadStartupDirectory({ pathState, startupCwd });
  return loadedResolution({ pathState, filePath: path.resolve(startupCwd) });
}

/** An allow whose load-time prefix could not be resolved. */
type UnresolvableAllow<RuleType> = {
  readonly rule: RuleType;
  readonly error: PathResolutionError;
};

/**
 * The patterns an absolute rule matches reached paths with: its literal
 * prefix (all of an exact or subtree path) resolved through links, so a
 * rule written under a linked directory (`/tmp` is `/private/tmp` on
 * macOS) still matches what requests reach. An allow has one variant, its
 * load-time resolution; a deny or ask has that and its current one (see
 * `PathPolicyState`). Ranking uses the written pattern with `~` expanded,
 * never a link target (`rankedPathRuleSpecificity`). Relative
 * patterns are matched as written against the reached path's place under
 * the startup directory.
 *
 * Protected allows (exemptions) are never resolved, so a link can never
 * move an exemption onto a protected target. Known over-deny (fail
 * closed, accepted): an exemption written under a linked directory
 * (`/tmp/x/.env.template`) does not exempt the real path a deny resolves
 * to.
 *
 * Rebuilding with `path.posix.join` also normalizes the segments after the
 * first wildcard (`//` and `..` collapse); a canonical pattern can differ
 * from the written one there.
 */
function canonicalRule<RuleType extends PathRuleShape>({
  pathState,
  rule,
  resolveAllows,
}: {
  readonly pathState: PathPolicyState;
  readonly rule: RuleType;
  readonly resolveAllows: boolean;
}):
  | {
      readonly variants: ReadonlyArray<
        RuleType & { readonly matchPattern?: string }
      >;
    }
  | { readonly unresolvable: UnresolvableAllow<RuleType> } {
  if (
    !expandedPattern({ pathState, rule }).startsWith("/") ||
    (rule.decision === "allow" && !resolveAllows)
  )
    return { variants: [rule] };
  const { prefix, rest } = literalPrefix({ pathState, rule });
  const variant = (resolved: string) => ({
    ...rule,
    matchPattern: path.posix.join(resolved, ...rest),
  });
  const loaded = loadedResolution({ pathState, filePath: prefix });
  if (rule.decision === "allow")
    return "error" in loaded
      ? { unresolvable: { rule, error: loaded.error } }
      : { variants: [variant(loaded.resolved)] };
  let current: string;
  try {
    current = canonicalPath({ filePath: prefix });
  } catch (error) {
    if (!(error instanceof PathResolutionError)) throw error;
    throw new RuleResolutionError({ rule, resolution: error });
  }
  const resolved = new Set(
    "error" in loaded ? [current] : [loaded.resolved, current],
  );
  return { variants: [...resolved].map(variant) };
}

/**
 * Each rule's canonical variants, a way back to the rule as written, and
 * the allows whose prefixes could not be resolved at load. Rules are
 * resolved before the request, so a broken rule is reported as the
 * profile's problem.
 */
function canonicalRules<RuleType extends PathRuleShape>({
  pathState,
  rules,
  resolveAllows,
}: {
  readonly pathState: PathPolicyState;
  readonly rules: readonly RuleType[];
  readonly resolveAllows: boolean;
}) {
  const authoredOf = new Map<RuleType, RuleType>();
  const matching: RuleType[] = [];
  const unresolvableAllows: Array<UnresolvableAllow<RuleType>> = [];
  for (const rule of rules) {
    const canonical = canonicalRule({ pathState, rule, resolveAllows });
    if ("unresolvable" in canonical)
      unresolvableAllows.push(canonical.unresolvable);
    else
      for (const variant of canonical.variants) {
        authoredOf.set(variant, rule);
        matching.push(variant);
      }
  }
  const authored = (rule: RuleType): RuleType => {
    const found = authoredOf.get(rule);
    if (found === undefined)
      throw new Error(`No authored rule for ${rule.pattern}`);
    return found;
  };
  return { matching, authored, unresolvableAllows };
}

/** The decision of `rules` for `reachedPath`, reporting rules as written. */
function reachedDecision<RuleType extends PathRuleShape>({
  pathState,
  reachedPath,
  startupCwd,
  rules,
  defaultDecision,
  context,
}: {
  readonly pathState: PathPolicyState;
  readonly reachedPath: string;
  readonly startupCwd: string;
  readonly rules: ReturnType<typeof canonicalRules<RuleType>>;
  readonly defaultDecision: Decision;
  readonly context?: PathContext;
}) {
  const decision = resolvePathRules(
    pathState,
    reachedPath,
    startupCwd,
    rules.matching,
    defaultDecision,
    undefined,
    context,
  );
  return {
    ...decision,
    rule:
      decision.rule === undefined ? undefined : rules.authored(decision.rule),
    ranked: decision.ranked.map((ranked) => ({
      ...ranked,
      item: rules.authored(ranked.item),
    })),
  };
}

/**
 * Whether `absolutePath` reaches the pnpm store through a `node_modules`
 * entry that pnpm linked there: some `node_modules` directory that is not
 * itself protected has an entry (`pkg`, or `@scope/pkg`) resolving into a
 * pnpm store. A workspace under a `node_modules` directory, a
 * `node_modules` inside a store, and other links into the store do not
 * qualify. Resolution errors propagate as a PathResolutionError.
 */
function readsPnpmEntry({
  pathState,
  absolutePath,
  reachedStartupCwd,
  protectedRules,
}: {
  readonly pathState: PathPolicyState;
  readonly absolutePath: string;
  readonly reachedStartupCwd: string;
  readonly protectedRules: ReturnType<typeof canonicalRules<ProtectedPathRule>>;
}): boolean {
  const segments = absolutePath.split(path.sep);
  const prefix = ({ through }: { readonly through: number }) =>
    segments.slice(0, through + 1).join(path.sep) || path.sep;
  const pnpmStoreRules = [...pnpmStoreProtectedRules];
  return segments.some((segment, index) => {
    if (segment !== "node_modules") return false;
    const entryIndex = segments[index + 1]?.startsWith("@")
      ? index + 2
      : index + 1;
    if (entryIndex >= segments.length) return false;
    const directoryProtected =
      reachedDecision({
        pathState,
        reachedPath: canonicalPath({ filePath: prefix({ through: index }) }),
        startupCwd: reachedStartupCwd,
        rules: protectedRules,
        defaultDecision: "allow",
      }).decision === "deny";
    if (directoryProtected) return false;
    return (
      resolvePathRules(
        pathState,
        canonicalPath({ filePath: prefix({ through: entryIndex }) }),
        reachedStartupCwd,
        pnpmStoreRules,
        "allow",
      ).decision === "deny"
    );
  });
}

/**
 * The protected rules applied to the path a request reaches through links.
 * pnpm links each `node_modules` entry into its package store, which the
 * default pnpm-store rules protect; reading installed dependency code that
 * way is allowed, so such a read skips exactly those rule objects. Writes
 * through the link, any spelling that names a store directly (the logical
 * check), and every other protected rule still apply.
 *
 * Known over-deny: only read contexts qualify, and Bash gates the operands
 * of commands it does not prove to be readers (`node`, `rg`, `grep`,
 * `diff`, the source of `cp` or `tar`) as writes, so those stay denied in
 * pnpm projects. See plans/bash-read-operand-roles.md.
 */
function linkFollowingProtectedRules({
  pathState,
  absolutePath,
  requestedPath,
  reachedStartupCwd,
  context,
  protectedRules,
}: {
  readonly pathState: PathPolicyState;
  readonly absolutePath: string;
  /** As the opener receives it; a `..` in it declines the exemption. */
  readonly requestedPath: string;
  readonly reachedStartupCwd: string;
  readonly context: PathContext;
  readonly protectedRules: ReturnType<typeof canonicalRules<ProtectedPathRule>>;
}): ReturnType<typeof canonicalRules<ProtectedPathRule>> {
  // The entry is decided on the normalized spelling, but a `..` the kernel
  // applies after a link could leave it: fail closed.
  if (
    requestedPath.split(path.sep).includes("..") ||
    !hasReadPathContext({ context }) ||
    !readsPnpmEntry({
      pathState,
      absolutePath,
      reachedStartupCwd,
      protectedRules,
    })
  )
    return protectedRules;
  return {
    ...protectedRules,
    matching: protectedRules.matching.filter(
      (rule) => !pnpmStoreProtectedRules.has(protectedRules.authored(rule)),
    ),
  };
}

/**
 * A deny for a path or rule Guard cannot resolve. No protected rule decided
 * it, so the trace lists none; the guidance carries the cause.
 */
function unresolvableDecision({
  pattern,
  guidance,
  matchPath,
  decidedPath,
  pathMatches,
}: {
  readonly pattern: string;
  readonly guidance: string;
  readonly matchPath: string;
  readonly decidedPath: string;
  readonly pathMatches: PathPolicyTrace["pathMatches"];
}): PathPolicyDecision {
  return {
    decision: "deny",
    rule: { pattern, decision: "deny", guidance },
    matchPath,
    decidedPath,
    reachedPath: decidedPath,
    trace: { protectedMatches: [], pathMatches },
  };
}

/**
 * The decision for a path request. `requestedPath` is absolute and spelled
 * as the opener receives it: a native tool's path is already normalized
 * (Pi applies `..` lexically before opening), while a shell operand keeps
 * its `..` segments (`shellOperandPath`), which the kernel applies to what
 * the preceding links reach.
 *
 * Every rule applies both to the normalized spelling and to the path the
 * spelling reaches through links, and the stricter decision wins, so a
 * link with an unremarkable name cannot reach what its target's rules
 * govern. A protected deny on either path denies outright. `decidedPath`
 * is the path whose decision won, which is what a saved rule must name.
 *
 * Known over-asks (accepted): commands that act on a link itself (`rm`,
 * `mv`, `ln -sf`, `readlink`, `ls -l`, `cp -P`) are still judged on its
 * target too; a subagent is denied links leading outside
 * PI_SUBAGENT_PERMISSIBLE_GLOBS; and with no UI, an ask for a reached
 * path (such as a pnpm store read) is a deny.
 */
export function evaluatePathByPattern({
  pathState,
  requestedPath,
  startupCwd,
  rules,
  defaultDecision,
  context,
  protectedPathRules = [],
}: {
  readonly pathState: PathPolicyState;
  readonly requestedPath: string;
  readonly startupCwd: string;
  readonly rules: readonly PathRule[];
  readonly defaultDecision: Decision;
  readonly context: PathContext;
  readonly protectedPathRules?: readonly ProtectedPathRule[];
}): PathPolicyDecision {
  if (!path.isAbsolute(requestedPath))
    throw new Error(`Path request must be absolute: ${requestedPath}`);
  const absolutePath = path.resolve(requestedPath);
  const spelledOrdinary = resolvePathRules(
    pathState,
    absolutePath,
    startupCwd,
    rules,
    defaultDecision,
    undefined,
    context,
  );
  const spelledFloor = floorDenial({
    pathState,
    absolutePath,
    pathMatches: spelledOrdinary.ranked,
    rule: guardFloorRule({ pathState, absolutePath }),
  });
  if (spelledFloor) return spelledFloor;
  const spelledProtected = resolvePathRules(
    pathState,
    absolutePath,
    startupCwd,
    protectedPathRules,
    "allow",
  );
  if (spelledProtected.decision === "deny")
    return protectedDenial({
      decision: spelledProtected,
      decidedPath: absolutePath,
      pathMatches: spelledOrdinary.ranked,
    });
  const spelledCredential = floorDenial({
    pathState,
    absolutePath,
    pathMatches: spelledOrdinary.ranked,
    rule: credentialFloorRule({ absolutePath, protectedPathRules }),
  });
  if (spelledCredential) return spelledCredential;

  let reachedPath: string;
  let reachedProtected: ReturnType<typeof reachedDecision<ProtectedPathRule>>;
  let reachedOrdinary: ReturnType<typeof reachedDecision<PathRule>>;
  try {
    // Rules first, so a broken rule is reported as the profile's problem.
    const matchingOrdinary = canonicalRules({
      pathState,
      rules,
      resolveAllows: true,
    });
    const matchingProtected = canonicalRules({
      pathState,
      rules: protectedPathRules,
      resolveAllows: false,
    });
    // An allow Guard could not resolve at load denies what it names, and
    // nothing else: Guard cannot tell what else it would allow.
    const unresolvableAllow = matchingOrdinary.unresolvableAllows.find(
      ({ rule }) =>
        rankPathRules(pathState, absolutePath, startupCwd, [rule], context)
          .length > 0,
    );
    if (unresolvableAllow)
      throw new RuleResolutionError({
        rule: unresolvableAllow.rule,
        resolution: unresolvableAllow.error,
      });
    // Relative patterns name places under the startup directory, so the
    // reached path is placed under where that directory led at load.
    const startupDirectory = startupAnchor({ pathState, startupCwd });
    if ("error" in startupDirectory) throw startupDirectory.error;
    const reachedStartupCwd = startupDirectory.resolved;
    reachedPath = canonicalPath({ filePath: requestedPath });
    reachedProtected = reachedDecision({
      pathState,
      reachedPath,
      startupCwd: reachedStartupCwd,
      rules: linkFollowingProtectedRules({
        pathState,
        absolutePath,
        requestedPath,
        reachedStartupCwd,
        context,
        protectedRules: matchingProtected,
      }),
      defaultDecision: "allow",
    });
    reachedOrdinary = reachedDecision({
      pathState,
      reachedPath,
      startupCwd: reachedStartupCwd,
      rules: matchingOrdinary,
      defaultDecision,
      context,
    });
  } catch (error) {
    if (error instanceof RuleResolutionError)
      return unresolvableDecision({
        pattern: error.rule.pattern,
        guidance: unresolvableRuleGuidance({
          rule: error.rule,
          error: error.resolution,
        }),
        matchPath: spelledProtected.matchPath,
        decidedPath: absolutePath,
        pathMatches: spelledOrdinary.ranked,
      });
    if (error instanceof PathResolutionError)
      return unresolvableDecision({
        pattern: error.filePath,
        guidance: unresolvablePathGuidance({ error }),
        matchPath: spelledProtected.matchPath,
        decidedPath: absolutePath,
        pathMatches: spelledOrdinary.ranked,
      });
    throw error;
  }
  const reachedFloor = floorDenial({
    pathState,
    absolutePath: reachedPath,
    pathMatches: spelledOrdinary.ranked,
    rule: guardFloorRule({ pathState, absolutePath: reachedPath }),
  });
  if (reachedFloor) return reachedFloor;
  if (reachedProtected.decision === "deny")
    return protectedDenial({
      decision: reachedProtected,
      decidedPath: reachedPath,
      pathMatches: spelledOrdinary.ranked,
    });
  const reachedCredential = floorDenial({
    pathState,
    absolutePath: reachedPath,
    pathMatches: spelledOrdinary.ranked,
    rule: credentialFloorRule({
      absolutePath: reachedPath,
      protectedPathRules,
    }),
  });
  if (reachedCredential) return reachedCredential;

  // The spelling wins a tie, so its rule is the one reported and drafted.
  const reachedIsStricter =
    decisionStrictness[reachedOrdinary.decision] >
    decisionStrictness[spelledOrdinary.decision];
  const ordinary = reachedIsStricter ? reachedOrdinary : spelledOrdinary;
  return {
    decision: ordinary.decision,
    rule: ordinary.rule,
    matchPath: ordinary.matchPath,
    decidedPath: reachedIsStricter ? reachedPath : absolutePath,
    reachedPath,
    trace: {
      protectedMatches: spelledProtected.ranked,
      pathMatches: ordinary.ranked,
    },
  };
}

/**
 * The D23 floor's deny when `absolutePath` is a Guard path or lies under
 * one (compared folded, so a case-altered spelling is caught on darwin), or
 * undefined. It decides before any rule is ranked: a profile's rules, however
 * specific or wildcarded, cannot out-rank it. The denial carries the floor's
 * `<root>/**` rule at `trace.protectedMatches[0]`.
 */
function guardFloorRule({
  pathState,
  absolutePath,
}: {
  readonly pathState: PathPolicyState;
  readonly absolutePath: string;
}): ProtectedPathRule | undefined {
  const root = loadedGuardPathRoots({
    pathState,
    subject: absolutePath,
  }).find((candidate) =>
    isEqualOrUnder({ candidate: absolutePath, root: candidate }),
  );
  if (root === undefined) return undefined;
  return {
    pattern: path.join(root, "**"),
    decision: "deny",
    guidance: guardPathGuidance,
  };
}

/**
 * The credential floor's deny when `absolutePath` is one of the credential
 * files `protectedPathRules` carry (`isCredentialFloorRule`), compared
 * folded as the Guard-path floor compares, or undefined. The gate consults
 * it only once the ranked protected rules have not denied, so a profile
 * whose rules already deny the file decides exactly as before, and a
 * profile's allow or ask that out-ranks the deny loses to it.
 */
function credentialFloorRule({
  absolutePath,
  protectedPathRules,
}: {
  readonly absolutePath: string;
  readonly protectedPathRules: readonly ProtectedPathRule[];
}): ProtectedPathRule | undefined {
  return protectedPathRules.find(
    (rule) =>
      isCredentialFloorRule({ rule }) &&
      isEqualOrUnder({ candidate: absolutePath, root: rule.pattern }),
  );
}

/**
 * A floor's `rule` (Guard path or credential) as the denial of
 * `absolutePath`, with the rule at `trace.protectedMatches[0]`; undefined
 * when no floor rule applies.
 */
function floorDenial({
  pathState,
  absolutePath,
  pathMatches,
  rule,
}: {
  readonly pathState: PathPolicyState;
  readonly absolutePath: string;
  readonly pathMatches: Array<RankedItem<PathRule>>;
  readonly rule: ProtectedPathRule | undefined;
}): PathPolicyDecision | undefined {
  if (rule === undefined) return undefined;
  return protectedDenial({
    decision: {
      rule,
      matchPath: normalizePolicyPath(absolutePath),
      ranked: [
        {
          item: rule,
          index: 0,
          score: rankedPathRuleSpecificity({ pathState, rule }),
        },
      ],
    },
    decidedPath: absolutePath,
    pathMatches,
  });
}

/** A protected deny, with Guard's guidance around the rule's own. */
function protectedDenial({
  decision,
  decidedPath,
  pathMatches,
}: {
  readonly decision: {
    readonly rule?: ProtectedPathRule;
    readonly matchPath: string;
    readonly ranked: Array<RankedItem<ProtectedPathRule>>;
  };
  readonly decidedPath: string;
  readonly pathMatches: Array<RankedItem<PathRule>>;
}): PathPolicyDecision {
  return {
    decision: "deny",
    rule: decision.rule
      ? {
          ...decision.rule,
          guidance: protectedPathGuidance({
            authoredGuidance: decision.rule.guidance,
          }),
        }
      : {
          pattern: decision.matchPath,
          decision: "deny",
          guidance: protectedPathGuidance({ authoredGuidance: undefined }),
        },
    matchPath: decision.matchPath,
    decidedPath,
    reachedPath: decidedPath,
    trace: { protectedMatches: decision.ranked, pathMatches },
  };
}

type DecidedPath = {
  readonly path: string;
  readonly decision: PathPolicyDecision;
};

/**
 * The strictest decision over every path a tool could open, so a path it may
 * open cannot hide one it may not; the first path decides among equals.
 * `asking` lists every path an ASK has to approve.
 */
export function decideEveryPath({
  paths,
  decide,
}: {
  readonly paths: readonly string[];
  readonly decide: (argument: {
    readonly path: string;
  }) => DecidedPath["decision"];
}): DecidedPath & { readonly asking: readonly DecidedPath[] } {
  const decided = paths.map((path): DecidedPath => ({
    path,
    decision: decide({ path }),
  }));
  if (decided.length === 0)
    throw new Error("A path decision needs at least one path");
  const strictest = decided.reduce((strictest, current) =>
    decisionStrictness[current.decision.decision] >
    decisionStrictness[strictest.decision.decision]
      ? current
      : strictest,
  );
  return {
    ...strictest,
    asking:
      strictest.decision.decision === "ask"
        ? decided.filter(({ decision }) => decision.decision === "ask")
        : [],
  };
}

export function evaluateProtectedPath({
  pathState,
  requestedPath,
  policy,
  startupCwd = process.cwd(),
}: {
  readonly pathState: PathPolicyState;
  readonly requestedPath: string;
  readonly policy: { protectedPathRules?: readonly ProtectedPathRule[] };
  readonly startupCwd?: string;
}): {
  decision: DurableDecision;
  rule?: ProtectedPathRule;
  matchPath: string;
} {
  const absolutePath = resolveRequestedPath({
    pathState,
    requestedPath,
    cwd: startupCwd,
  });
  const floorRule = guardFloorRule({ pathState, absolutePath });
  if (floorRule)
    return {
      decision: floorRule.decision,
      rule: floorRule,
      matchPath: normalizePolicyPath(absolutePath),
    };
  const protectedPathRules = policy.protectedPathRules ?? [];
  const decision = resolvePathRules(
    pathState,
    absolutePath,
    startupCwd,
    protectedPathRules,
    "allow",
  );
  const credentialRule =
    decision.decision === "deny"
      ? undefined
      : credentialFloorRule({ absolutePath, protectedPathRules });
  if (credentialRule)
    return {
      decision: credentialRule.decision,
      rule: credentialRule,
      matchPath: normalizePolicyPath(absolutePath),
    };
  return {
    decision: decision.decision,
    rule: decision.rule,
    matchPath: decision.matchPath,
  };
}

export function matchesGlobPattern(pattern: string, value: string): boolean {
  const normalizedPattern = normalizePolicyPath(pattern);
  const normalizedValue = normalizePolicyPath(value);
  const regex = new RegExp(`^${globToRegExpSource(normalizedPattern)}$`);
  return regex.test(normalizedValue);
}

function analyzeScript(
  pathState: PathPolicyState,
  script: Script,
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  stopOnAsk: boolean,
  traceSink?: BashPathTraceSink,
): {
  state: CwdState;
  decision?: DecisionWithPath;
  trace?: BashPathReferenceTrace;
} {
  let currentState = state;
  let trace: BashPathReferenceTrace | undefined;
  for (const statement of script.commands) {
    const previousState = currentState;
    const result = analyzeStatement(
      pathState,
      statement,
      currentState,
      startupCwd,
      activePolicy,
      protectedPathRules,
      stopOnAsk,
      traceSink,
    );
    currentState = applySimpleCdState(
      pathState,
      statement,
      previousState,
      result.state,
    );
    trace ??= result.trace;
    if (result.decision && shouldStop(result.decision, stopOnAsk)) {
      return { ...result, state: currentState, trace: trace ?? result.trace };
    }
  }
  return { state: currentState, trace };
}

function analyzeStatement(
  pathState: PathPolicyState,
  statement: Statement,
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  stopOnAsk: boolean,
  traceSink?: BashPathTraceSink,
): {
  state: CwdState;
  decision?: DecisionWithPath;
  trace?: BashPathReferenceTrace;
} {
  return analyzeNode(
    pathState,
    statement.command,
    state,
    startupCwd,
    activePolicy,
    protectedPathRules,
    stopOnAsk,
    traceSink,
  );
}

function analyzeNode(
  pathState: PathPolicyState,
  node: Node,
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  stopOnAsk: boolean,
  traceSink?: BashPathTraceSink,
): {
  state: CwdState;
  decision?: DecisionWithPath;
  trace?: BashPathReferenceTrace;
} {
  switch (node.type) {
    case "Statement":
      return analyzeNode(
        pathState,
        node.command,
        state,
        startupCwd,
        activePolicy,
        protectedPathRules,
        stopOnAsk,
        traceSink,
      );
    case "Command":
      return analyzeCommand(
        pathState,
        node,
        state,
        startupCwd,
        activePolicy,
        protectedPathRules,
        stopOnAsk,
        traceSink,
      );
    case "CompoundList":
      return analyzeCompoundList(
        pathState,
        node,
        state,
        startupCwd,
        activePolicy,
        protectedPathRules,
        stopOnAsk,
        traceSink,
      );
    case "BraceGroup":
      return analyzeCompoundList(
        pathState,
        node.body,
        state,
        startupCwd,
        activePolicy,
        protectedPathRules,
        stopOnAsk,
        traceSink,
      );
    case "Subshell": {
      const nested = analyzeCompoundList(
        pathState,
        node.body,
        { ...state },
        startupCwd,
        activePolicy,
        protectedPathRules,
        stopOnAsk,
        traceSink,
      );
      return { state, decision: nested.decision, trace: nested.trace };
    }
    case "Pipeline":
      if (node.commands.length > 1 && containsCwdMutation(node)) {
        if (stopOnAsk)
          return uncertainCwdDecision(state, "pipeline CWD", traceSink);
        const unknownState = { ...state, known: false };
        return analyzeNestedNodes(
          pathState,
          node.commands,
          unknownState,
          startupCwd,
          activePolicy,
          protectedPathRules,
          unknownState,
          stopOnAsk,
          traceSink,
        );
      }
      if (node.commands.length === 1) {
        return analyzeNode(
          pathState,
          node.commands[0],
          state,
          startupCwd,
          activePolicy,
          protectedPathRules,
          stopOnAsk,
          traceSink,
        );
      }
      return analyzeNestedNodes(
        pathState,
        node.commands,
        state,
        startupCwd,
        activePolicy,
        protectedPathRules,
        containsCwdMutation(node) ? { ...state, known: false } : state,
        stopOnAsk,
        traceSink,
      );
    case "AndOr": {
      const operators =
        (node as unknown as { operators?: readonly string[] }).operators ?? [];
      // `&&` chains run left-to-right only while each command succeeds, so a
      // static `cd` still determines the cwd of later commands. `||` selects
      // between mutually exclusive branches, so a cwd change anywhere in the
      // chain leaves the effective cwd ambiguous.
      if (
        node.commands.length > 1 &&
        operators.some((operator) => operator === "||") &&
        containsCwdMutation(node)
      ) {
        if (stopOnAsk)
          return uncertainCwdDecision(state, "conditional CWD", traceSink);
        const unknownState = { ...state, known: false };
        return analyzeNestedNodes(
          pathState,
          node.commands,
          unknownState,
          startupCwd,
          activePolicy,
          protectedPathRules,
          unknownState,
          stopOnAsk,
          traceSink,
        );
      }
      if (node.commands.length === 1) {
        return analyzeNode(
          pathState,
          node.commands[0],
          state,
          startupCwd,
          activePolicy,
          protectedPathRules,
          stopOnAsk,
          traceSink,
        );
      }
      const andOrResult = analyzeSequentialNodes(
        pathState,
        node.commands,
        state,
        startupCwd,
        activePolicy,
        protectedPathRules,
        stopOnAsk,
        traceSink,
      );
      // Within an && chain a later command only runs when every earlier
      // command succeeded, so static cd tracking is sound inside the chain.
      // The chain itself may stop before its cd commands run, so the cwd
      // afterwards cannot be proven.
      if (containsCwdMutation(node)) {
        return {
          decision: andOrResult.decision,
          state: { ...state, known: false },
          trace: andOrResult.trace,
        };
      }
      return andOrResult;
    }
    case "If":
    case "While":
    case "For":
    case "Select":
    case "Case":
    case "Function":
    case "Coproc":
      return analyzeUnsupportedNode(
        pathState,
        node,
        state,
        startupCwd,
        activePolicy,
        protectedPathRules,
        stopOnAsk,
        traceSink,
      );
    case "ArithmeticFor":
      return stopOnAsk
        ? opaqueExpressionDecision(
            state,
            "Bash arithmetic for expression",
            traceSink,
          )
        : analyzeUnsupportedNode(
            pathState,
            node,
            state,
            startupCwd,
            activePolicy,
            protectedPathRules,
            stopOnAsk,
            traceSink,
          );
    case "TestCommand":
      return opaqueExpressionDecision(
        state,
        "Bash [[ ... ]] expression",
        traceSink,
      );
    case "ArithmeticCommand":
      return opaqueExpressionDecision(
        state,
        "Bash (( ... )) arithmetic expression",
        traceSink,
      );
    default:
      return { state };
  }
}

function recordNonAuthorableAsk(
  sink: BashPathTraceSink | undefined,
  description: string,
): void {
  if (sink && !sink.nonAuthorableAsks.includes(description))
    sink.nonAuthorableAsks.push(description);
}

function opaqueExpressionDecision(
  state: CwdState,
  description: string,
  traceSink?: BashPathTraceSink,
): { state: CwdState; decision: DecisionWithPath } {
  recordNonAuthorableAsk(traceSink, description);
  return {
    state,
    decision: {
      decision: "ask",
      path: description,
      matchPath: description,
    },
  };
}

function uncertainCwdDecision(
  state: CwdState,
  description: string,
  traceSink?: BashPathTraceSink,
): { state: CwdState; decision: DecisionWithPath } {
  recordNonAuthorableAsk(traceSink, description);
  return {
    state: { ...state, known: false },
    decision: {
      decision: "ask",
      path: description,
      matchPath: description,
    },
  };
}

function analyzeCompoundList(
  pathState: PathPolicyState,
  list: CompoundList,
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  stopOnAsk: boolean,
  traceSink?: BashPathTraceSink,
): {
  state: CwdState;
  decision?: DecisionWithPath;
  trace?: BashPathReferenceTrace;
} {
  let currentState = state;
  let trace: BashPathReferenceTrace | undefined;
  for (const statement of list.commands) {
    const previousState = currentState;
    const result = analyzeStatement(
      pathState,
      statement,
      currentState,
      startupCwd,
      activePolicy,
      protectedPathRules,
      stopOnAsk,
      traceSink,
    );
    currentState = applySimpleCdState(
      pathState,
      statement,
      previousState,
      result.state,
    );
    trace ??= result.trace;
    if (result.decision && shouldStop(result.decision, stopOnAsk)) {
      return { ...result, state: currentState, trace: trace ?? result.trace };
    }
  }
  return { state: currentState, trace };
}

function applySimpleCdState(
  pathState: PathPolicyState,
  node: Node,
  previousState: CwdState,
  analyzedState: CwdState,
): CwdState {
  const cd = simpleStaticCdTarget(node);
  if (!cd || cd.target === "-") return analyzedState;
  return cdDestination({
    pathState,
    target: cd.target,
    cwd: previousState.cwd,
    resolution: cd.resolution,
  });
}

/** `cd` options whose effect on the destination Guard models. */
const cdOptionEffects = {
  P: "physical",
  L: "logical",
  e: "none",
  "@": "none",
} as const;

function isCdOption(option: {
  readonly flag: string;
}): option is { readonly flag: keyof typeof cdOptionEffects } {
  return Object.hasOwn(cdOptionEffects, option.flag);
}

/**
 * How `cd` resolves its target, from its leading options (last of `-L` and
 * `-P` wins). An option Guard does not model makes the destination
 * unknown.
 */
function cdResolution({
  words,
}: {
  readonly words: readonly Word[];
}): "logical" | "physical" | "unknown" {
  let resolution: "logical" | "physical" = "logical";
  for (const word of words) {
    const value = staticWordValue(word);
    if (value === undefined || value === "-" || value === "--") break;
    if (!value.startsWith("-")) break;
    for (const flag of value.slice(1)) {
      const option = { flag };
      if (!isCdOption(option)) return "unknown";
      const effect = cdOptionEffects[option.flag];
      if (effect !== "none") resolution = effect;
    }
  }
  return resolution;
}

/**
 * The working directory `cd target` leaves, as bash computes it. With `-P`
 * it is the target's real path. Otherwise bash applies `..` lexically and
 * retries the real path when that does not exist, which depends on the
 * filesystem when the command runs, not when Guard checks it; so when the
 * two spellings reach different directories the cwd is unknown, and later
 * relative operands fail closed. A logical cwd keeps its link names, so a
 * later `../x` from it resolves through the link's target, as the kernel
 * resolves it. A target that cannot be resolved also leaves it unknown.
 */
function cdDestination({
  pathState,
  target,
  cwd,
  resolution,
}: {
  readonly pathState: PathPolicyState;
  readonly target: string;
  readonly cwd: string;
  readonly resolution: ReturnType<typeof cdResolution>;
}): CwdState {
  const spelled = shellOperandPath({ pathState, value: target, cwd });
  const logical = path.resolve(spelled);
  if (resolution === "unknown" || namesOtherHome({ value: target }))
    return { cwd: logical, known: false };
  try {
    const reached = canonicalPath({ filePath: spelled });
    if (resolution === "physical") return { cwd: reached, known: true };
    return {
      cwd: logical,
      known: canonicalPath({ filePath: logical }) === reached,
    };
  } catch (error) {
    if (error instanceof PathResolutionError)
      return { cwd: logical, known: false };
    throw error;
  }
}

function simpleStaticCdTarget(node: Node):
  | {
      readonly target: string;
      readonly resolution: ReturnType<typeof cdResolution>;
    }
  | undefined {
  if (node.type === "Statement") return simpleStaticCdTarget(node.command);
  if (
    (node.type === "Pipeline" || node.type === "AndOr") &&
    node.commands.length === 1
  ) {
    return simpleStaticCdTarget(node.commands[0]);
  }
  if (node.type === "CompoundList" && node.commands.length === 1) {
    return simpleStaticCdTarget(node.commands[0]);
  }
  if (node.type !== "Command" || staticWordValue(node.name) !== "cd") {
    return undefined;
  }
  const resolution = cdResolution({ words: node.suffix });
  for (const word of node.suffix) {
    if (isRunTimeCdTarget({ word })) return undefined;
    const value = staticWordValue(word);
    if (value !== undefined && !value.startsWith("-"))
      return { target: value, resolution };
  }
  return { target: "~", resolution };
}

function analyzeSequentialNodes(
  pathState: PathPolicyState,
  nodes: readonly Node[],
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  stopOnAsk: boolean,
  traceSink?: BashPathTraceSink,
): {
  state: CwdState;
  decision?: DecisionWithPath;
  trace?: BashPathReferenceTrace;
} {
  let currentState = { ...state };
  let trace: BashPathReferenceTrace | undefined;
  for (const nested of nodes) {
    const result = analyzeNode(
      pathState,
      nested,
      currentState,
      startupCwd,
      activePolicy,
      protectedPathRules,
      stopOnAsk,
      traceSink,
    );
    currentState = result.state;
    trace ??= result.trace;
    if (result.decision && shouldStop(result.decision, stopOnAsk))
      return { ...result, trace: trace ?? result.trace };
  }
  return { state: currentState, trace };
}

function analyzeNestedNodes(
  pathState: PathPolicyState,
  nodes: readonly Node[],
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  finalState: CwdState,
  stopOnAsk: boolean,
  traceSink?: BashPathTraceSink,
): {
  state: CwdState;
  decision?: DecisionWithPath;
  trace?: BashPathReferenceTrace;
} {
  let currentState = { ...state };
  let trace: BashPathReferenceTrace | undefined;
  for (const nested of nodes) {
    const result = analyzeNode(
      pathState,
      nested,
      currentState,
      startupCwd,
      activePolicy,
      protectedPathRules,
      stopOnAsk,
      traceSink,
    );
    currentState = result.state;
    trace ??= result.trace;
    if (result.decision && shouldStop(result.decision, stopOnAsk))
      return { ...result, trace: trace ?? result.trace };
  }
  return { state: finalState, trace };
}

function analyzeUnsupportedNode(
  pathState: PathPolicyState,
  node: Node,
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  stopOnAsk: boolean,
  traceSink?: BashPathTraceSink,
): {
  state: CwdState;
  decision?: DecisionWithPath;
  trace?: BashPathReferenceTrace;
} {
  const hasCwdMutation = containsCwdMutation(node);
  if (hasCwdMutation && stopOnAsk) {
    return uncertainCwdDecision(state, "conditional CWD", traceSink);
  }
  const nestedNodes = collectNestedNodes(node);
  const analysisState = hasCwdMutation ? { ...state, known: false } : state;
  return analyzeNestedNodes(
    pathState,
    nestedNodes,
    analysisState,
    startupCwd,
    activePolicy,
    protectedPathRules,
    analysisState,
    stopOnAsk,
    traceSink,
  );
}

function analyzeCommand(
  pathState: PathPolicyState,
  command: Command,
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  stopOnAsk: boolean,
  traceSink?: BashPathTraceSink,
): {
  state: CwdState;
  decision?: DecisionWithPath;
  trace?: BashPathReferenceTrace;
} {
  traceSink?.commands?.push({ pos: command.pos, state });
  const commandName = staticWordValue(command.name);
  const tokens = classifyCommandTokens(
    command,
    commandName
      ? policyDeclaredSubcommands(commandName, activePolicy.tools.bash ?? [])
      : [],
  );
  const cdTarget = commandName === "cd" ? findCdTarget(command) : undefined;
  const cdResolved = cdResolution({ words: command.suffix });

  if (commandName === "cd" && cdTarget) {
    const cdDecision = evaluateCdTarget(
      pathState,
      cdTarget,
      state,
      startupCwd,
      activePolicy,
      protectedPathRules,
      cdResolved,
      traceSink,
    );
    if (cdDecision) {
      if (shouldStop(cdDecision, stopOnAsk)) {
        return {
          state,
          decision: cdDecision,
          trace: traceSink?.blocking ?? traceSink?.first,
        };
      }
      // A deny-first pass ignores asks. Static targets still establish an
      // exact CWD for later operands; only dynamic targets make it unknown.
      state =
        cdTarget.kind === "filesystem-reference"
          ? cdDestination({
              pathState,
              target: cdTarget.value,
              cwd: state.cwd,
              resolution: cdResolved,
            })
          : { ...state, known: false };
    } else {
      state = cdDestination({
        pathState,
        target: cdTarget.value,
        cwd: state.cwd,
        resolution: cdResolved,
      });
    }
  }

  if (isRipgrepCommand({ command })) {
    traceSink?.searches?.push({
      pos: command.pos,
      end: command.end,
      state,
      roots: ripgrepSearchRoots({ command }),
    });
    // Its protected exclusions are spelled from its cwd
    // (`protectedSearchGlobs`), so an unknown cwd asks, as a relative
    // operand does.
    if (!state.known && stopOnAsk)
      return {
        ...uncertainCwdDecision(state, "ripgrep search CWD", traceSink),
        trace: traceSink?.blocking ?? traceSink?.first,
      };
  }

  for (const token of tokens) {
    if (
      commandName === "cd" &&
      cdTarget &&
      token.pos === cdTarget.pos &&
      token.end === cdTarget.end
    ) {
      continue;
    }
    const decision = evaluateToken(
      pathState,
      token,
      state,
      startupCwd,
      activePolicy,
      protectedPathRules,
      token.access === "read"
        ? token.command === "find"
          ? "find"
          : token.command === "ls"
            ? "ls"
            : "read"
        : "bash",
      traceSink,
    );
    if (decision && shouldStop(decision, stopOnAsk)) {
      return {
        state,
        decision,
        trace: traceSink?.blocking ?? traceSink?.first,
      };
    }
  }

  for (const nested of collectNestedCommandScripts(command)) {
    const result = analyzeScript(
      pathState,
      nested,
      { ...state },
      startupCwd,
      activePolicy,
      protectedPathRules,
      stopOnAsk,
      traceSink,
    );
    if (result.decision && shouldStop(result.decision, stopOnAsk)) {
      return {
        state,
        decision: result.decision,
        trace: result.trace ?? traceSink?.blocking ?? traceSink?.first,
      };
    }
  }

  // Later commands run wherever it left the shell, which Guard does not
  // model, so their relative operands ask.
  if (changesCwdUntracked({ command })) state = { ...state, known: false };

  const opaqueExpression = opaqueCommandExpression(commandName);
  return opaqueExpression
    ? {
        ...opaqueExpressionDecision(state, opaqueExpression, traceSink),
        trace: traceSink?.first,
      }
    : { state, trace: traceSink?.first };
}

/** Commands that change the shell's cwd in ways Guard does not model. */
const untrackedCwdCommands: ReadonlySet<string | undefined> = new Set([
  "pushd",
  "popd",
]);

/** Builtins that run the command they name, past their own options. */
const commandRunners: ReadonlySet<string | undefined> = new Set([
  "builtin",
  "command",
]);

/**
 * Whether `command` changes the shell's cwd somewhere Guard does not
 * follow: `pushd`, `popd`, or any of them or `cd` run through `builtin` or
 * `command` (an expansion there may be one).
 */
function changesCwdUntracked({
  command,
}: {
  readonly command: Command;
}): boolean {
  const name = staticWordValue(command.name);
  if (untrackedCwdCommands.has(name)) return true;
  if (!commandRunners.has(name)) return false;
  const words = command.suffix.map(staticWordValue);
  const at = words.findIndex(
    (word) => word === undefined || !word.startsWith("-"),
  );
  if (at < 0) return false;
  const run = words[at];
  return run === undefined || run === "cd" || untrackedCwdCommands.has(run);
}

function policyDeclaredSubcommands(
  commandName: string,
  rules: readonly Rule[],
): string[] {
  const subcommands = new Set<string>();
  for (const { pattern } of rules) {
    const [executable, subcommand] = pattern.trim().split(/\s+/, 3);
    if (executable === commandName && subcommand && !/[?*]/.test(subcommand)) {
      subcommands.add(subcommand);
    }
  }
  return [...subcommands];
}

function opaqueCommandExpression(
  commandName: string | undefined,
): string | null {
  switch (commandName) {
    case "[":
      return "Bash [ ... ] expression";
    case "test":
      return "Bash test expression";
    case "let":
      return "Bash let arithmetic expression";
    default:
      return null;
  }
}

function shouldStop(decision: DecisionWithPath, stopOnAsk: boolean): boolean {
  return decision.decision === "deny" || stopOnAsk;
}

function evaluateToken(
  pathState: PathPolicyState,
  token: PathToken,
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  context: PathContext,
  traceSink?: BashPathTraceSink,
): DecisionWithPath | undefined {
  if (
    token.kind === "pattern" ||
    token.kind === "repository-object" ||
    token.kind === "proven-non-path"
  ) {
    return undefined;
  }

  if (token.kind === "dynamic") {
    if (token.dynamicRole === "argument") return undefined;
    recordNonAuthorableAsk(traceSink, token.value);
    return {
      decision: "ask",
      path: token.value,
      matchPath: token.value,
    };
  }

  // An unrecognized attached option may contain a path-valued operand. The
  // command adapter must extract it before we can resolve it safely.
  if (token.kind === "ambiguous" && token.value.startsWith("-")) {
    recordNonAuthorableAsk(traceSink, token.value);
    return {
      decision: "ask",
      path: token.value,
      matchPath: token.value,
    };
  }

  return evaluateTokenAsPath(
    pathState,
    token,
    state,
    startupCwd,
    activePolicy,
    protectedPathRules,
    context,
    traceSink,
  );
}

function evaluateTokenAsPath(
  pathState: PathPolicyState,
  token: PathToken,
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  context: PathContext,
  traceSink?: BashPathTraceSink,
): DecisionWithPath | undefined {
  if (token.kind === "dynamic" || namesOtherHome({ value: token.value })) {
    recordNonAuthorableAsk(traceSink, token.value);
    return { decision: "ask", path: token.value, matchPath: token.value };
  }

  const wildcard = operandWildcardError({
    pathState,
    value: token.value,
    cwd: state.cwd,
  });
  if (wildcard)
    return unresolvableOperand({
      pathState,
      error: wildcard,
      cwd: state.cwd,
      value: token.value,
      context,
      kind: token.access === "read" ? "read" : "write",
      traceSink,
    });

  if (!state.known && !isAbsoluteLike({ pathState, value: token.value })) {
    const protectedDecision = evaluateUncertainRelativeProtectedPath(
      pathState,
      token.value,
      startupCwd,
      protectedPathRules,
      context,
    );
    if (protectedDecision) {
      if (traceSink)
        recordBashPathTrace(
          traceSink,
          pathTraceFromDecision(
            protectedDecision,
            resolveRequestedPath({
              pathState,
              requestedPath: token.value,
              cwd: startupCwd,
            }),
            protectedDecision.matchPath,
            context,
          ),
          protectedDecision.decision,
        );
      return protectedDecision;
    }
    recordNonAuthorableAsk(traceSink, token.value);
    return { decision: "ask", path: token.value, matchPath: token.value };
  }

  const absolutePath = resolveRequestedPath({
    pathState,
    requestedPath: token.value,
    cwd: state.cwd,
  });
  // As the kernel receives it. Drafts and traces keep the normalized path,
  // which is what rules match.
  const operandPath = shellOperandPath({
    pathState,
    value: token.value,
    cwd: state.cwd,
  });
  const decision = evaluatePathByPattern({
    pathState,
    requestedPath: operandPath,
    startupCwd,
    rules:
      token.access === "read"
        ? activePolicy.readPaths
        : activePolicy.writePaths,
    defaultDecision: "allow",
    context,
    protectedPathRules,
  });
  if (traceSink) {
    recordBashPathTrace(
      traceSink,
      pathTraceFromDecision(
        decision,
        decision.decidedPath,
        decision.matchPath,
        context,
        token.access === "read" ? "read" : "write",
      ),
      decision.decision,
    );
  }
  if (decision.decision === "allow") return undefined;
  // Only a `..` makes the normalized path name somewhere else.
  return {
    ...decision,
    path: operandPath.split(path.sep).includes("..")
      ? operandPath
      : absolutePath,
  };
}

/**
 * cd mutates no files, and every later operand is resolved against the
 * tracked cwd and gated individually, so gating the cd target against
 * writePaths would only block navigation, never writes. But cd repositions
 * operand-less readers such as bare `ls`, so the target is gated against
 * readPaths with the `ls` context instead. Dynamic targets and relative
 * targets under an uncertain cwd stay conservative, and protected paths
 * remain off-limits.
 */
function evaluateCdTarget(
  pathState: PathPolicyState,
  token: PathToken,
  state: CwdState,
  startupCwd: string,
  activePolicy: ProfilePolicy,
  protectedPathRules: readonly ProtectedPathRule[],
  resolution: ReturnType<typeof cdResolution>,
  traceSink?: BashPathTraceSink,
): DecisionWithPath | undefined {
  if (token.kind === "dynamic" || namesOtherHome({ value: token.value })) {
    recordNonAuthorableAsk(traceSink, token.value);
    return { decision: "ask", path: token.value, matchPath: token.value };
  }

  const wildcard = operandWildcardError({
    pathState,
    value: token.value,
    cwd: state.cwd,
  });
  if (wildcard)
    return unresolvableOperand({
      pathState,
      error: wildcard,
      cwd: state.cwd,
      value: token.value,
      context: "ls",
      kind: "read",
      traceSink,
    });

  if (!state.known && !isAbsoluteLike({ pathState, value: token.value })) {
    const protectedDecision = evaluateUncertainRelativeProtectedPath(
      pathState,
      token.value,
      startupCwd,
      protectedPathRules,
      "ls",
    );
    if (protectedDecision) {
      if (traceSink)
        recordBashPathTrace(
          traceSink,
          pathTraceFromDecision(
            protectedDecision,
            resolveRequestedPath({
              pathState,
              requestedPath: token.value,
              cwd: startupCwd,
            }),
            protectedDecision.matchPath,
            "ls",
          ),
          protectedDecision.decision,
        );
      return protectedDecision;
    }
    recordNonAuthorableAsk(traceSink, token.value);
    return { decision: "ask", path: token.value, matchPath: token.value };
  }

  // The directory the cd enters, which is what its rules govern. Without
  // `-P`, bash enters the logical spelling when it exists when the command
  // runs, and otherwise the physical one; when the two reach different
  // directories (an unknown destination), both are judged and the stricter
  // decision wins, since commands without a path operand (bare `ls`, `rg`)
  // read whichever bash entered.
  const destination = cdDestination({
    pathState,
    target: token.value,
    cwd: state.cwd,
    resolution,
  });
  const entered = destination.known
    ? [destination.cwd]
    : [
        destination.cwd,
        shellOperandPath({ pathState, value: token.value, cwd: state.cwd }),
      ];
  const { path: absolutePath, decision } = decideEveryPath({
    paths: entered,
    decide: ({ path }) =>
      evaluatePathByPattern({
        pathState,
        requestedPath: path,
        startupCwd,
        rules: activePolicy.readPaths,
        defaultDecision: "allow",
        context: "ls",
        protectedPathRules,
      }),
  });
  if (traceSink) {
    recordBashPathTrace(
      traceSink,
      pathTraceFromDecision(
        decision,
        decision.decidedPath,
        decision.matchPath,
        "ls",
      ),
      decision.decision,
    );
  }
  if (decision.decision === "allow") return undefined;
  return { ...decision, path: absolutePath };
}

/**
 * The deny for a shell operand whose destination cannot be determined
 * before it runs, traced like any other path decision.
 */
function unresolvableOperand({
  pathState,
  error,
  cwd,
  value,
  context,
  kind,
  traceSink,
}: {
  readonly pathState: PathPolicyState;
  readonly error: PathResolutionError;
  readonly cwd: string;
  readonly value: string;
  readonly context: PathContext;
  readonly kind: "read" | "write";
  readonly traceSink: BashPathTraceSink | undefined;
}): DecisionWithPath {
  const matchPath = resolveRequestedPath({
    pathState,
    requestedPath: value,
    cwd,
  });
  const decision = unresolvableDecision({
    pattern: error.filePath,
    guidance: unresolvablePathGuidance({ error }),
    matchPath,
    decidedPath: matchPath,
    pathMatches: [],
  });
  if (traceSink)
    recordBashPathTrace(
      traceSink,
      pathTraceFromDecision(decision, matchPath, matchPath, context, kind),
      decision.decision,
    );
  return { ...decision, path: error.filePath };
}

function evaluateUncertainRelativeProtectedPath(
  pathState: PathPolicyState,
  value: string,
  startupCwd: string,
  protectedPathRules: readonly ProtectedPathRule[],
  context: PathContext,
): DecisionWithPath | undefined {
  // The actual working directory is unknowable after control-flow such as a
  // pipeline containing `cd`. A relative operand can nevertheless name a
  // protected file (notably `.env`) in that directory. Use the startup root
  // solely to apply relative glob rules; no ordinary path rule is evaluated
  // here, because its outcome remains genuinely uncertain.
  const candidate = resolveRequestedPath({
    pathState,
    requestedPath: value,
    cwd: startupCwd,
  });
  const decision = evaluatePathByPattern({
    pathState,
    requestedPath: shellOperandPath({ pathState, value, cwd: startupCwd }),
    startupCwd,
    rules: [],
    defaultDecision: "allow",
    context,
    protectedPathRules,
  });
  return decision.decision === "deny"
    ? { ...decision, path: candidate }
    : undefined;
}

function findCdTarget(command: Command): PathToken | undefined {
  for (const word of command.suffix) {
    const value = staticWordValue(word);
    if (value === undefined) {
      if (isDynamicWord({ word })) {
        return {
          kind: "dynamic",
          value: word.text,
          dynamicRole: "filesystem-reference",
          pos: word.pos,
          end: word.end,
        };
      }
      continue;
    }
    if (value === "-") {
      return {
        kind: "dynamic",
        value,
        dynamicRole: "filesystem-reference",
        pos: word.pos,
        end: word.end,
      };
    }
    if (!value.startsWith("-")) {
      const dynamic = isRunTimeCdTarget({ word });
      return {
        kind: dynamic ? "dynamic" : "filesystem-reference",
        value: dynamic ? word.text : word.value,
        dynamicRole: dynamic ? "filesystem-reference" : undefined,
        pos: word.pos,
        end: word.end,
      };
    }
  }
  // A bare `cd` goes home.
  return {
    kind: "filesystem-reference",
    value: "~",
    pos: command.name?.pos ?? command.pos,
    end: command.name?.end ?? command.end,
  };
}

function collectNestedCommandScripts(command: Command): Script[] {
  const scripts: Script[] = [];
  const collectFromWords = (words: readonly Word[]): void => {
    for (const word of words) {
      for (const part of word.parts ?? []) {
        if (!isCommandScriptPart(part) || !part.script) continue;
        scripts.push(part.script);
      }
    }
  };

  collectFromWords(command.suffix);
  // Assignment prefixes execute their expansions before the command itself.
  // Their values are Words too, but are not command suffixes, so they need
  // explicit traversal to prevent `VALUE=$(reader protected-file)` bypasses.
  for (const assignment of command.prefix) {
    if (assignment.value) collectFromWords([assignment.value]);
    if (assignment.array) collectFromWords(assignment.array);
  }
  return scripts;
}

function containsCwdMutation(node: Node): boolean {
  switch (node.type) {
    case "Statement":
      return containsCwdMutation(node.command);
    case "Command":
      return (
        staticWordValue(node.name) === "cd" ||
        changesCwdUntracked({ command: node })
      );
    case "Pipeline":
    case "AndOr":
      return node.commands.some((nested) => containsCwdMutation(nested));
    case "Subshell":
    case "BraceGroup":
      return node.body.commands.some((statement) =>
        containsCwdMutation(statement.command),
      );
    case "CompoundList":
      return node.commands.some((statement) =>
        containsCwdMutation(statement.command),
      );
    case "If":
      return (
        containsCwdMutation(node.clause) ||
        containsCwdMutation(node.then) ||
        (node.else ? containsCwdMutation(node.else) : false)
      );
    case "While":
      return containsCwdMutation(node.clause) || containsCwdMutation(node.body);
    case "For":
    case "Select":
    case "ArithmeticFor":
      return containsCwdMutation(node.body);
    case "Case":
      return node.items.some((item) => containsCwdMutation(item.body));
    case "Function":
    case "Coproc":
      return containsCwdMutation(node.body);
    default:
      return false;
  }
}

function collectNestedNodes(node: Node): Node[] {
  switch (node.type) {
    case "Statement":
      return [node.command];
    case "If":
      return [node.clause, node.then, ...(node.else ? [node.else] : [])];
    case "While":
      return [node.clause, node.body];
    case "For":
    case "Select":
    case "ArithmeticFor":
      return [node.body];
    case "Case":
      return node.items.map((item: CaseItem) => item.body);
    case "Function":
    case "Coproc":
      return [node.body];
    case "TestCommand":
      return [];
    default:
      return [];
  }
}

/**
 * Resolve any path-pattern rule set with the shared specificity ordering.
 * Callers supply only their fallback and optional rule eligibility predicate;
 * protected and ordinary path policy intentionally differ only at that edge.
 */
function rankPathRules<
  RuleType extends {
    pattern: string;
    decision: string;
    pathMatch?: ReadPathRule["pathMatch"];
    contexts?: readonly PathContext[];
    /** Matched in place of `pattern`; ranking uses `pattern` with `~` expanded. */
    matchPattern?: string;
  },
>(
  pathState: PathPolicyState,
  absolutePath: string,
  startupCwd: string,
  rules: readonly RuleType[],
  context?: PathContext,
): RankedItem<RuleType>[] {
  const relativeMatchPath = policyMatchPath(absolutePath, startupCwd);
  return rankMatchingRules(
    rules,
    (rule) => {
      if (context && rule.contexts && !rule.contexts.includes(context)) {
        return false;
      }
      const pattern = rulePattern({ pathState, rule });
      if (rule.pathMatch !== undefined) {
        const target = path.resolve(startupCwd, pattern);
        const candidate = path.resolve(absolutePath);
        const relative = path.relative(target, candidate);
        return (
          relative === "" ||
          (rule.pathMatch === "subtree" &&
            relative !== ".." &&
            !relative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relative))
        );
      }
      const matchPath = pattern.startsWith("/")
        ? normalizePolicyPath(absolutePath)
        : relativeMatchPath;
      return matchesGlobPattern(pattern, matchPath);
    },
    // Ranked as written, with `~` expanded: `~` is a spelling of the
    // home directory, not a link the agent could re-point.
    (rule) => rankedPathRuleSpecificity({ pathState, rule }),
  );
}

function resolvePathRules<
  RuleType extends {
    pattern: string;
    decision: string;
    pathMatch?: ReadPathRule["pathMatch"];
    contexts?: readonly PathContext[];
    matchPattern?: string;
  },
>(
  pathState: PathPolicyState,
  absolutePath: string,
  startupCwd: string,
  rules: readonly RuleType[],
  defaultDecision: RuleType["decision"],
  isEligible: (rule: RuleType) => boolean = () => true,
  context?: PathContext,
): {
  decision: RuleType["decision"];
  rule?: RuleType;
  matchPath: string;
  ranked: Array<RankedItem<RuleType>>;
} {
  const relativeMatchPath = policyMatchPath(absolutePath, startupCwd);
  const matchPathFor = (rule: RuleType) =>
    rulePattern({ pathState, rule }).startsWith("/")
      ? normalizePolicyPath(absolutePath)
      : relativeMatchPath;
  const ranked = rankPathRules(
    pathState,
    absolutePath,
    startupCwd,
    rules,
    context,
  );
  const winner = ranked.find((rankedRule) => isEligible(rankedRule.item));

  if (!winner) {
    return { decision: defaultDecision, matchPath: relativeMatchPath, ranked };
  }

  return {
    decision: winner.item.decision,
    rule: winner.item,
    matchPath: matchPathFor(winner.item),
    ranked,
  };
}

export function resolveRequestedPath({
  pathState,
  requestedPath,
  cwd,
}: {
  readonly pathState: PathPolicyState;
  readonly requestedPath: string | undefined;
  readonly cwd: string;
}): string {
  if (!requestedPath) return path.resolve(cwd);
  return path.resolve(
    shellOperandPath({ pathState, value: requestedPath, cwd }),
  );
}

/**
 * A shell operand as the kernel receives it: absolute, home-expanded, and
 * with its `..` segments kept. The kernel applies `..` to what the
 * preceding links reach, so `link/../secret` names a sibling of the link's
 * target, not of the link; `canonicalPath` resolves it the same way.
 */
function shellOperandPath({
  pathState,
  value,
  cwd,
}: {
  readonly pathState: PathPolicyState;
  readonly value: string;
  readonly cwd: string;
}): string {
  return joinUnnormalized({
    base: path.resolve(cwd),
    value: expandSessionHome({ pathState, value }),
  });
}

/**
 * An operand whose own text has a shell wildcard before a `..`. The shell
 * expands the wildcard before the kernel applies `..`, so which directory
 * `..` leaves is unknown until the command runs. Only the operand's text
 * is checked: the cwd and home prefixes, and anything the filesystem
 * holds, are never expanded. Quoting is not visible here, so a quoted
 * wildcard character also counts.
 */
export function operandWildcardError({
  pathState,
  value,
  cwd,
}: {
  readonly pathState: PathPolicyState;
  readonly value: string;
  readonly cwd: string;
}): PathResolutionError | undefined {
  const segments = value.split(path.sep);
  const lastUp = segments.lastIndexOf("..");
  if (
    lastUp === -1 ||
    !hasShellWildcard({ value: segments.slice(0, lastUp).join(path.sep) })
  )
    return undefined;
  return new PathResolutionError({
    filePath: shellOperandPath({ pathState, value, cwd }),
    cause: new Error("A wildcard comes before '..'"),
    reason: "wildcard",
  });
}

export function isOutside(absolutePath: string, root: string): boolean {
  const relative = path.relative(root, absolutePath);
  return relative === ""
    ? false
    : relative.startsWith("..") || path.isAbsolute(relative);
}

export function displayPath(absolutePath: string, root: string): string {
  return isOutside(absolutePath, root)
    ? absolutePath
    : path.relative(root, absolutePath) || ".";
}

function policyMatchPath(absolutePath: string, root: string): string {
  const relative = path.relative(root, absolutePath);
  return normalizePolicyPath(relative || ".");
}

function normalizePolicyPath(value: string): string {
  return value.replace(/\\/g, "/");
}

function globToRegExpSource(pattern: string): string {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    const next = pattern[i + 1];
    // A trailing "/**" matches the directory itself as well as every
    // descendant, so the separator and wildcard are optional together.
    if (
      char === "/" &&
      next === "*" &&
      pattern[i + 2] === "*" &&
      i + 3 === pattern.length
    ) {
      source += "(?:/.*)?";
      i += 2;
      continue;
    }
    if (char === "*" && next === "*") {
      const after = pattern[i + 2];
      if (after === "/") {
        source += "(?:.*?/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += escapeRegExp(char);
    }
  }
  return source;
}

/** True when a literal or glob expression can name a protected path. */
export function isProtectedPathExpression({
  pathState,
  token,
  rules,
}: {
  readonly pathState: PathPolicyState;
  readonly token: string;
  readonly rules: readonly ProtectedPathRule[];
}): boolean {
  const normalized = token.replace(/\\/g, "/");
  const candidates = /[?*\[\]]/.test(normalized)
    ? representativeGlobPaths(normalized)
    : [normalized];

  return candidates.some(
    (candidate) =>
      evaluateProtectedPath({
        pathState,
        requestedPath: candidate,
        policy: { protectedPathRules: rules },
      }).decision === "deny",
  );
}

function representativeGlobPaths(pattern: string): string[] {
  const normalized = pattern.replace(/^!/, "").replace(/\\/g, "/");
  const candidates = ["secret", "secret.txt", "secret.json"];
  return candidates.map((wildcard) =>
    normalized
      .replace(/^\*\*\//, "nested/")
      .replace(/\*\*/g, `nested/${wildcard}`)
      .replace(/\*/g, wildcard)
      .replace(/\?/g, "x"),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.*]/g, "\\$&");
}

function isAbsoluteLike({
  pathState,
  value,
}: {
  readonly pathState: PathPolicyState;
  readonly value: string;
}): boolean {
  return path.isAbsolute(expandSessionHome({ pathState, value }));
}

function staticWordValue(word: Word | undefined): string | undefined {
  if (!word || isDynamicWord({ word })) return undefined;
  return word.value;
}

/**
 * A `cd` target whose destination is known only when the shell expands it:
 * a dynamic word, or an unquoted wildcard (`cd aw*` enters whatever the
 * glob matches). Such a target asks and leaves the cwd unknown.
 */
function isRunTimeCdTarget({ word }: { readonly word: Word }): boolean {
  return (
    isDynamicWord({ word }) ||
    hasUnquotedWildcard({ word }) ||
    isLiteralTildeTarget({ word }) ||
    isAssignmentTildeTarget({ word }) ||
    isUnparsedBraceTarget({ word }) ||
    isCdpathTarget({ word })
  );
}

/**
 * The characters of `word` the shell sees unquoted: each quoted part and
 * each backslash escape becomes `_`, so only syntax Bash would act on stays.
 */
function unquotedText({ word }: { readonly word: Word }): string {
  const mask = ({ text }: { readonly text: string }) =>
    text.replace(/\\./gs, "_");
  if (word.parts === undefined) return mask({ text: word.text });
  return word.parts
    .map((part) => (part.type === "Literal" ? mask({ text: part.text }) : "_"))
    .join("");
}

/**
 * Whether Bash tilde-expands `word` as an assignment-like argument.
 * Outside POSIX mode Bash expands an unquoted `~` after the first `=` and
 * after each `:` of such a word, so `cd x=~/..` enters `x=$HOME/..` while
 * the value reads `x=~/..`.
 */
function isAssignmentTildeTarget({ word }: { readonly word: Word }): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=(?:.*:)?~/.test(unquotedText({ word }));
}

/**
 * Whether `word` holds a brace expansion that unbash leaves as text. Its
 * brace scanner gives up on any whitespace, quoted or not, so
 * `{a,'b c'}` stays one word while Bash expands it. Bash pairs nested
 * braces (`{a,'b c'{}}`), so any unquoted `{` followed by a `,` or `..`
 * and then a `}` counts; a brace Bash would leave alone only over-asks.
 */
function isUnparsedBraceTarget({ word }: { readonly word: Word }): boolean {
  return /\{.*(?:,|\.\.).*\}/s.test(unquotedText({ word }));
}

/**
 * Whether `word` starts with a `~` that Bash leaves literal. Bash expands
 * a leading `~` only when no character of its prefix (up to the first
 * slash) is quoted, so `'~/x'`, `\~/x` and `~"/x"` name a directory called
 * `~`; the value alone would read as home and credit the wrong cwd.
 */
function isLiteralTildeTarget({ word }: { readonly word: Word }): boolean {
  return (
    word.value.startsWith("~") &&
    word.text !== "~" &&
    !word.text.startsWith("~/") &&
    // `~name` is another user's home; `namesOtherHome` handles it.
    !/^~[^/"'\\]/.test(word.text)
  );
}

/**
 * Whether Bash may resolve `word` through `CDPATH`, which Guard does not
 * model: a relative target whose first component is not `.` or `..`, while
 * the inherited `CDPATH` is set. `CDPATH` is read from the process
 * environment at call time, since Bash inherits it; unlike `~`, which
 * expands under the session home fixed at load.
 */
function isCdpathTarget({ word }: { readonly word: Word }): boolean {
  const [first] = word.value.split("/");
  return (
    Boolean(process.env.CDPATH) &&
    !word.value.startsWith("/") &&
    !word.value.startsWith("~") &&
    first !== "." &&
    first !== ".." &&
    !word.value.startsWith("-")
  );
}

function isCommandScriptPart(
  part: WordPart,
): part is CommandExpansionPart | ProcessSubstitutionPart {
  return (
    part.type === "CommandExpansion" || part.type === "ProcessSubstitution"
  );
}
