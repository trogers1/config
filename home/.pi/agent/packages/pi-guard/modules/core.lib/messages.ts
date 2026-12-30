/** Denial reasons, policy steering, and the Bash command-rule stage. */
import {
  extractShellCommandEntries,
  isDateDisplayCommand,
  type ShellCommandEntry,
  isXcodeDevelopmentCommand,
  matchesCommandPattern,
  normalizeCommandForDecision,
} from "../shell/parse";
import {
  type Decision,
  type PathArgumentRole,
  type ProfilePolicy,
  type Rule,
} from "../policyHelpers";
import {
  commandPatternSpecificity,
  rankMatchingRules,
  type RankedItem,
} from "../ruleSpecificity";
import {
  pathPatternCovers,
  rankedPathRuleSpecificity,
  type PathPolicyState,
} from "../shell/pathPolicy";
import { terminalSafeText } from "./terminalText";

export type PolicyDecision = {
  decision: Decision;
  rule?: Rule;
};

export const ansi = {
  black: (value: string) => `\x1b[30m${value}\x1b[0m`,
  red: (value: string) => `\x1b[31m${value}\x1b[0m`,
  green: (value: string) => `\x1b[32m${value}\x1b[0m`,
  yellow: (value: string) => `\x1b[33m${value}\x1b[0m`,
  blue: (value: string) => `\x1b[34m${value}\x1b[0m`,
  magenta: (value: string) => `\x1b[35m${value}\x1b[0m`,
  cyan: (value: string) => `\x1b[36m${value}\x1b[0m`,
  white: (value: string) => `\x1b[37m${value}\x1b[0m`,
  bold: (value: string) => `\x1b[1m${value}\x1b[0m`,
  dim: (value: string) => `\x1b[2m${value}\x1b[0m`,
} as const;

const defaultPolicy: ProfilePolicy = {
  tools: {
    bash: [{ pattern: "*", decision: "ask" }],
  },
  readPaths: [{ pattern: "*", decision: "allow" }],
  writePaths: [{ pattern: "*", decision: "allow" }],
};

/** Reasons Guard gives the agent for a policy denial. */
export const denialReasons = {
  pathPolicy: ({
    toolName,
    displayedPath,
  }: {
    readonly toolName: string;
    readonly displayedPath: string;
  }) => `${toolName} denied by policy for path: ${displayedPath}`,
  explicitCommandRule: "Command denied by explicit rule.",
  customToolPolicy: ({ toolName }: { readonly toolName: string }) =>
    `${toolName} denied by custom tool policy.`,
  /** No custom-tool rule matched, and the profile denies implicit ASKs. */
  customToolImplicitAskDenied: ({ toolName }: { readonly toolName: string }) =>
    `${toolName} denied: no custom tool policy matched and this profile denies implicit permission requests.`,
  /** A command that did not parse completely, under a profile denying implicit ASKs. */
  bashParseErrorImplicitAskDenied:
    "Bash command denied: it could not be classified completely and this profile denies implicit permission requests.",
  annotatedPathPolicy: ({
    toolName,
    argument,
    displayedPath,
  }: {
    readonly toolName: string;
    readonly argument: string;
    readonly displayedPath: string;
  }) =>
    `${toolName} denied by policy for path argument '${argument}': ${displayedPath}`,
  /** An annotated argument the call passes as something other than paths. */
  annotatedArgumentNotPath: ({
    toolName,
    argument,
    role,
  }: {
    readonly toolName: string;
    readonly argument: string;
    readonly role: PathArgumentRole;
  }) =>
    `${toolName} denied: argument '${argument}' is annotated as ${role} but is not a path string or an array of path strings.`,
  /** A write outside a subagent's declared scope. */
  outsideSubagentScope: ({
    toolName,
    displayedPath,
  }: {
    readonly toolName: string;
    readonly displayedPath: string;
  }) =>
    `${toolName} denied: path is outside PI_SUBAGENT_PERMISSIBLE_GLOBS: ${displayedPath}`,
} as const;

/** Introduces the path a request reaches through links, in ASK prompts. */
export const reachedPathHeading = "Through links, it reaches:";

/** The Bash command-rule stage alone: the most specific matching rule. */
export function decideBashCommand({
  pathState,
  command,
  policy = defaultPolicy,
}: {
  readonly pathState: PathPolicyState;
  readonly command: string;
  readonly policy?: ProfilePolicy;
}): Decision {
  return evaluateBash({
    pathState,
    segment: command,
    activePolicy: policy,
  }).decision;
}

/**
 * The raw shell segments of a command that rules decide: those with a
 * command left after normalization. The gate and the parsed-segment display
 * both use it, so they agree on which segments count.
 */
export function decisionSegmentEntries({
  command,
}: {
  readonly command: string;
}): ShellCommandEntry[] {
  return extractShellCommandEntries(command).filter(({ text }) =>
    Boolean(normalizeCommandForDecision(text)),
  );
}

/**
 * Where a segment runs: the directory the gate's `cd` tracking reaches,
 * or undefined when it cannot tell.
 */
export type SegmentLocation = {
  readonly cwd: string | undefined;
  readonly startupCwd: string;
};

/** One shell segment, raw: rules match its normalized form. */
export function evaluateBash({
  pathState,
  segment,
  activePolicy,
  location,
}: {
  /** Expands a `~` in a rule's `cwd` (`loadPathPolicies`). */
  readonly pathState: PathPolicyState;
  readonly segment: string;
  readonly activePolicy: ProfilePolicy;
  /** Absent when no directory is known: cwd-scoped rules see it as unknown. */
  readonly location?: SegmentLocation;
}): PolicyDecision {
  const winner = rankCommandRules({
    pathState,
    segment,
    rules: activePolicy.tools.bash ?? [],
    location,
  })[0];
  return {
    decision: winner?.item.decision ?? "ask",
    rule: winner?.item,
  };
}

const argumentPolicies = {
  "date-display": isDateDisplayCommand,
  "xcode-development": isXcodeDevelopmentCommand,
} satisfies Record<
  NonNullable<Rule["argumentPolicy"]>,
  (args: { command: string }) => boolean
>;

/**
 * Rules matching one raw shell segment, most specific first. Patterns match
 * the normalized command; an argument policy checks the raw segment.
 */
export function rankCommandRules({
  pathState,
  segment,
  rules,
  location,
}: {
  readonly pathState: PathPolicyState;
  readonly segment: string;
  readonly rules: readonly Rule[];
  readonly location?: SegmentLocation;
}): RankedItem<Rule>[] {
  const command = normalizeCommandForDecision(segment);
  return rankMatchingRules(
    rules,
    (rule) =>
      matchesCommandPattern(rule.pattern, command) &&
      (rule.argumentPolicy === undefined ||
        argumentPolicies[rule.argumentPolicy]({ command: segment })) &&
      matchesRuleCwd({ pathState, rule, location }),
    (rule) => ({
      ...commandPatternSpecificity(rule.pattern),
      ...(rule.cwd === undefined
        ? {}
        : {
            scope: rankedPathRuleSpecificity({
              pathState,
              rule: { pattern: rule.cwd },
            }),
          }),
    }),
  );
}

/**
 * Whether a rule's `cwd` covers where the segment runs. A directory the
 * gate cannot tell (`cd "$DIR"`) could be anywhere, so a scoped rule may
 * still ask or deny there but never allow or unsandbox.
 */
function matchesRuleCwd({
  pathState,
  rule,
  location,
}: {
  readonly pathState: PathPolicyState;
  readonly rule: Rule;
  readonly location: SegmentLocation | undefined;
}): boolean {
  if (rule.cwd === undefined) return true;
  if (location?.cwd === undefined)
    return rule.decision !== "allow" && rule.sandbox !== "off";
  return pathPatternCovers({
    pathState,
    pattern: rule.cwd,
    decision: rule.decision,
    directory: location.cwd,
    startupCwd: location.startupCwd,
  });
}

/** Whether a normalized command only changes directory. */
export function isCdCommand({
  command,
}: {
  readonly command: string;
}): boolean {
  return /^cd(?:\s|$)/.test(command);
}

/** The gate's per-segment command decisions, for a denial reason. */
export function formatParsedCommands({
  commands,
  decisions,
}: {
  readonly commands: readonly string[];
  readonly decisions: readonly PolicyDecision[];
}): string {
  if (commands.length === 0) return ansi.dim("(no parsed command segments)");
  return commands
    .map((command, index) => {
      const decision = decisions[index]?.decision;
      if (decision === undefined)
        throw new Error(`No command decision for segment '${command}'`);
      return `${String(index + 1).padStart(2, " ")}. [${formatDecision(decision)}] ${command}`;
    })
    .join("\n");
}

export function formatDecision(decision: Decision): string {
  if (decision === "allow") return ansi.blue("allow");
  if (decision === "ask") return ansi.yellow("ask");
  return ansi.red("deny");
}

/** Append every involved rule's distinct guidance to a denial reason. */
export function appendPolicySteering({
  reason,
  rules,
}: {
  readonly reason: string;
  readonly rules: ReadonlyArray<Pick<Rule, "guidance"> | undefined>;
}): string {
  const guidance = uniqueNonEmpty(rules.map((rule) => rule?.guidance));
  if (guidance.length === 0) return reason;
  // Guidance is multiline, so separate each rule's block with a blank line.
  // It is authored text, so escape each line rather than the newlines.
  const shown = guidance.map((block) =>
    block
      .split("\n")
      .map((text) => terminalSafeText({ text }))
      .join("\n"),
  );
  return `${reason}\n\nPolicy guidance:\n${shown.join("\n\n")}`;
}

function uniqueNonEmpty(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values
        .map((value) => value?.trim())
        .filter((value): value is string => Boolean(value)),
    ),
  ];
}
