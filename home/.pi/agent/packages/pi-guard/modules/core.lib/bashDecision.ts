/** The Bash decision: every stage the Bash gate and its explanation use. */
import {
  hasShellWildcard,
  matchesCommandPattern,
  matchesUnsandboxedPattern,
  normalizeCommandForDecision,
  shellQuote,
  splitShellCommands,
  unsandboxedInvocation,
} from "../shell/parse";
import { classifyShell } from "../shell/classify";
import {
  analyzeBashPathReferences,
  commandLocations,
  decideBashPathReferences,
  decideProtectedBashPathReferences,
  resolveRequestedPath,
  type BashPathReferenceTrace,
  type PathPolicyState,
} from "../shell/pathPolicy";
import { validateReadCommands } from "../shell/readCommands";
import {
  type ProfilePolicy,
  type ImplicitAskDecision,
  type Rule,
} from "../policyHelpers";
import type { PolicyDecision } from "./messages";
import { searchWithRipgrepGuidance } from "./operations";
import { terminalSafeText } from "./terminalText";
import {
  appendPolicySteering,
  denialReasons,
  decisionSegmentEntries,
  evaluateBash,
  formatDecision,
  formatParsedCommands,
  isCdCommand,
  reachedPathHeading,
} from "./messages";

function isOpaqueInterpreterCommand(command: string): boolean {
  // These flags place program source in an argument. Optional interpreter
  // flags (for example `node --input-type=module -e`) remain part of the
  // invocation rather than becoming shell path operands.
  return /^(?:env\s+)?(?:node(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:-e|--eval|-p|--print)|python(?:3)?(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:-c|--command)|ruby\s+(?:-e|--eval)|perl\s+(?:-e|--eval))\b/.test(
    command.trim(),
  );
}

/** Detect shell composition while ignoring quoted interpreter source. */
function hasShellControlSyntax(command: string): boolean {
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const character of command) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (
      character === ";" ||
      character === "|" ||
      character === "&" ||
      character === "{" ||
      character === "}" ||
      character === "(" ||
      character === ")" ||
      character === "`" ||
      character === "<" ||
      character === ">"
    ) {
      return true;
    }
  }
  return false;
}

function pathAnalysisSegments(command: string): string[] {
  // A plain semicolon list has unconditional, current-shell CWD semantics.
  // Keep structured constructs intact so the AST analyzer can preserve scope
  // and reject uncertain control flow conservatively. Structured constructs
  // also use semicolons, so detect their keywords as well as their operators.
  const structuredShellKeywords =
    /\b(?:if|then|else|elif|fi|case|esac|for|select|while|until|do|done|function|time|coproc)\b/;
  if (
    command.includes(";") &&
    !/[(){}|&$`]/.test(command) &&
    !structuredShellKeywords.test(command)
  ) {
    return splitShellCommands(command);
  }
  return [command];
}

/**
 * Interpreter source is opaque to the shell path parser, but only for that
 * individual command segment. Later shell commands must still be analyzed.
 */
export function effectivePathAnalysisSegments(command: string): string[] {
  return pathAnalysisSegments(command).map((segment) =>
    isOpaqueInterpreterCommand(segment) ? "" : segment,
  );
}

/** Deny a Bash command that reaches outside a subagent's declared scope. */
export function decideBashScope({
  pathState,
  command,
  startupCwd,
  cwd,
  policy,
  subagentPermissibleRules,
}: {
  readonly pathState: PathPolicyState;
  readonly command: string;
  readonly startupCwd: string;
  readonly cwd: string;
  readonly policy: ProfilePolicy;
  readonly subagentPermissibleRules: Rule[] | undefined;
}) {
  if (!subagentPermissibleRules) return undefined;
  // Bash operands are gated by writePaths, while cd targets follow readPaths;
  // replace both so navigation cannot escape the declared scope either.
  const scopedPolicy = {
    ...policy,
    readPaths: subagentPermissibleRules,
    writePaths: subagentPermissibleRules,
  };
  const decision = decideBashPathReferences({
    pathState,
    commandSegments: effectivePathAnalysisSegments(command),
    startupCwd,
    cwd,
    activePolicy: scopedPolicy,
    protectedPathRules: policy.protectedPathRules ?? [],
  });
  if (!decision || decision.decision === "allow") return undefined;

  return {
    block: true as const,
    reason: appendPolicySteering({
      reason: `Bash path reference denied: path is outside PI_SUBAGENT_PERMISSIBLE_GLOBS.\n\nPath:\n${decision.path}\n\nMatched policy path:\n${decision.matchPath}`,
      rules: [decision.rule],
    }),
  };
}

export type BashGateEvaluation = {
  parseErrors: ReturnType<typeof classifyShell>["errors"];
  commands: string[];
  /** The raw shell segments `commands` normalizes, index for index. */
  segments: string[];
  /**
   * The directory each segment runs in, index for index, or undefined when
   * the gate's `cd` tracking cannot tell.
   */
  segmentCwds: Array<string | undefined>;
  segmentsWithoutOutputRedirects: Array<string | undefined>;
  protectedPathDecision: ReturnType<typeof decideProtectedBashPathReferences>;
  readValidationError: string | undefined;
  pathDecision: ReturnType<typeof decideBashPathReferences>;
  pathTrace?: BashPathReferenceTrace;
  pathTraces: readonly BashPathReferenceTrace[];
  nonAuthorableAsks: readonly string[];
  commandDecisions: PolicyDecision[];
  /**
   * Whether the command runs outside the kernel sandbox: it parsed
   * cleanly into the one shape `unsandboxedInvocation` accepts, a
   * `sandbox: "off"` rule decided every segment but `cd`, and that rule
   * names the parsed invocation word for word.
   */
  unsandboxed: boolean;
};

/**
 * Evaluate every policy stage used by Bash enforcement without interacting
 * with the user. Both `gateBash` and `/permissions explain` consume this
 * result so the displayed first gate cannot drift from the real gate.
 */
function evaluateBashGate(
  pathState: PathPolicyState,
  command: string,
  startupCwd: string,
  cwd: string,
  activePolicy: ProfilePolicy,
): BashGateEvaluation {
  const parseErrors = classifyShell(command).errors;
  const entries = decisionSegmentEntries({ command });
  const segments = entries.map(({ text }) => text);
  const commands = segments.map(normalizeCommandForDecision);
  const locations = commandLocations({ pathState, command, startupCwd, cwd });
  const segmentCwds = entries.map(({ pos }) => {
    const state = locations.find((location) => location.pos === pos)?.state;
    return state?.known ? state.cwd : undefined;
  });
  const pathSegments = effectivePathAnalysisSegments(command);
  const protectedPathDecision = decideProtectedBashPathReferences({
    pathState,
    commandSegments: pathSegments,
    startupCwd,
    cwd,
    protectedPathRules: activePolicy.protectedPathRules ?? [],
  });
  // Inline interpreter source is not shell syntax and can contain arbitrary
  // filesystem APIs. The kernel sandbox, rather than a brittle source parser,
  // contains it. Mixed shell composition is rejected before this evaluation.
  const readValidationError = isOpaqueInterpreterCommand(command)
    ? undefined
    : validateReadCommands({
        pathState,
        command,
        commandSegments: commands,
        protectedPathRules: activePolicy.protectedPathRules ?? [],
      });
  // A path-level deny must win over an earlier ask.
  const pathRequest = {
    pathState,
    commandSegments: pathSegments,
    startupCwd,
    cwd,
    activePolicy,
    protectedPathRules: activePolicy.protectedPathRules ?? [],
  };
  const deniedPathAnalysis = analyzeBashPathReferences({
    ...pathRequest,
    stopOnAsk: false,
  });
  const pathAnalysis = deniedPathAnalysis.decision
    ? deniedPathAnalysis
    : analyzeBashPathReferences(pathRequest);
  const pathDecision = deniedPathAnalysis.decision ?? pathAnalysis.decision;
  const pathTrace = deniedPathAnalysis.decision
    ? deniedPathAnalysis.trace
    : (pathAnalysis.trace ?? deniedPathAnalysis.trace);
  const commandDecisions =
    segments.length > 0
      ? segments.map((segment, index) =>
          evaluateBash({
            pathState,
            segment,
            activePolicy,
            location: { cwd: segmentCwds[index], startupCwd },
          }),
        )
      : [evaluateBash({ pathState, segment: "", activePolicy })];
  // The rule matcher sees normalized segment text, which can hide
  // redirects, wrappers, expansions and word boundaries; only a literal
  // command in the one supported shape, matched by its parsed words, runs
  // as the rule names it.
  const invocation =
    parseErrors.length === 0 ? unsandboxedInvocation({ command }) : undefined;
  const offRules = commandDecisions.flatMap(({ rule }) =>
    rule?.sandbox === "off" ? [rule] : [],
  );
  const unsandboxed =
    invocation !== undefined &&
    offRules.length > 0 &&
    commandDecisions.every(
      ({ rule }, index) =>
        rule?.sandbox === "off" ||
        isCdCommand({ command: commands[index] ?? "" }),
    ) &&
    offRules.every(({ pattern }) =>
      matchesUnsandboxedPattern({ pattern, invocation }),
    );
  // Keep the decision's short-circuit semantics, but collect the complete
  // concrete trace separately for the request-level ASK editor. This avoids
  // re-analyzing (and potentially resolving relative paths differently) in
  // the UI callback.
  const allPathAnalysis = analyzeBashPathReferences({
    ...pathRequest,
    stopOnAsk: false,
  });
  const pathTraces = allPathAnalysis.traces;
  const nonAuthorableAsks = [
    ...new Set([
      ...pathAnalysis.nonAuthorableAsks,
      ...allPathAnalysis.nonAuthorableAsks,
    ]),
  ];

  return {
    parseErrors,
    commands,
    segments,
    segmentCwds,
    segmentsWithoutOutputRedirects: entries.map(
      ({ withoutOutputRedirects }) => withoutOutputRedirects,
    ),
    protectedPathDecision,
    readValidationError,
    pathDecision,
    pathTrace,
    pathTraces,
    nonAuthorableAsks,
    commandDecisions,
    unsandboxed,
  };
}

/** The text of a Bash ASK; every agent-supplied value is shown inert. */
export function formatBashAskMessage({
  command,
  evaluation,
  implicitAskDecision,
}: {
  command: string;
  evaluation: BashGateEvaluation;
  implicitAskDecision: ImplicitAskDecision;
}): string {
  const shownCommand = ({ index }: { readonly index: number }) =>
    terminalSafeText({
      text: evaluation.commands[index] ?? "(no parsed command)",
    });
  const reasons: string[] = [];
  if (implicitAskDecision !== "allow") {
    reasons.push(
      ...evaluation.parseErrors.map(
        (error) =>
          `- Parse uncertainty at offset ${error.pos}: ${terminalSafeText({ text: error.message })}`,
      ),
      ...evaluation.nonAuthorableAsks.map(
        (reference) =>
          `- Dynamic or opaque filesystem reference: ${terminalSafeText({ text: reference })}`,
      ),
    );
  }
  evaluation.commandDecisions.forEach(({ decision, rule }, index) => {
    if (decision !== "ask") return;
    reasons.push(
      `- Command ${shownCommand({ index })}: ${
        rule
          ? `matched ASK rule: ${terminalSafeText({ text: rule.pattern })}`
          : "no command rule matched (default ASK)"
      }`,
    );
  });
  reasons.push(
    ...evaluation.pathTraces
      .filter((trace) => trace.decision === "ask")
      .map(
        (trace) =>
          `- ${trace.kind} path · context ${trace.context}: ${terminalSafeText({ text: trace.path })}${trace.reachedPath === undefined ? "" : `\n  ${reachedPathHeading} ${terminalSafeText({ text: trace.reachedPath })}`}\n  Matched: ${terminalSafeText({ text: trace.matchPath })}`,
      ),
  );
  const segments = evaluation.commandDecisions.map(
    ({ decision }, index) =>
      `${index + 1}. [${formatDecision(decision)}] ${shownCommand({ index })}`,
  );
  return `Overall decision: ASK\n\nReasons approval is required:\n${reasons.join("\n")}\n\nRaw command:\n${terminalSafeText({ text: command })}\n\nCommand-rule decisions only:\n${segments.join("\n") || "(no parsed command segments)"}`;
}

/**
 * The Bash gate's complete decision, before any prompt. Both `gateBash` and
 * `/permissions explain` use it, so the explained decision and its order of
 * checks cannot drift from enforcement.
 */
type BashGateResolution =
  | {
      readonly kind: "deny";
      readonly decidedBy:
        | "opaque-interpreter"
        | "protected-path"
        | "read-validation"
        | "path-rule"
        | "command-rule"
        | "parse-error"
        | "opaque-path"
        | "mixed-unsandboxed";
      /** The complete block reason, including policy steering. */
      readonly reason: string;
    }
  /** Shell parse uncertainty left as an ASK after composition. */
  | { readonly kind: "ask"; readonly decidedBy: "parse-error" }
  /** Path or command ASK rules left after composition. */
  | {
      readonly kind: "ask";
      readonly decidedBy: "path-rule" | "command-rule";
      readonly askPaths: readonly BashPathReferenceTrace[];
    }
  | { readonly kind: "allow" };

/** A resolution, plus the evaluation it came from when one ran. */
export type ResolvedBashGate =
  | {
      /** Refused before evaluation: the command is never parsed. */
      readonly resolution: BashGateResolution & { readonly kind: "deny" };
      readonly evaluation: undefined;
    }
  | {
      readonly resolution: BashGateResolution;
      readonly evaluation: BashGateEvaluation;
    };

export function decideBash({
  pathState,
  command,
  startupCwd,
  cwd,
  activePolicy,
  implicitAskDecision,
  allowUnsandboxed = true,
}: {
  /** The session's loaded path policies (`loadPathPolicies`). */
  readonly pathState: PathPolicyState;
  readonly command: string;
  readonly startupCwd: string;
  readonly cwd: string;
  readonly activePolicy: ProfilePolicy;
  readonly implicitAskDecision: ImplicitAskDecision;
  readonly allowUnsandboxed?: boolean;
}): ResolvedBashGate {
  if (isOpaqueInterpreterCommand(command) && hasShellControlSyntax(command))
    return {
      resolution: {
        kind: "deny",
        decidedBy: "opaque-interpreter",
        reason:
          "Opaque interpreter commands cannot be combined with shell control syntax; split the interpreter invocation from subsequent shell commands.",
      },
      evaluation: undefined,
    };
  const evaluation = evaluateBashGate(
    pathState,
    command,
    startupCwd,
    cwd,
    activePolicy,
  );
  const resolution = resolveBashEvaluation({
    command,
    evaluation,
    implicitAskDecision,
  });
  if (
    allowUnsandboxed &&
    resolution.kind !== "deny" &&
    evaluation.parseErrors.length === 0 &&
    !evaluation.unsandboxed
  ) {
    const matched = new Set<string>();
    const retries = new Set<string>();
    for (const [index, original] of evaluation.segments.entries()) {
      const directory = evaluation.segmentCwds[index];
      const winningOffRule =
        evaluation.commandDecisions[index]?.rule?.sandbox === "off";
      if (winningOffRule) matched.add(original);
      // Look through trailing output redirects for guidance only. When the
      // original cwd is uncertain, a literal rule cwd can anchor a retry,
      // but only a fresh evaluation can establish an unsandboxed match.
      const segment =
        evaluation.segmentsWithoutOutputRedirects[index] ?? original;
      const candidateDirectories =
        directory === undefined
          ? (activePolicy.tools.bash ?? []).flatMap((rule) =>
              rule.sandbox === "off" &&
              rule.cwd !== undefined &&
              !hasShellWildcard({ value: rule.cwd }) &&
              matchesCommandPattern(
                rule.pattern,
                normalizeCommandForDecision(segment),
              )
                ? [
                    resolveRequestedPath({
                      pathState,
                      requestedPath: rule.cwd,
                      cwd: startupCwd,
                    }),
                  ]
                : [],
            )
          : winningOffRule || segment !== original
            ? [directory]
            : [];
      for (const directory of new Set(candidateDirectories)) {
        const retry =
          directory === cwd
            ? segment
            : `cd ${shellQuote({ value: directory })} && ${segment}`;
        // A scoped match inside a compound call does not prove that an
        // isolated retry (including its new cd) will pass the same gate.
        if (terminalSafeText({ text: retry }) !== retry) continue;
        const standalone = decideBash({
          pathState,
          command: retry,
          startupCwd,
          cwd,
          activePolicy,
          implicitAskDecision,
          allowUnsandboxed: false,
        });
        if (
          standalone.resolution.kind !== "deny" &&
          standalone.evaluation?.unsandboxed
        ) {
          matched.add(segment);
          retries.add(retry);
        }
      }
    }
    if (matched.size > 0) {
      return {
        resolution: {
          kind: "deny",
          decidedBy: "mixed-unsandboxed",
          reason: [
            'Bash call blocked before execution: this call combines a command configured for sandbox "off" with other shell syntax. No command ran.',
            ...[...matched].map(
              (segment) => `  Matched: ${terminalSafeText({ text: segment })}`,
            ),
            ...(retries.size > 0
              ? [
                  "",
                  "Retry each of these in its own Bash call, exactly as shown:",
                  ...[...retries].map((retry) => `  ${retry}`),
                ]
              : [
                  "",
                  "Guard could not verify an exact retry. Check the command and its working directory with /permissions explain.",
                ]),
            "Do not add setup commands, pipes, or redirects. Inspect output or logs in a separate call.",
          ].join("\n"),
        },
        evaluation,
      };
    }
  }
  return { resolution, evaluation };
}

function resolveBashEvaluation({
  command,
  evaluation,
  implicitAskDecision,
}: {
  readonly command: string;
  readonly evaluation: BashGateEvaluation;
  readonly implicitAskDecision: ImplicitAskDecision;
}): BashGateResolution {
  const {
    parseErrors,
    protectedPathDecision,
    readValidationError,
    pathDecision,
    commandDecisions: decisions,
  } = evaluation;
  if (protectedPathDecision)
    return {
      kind: "deny",
      decidedBy: "protected-path",
      reason: appendPolicySteering({
        reason: `Bash path reference denied by protected-path policy.\n\nRaw command:\n${command}\n\nPath:\n${protectedPathDecision.path}\n\nMatched protected path:\n${protectedPathDecision.matchPath}`,
        rules: [protectedPathDecision.rule],
      }),
    };
  if (readValidationError)
    return {
      kind: "deny",
      decidedBy: "read-validation",
      reason: `Shell read command denied: ${readValidationError}\n\nUse Pi's read tool for concrete files, or find followed by explicit read calls. ${searchWithRipgrepGuidance}`,
    };
  if (pathDecision?.decision === "deny")
    return {
      kind: "deny",
      decidedBy: "path-rule",
      reason: appendPolicySteering({
        reason: `Bash path reference denied by policy.\n\nRaw command:\n${command}\n\nParsed command segments:\n${formatParsedCommands({ commands: evaluation.commands, decisions })}\n\nPath:\n${pathDecision.path}\n\nMatched policy path:\n${pathDecision.matchPath}`,
        rules: [pathDecision.rule],
      }),
    };
  // Complete command denies before presenting any path ASK. A save flow must
  // never suggest that an unrelated path rule can override this deny.
  if (decisions.some(({ decision }) => decision === "deny"))
    return {
      kind: "deny",
      decidedBy: "command-rule",
      reason: appendPolicySteering({
        reason: `${denialReasons.explicitCommandRule}\n\nRaw command:\n${command}\n\nParsed command segments:\n${formatParsedCommands({ commands: evaluation.commands, decisions })}`,
        rules: decisions
          .filter(({ decision }) => decision === "deny")
          .map(({ rule }) => rule),
      }),
    };
  // Parse uncertainty is a synthesized, non-authorable ASK that composition
  // resolves first. An implicit allow resolves only that synthesized ASK, so
  // continue below to enforce any explicit ASK rules.
  if (parseErrors.length > 0 && implicitAskDecision === "deny")
    return {
      kind: "deny",
      decidedBy: "parse-error",
      reason: denialReasons.bashParseErrorImplicitAskDenied,
    };
  if (parseErrors.length > 0 && implicitAskDecision === "ask")
    return { kind: "ask", decidedBy: "parse-error" };
  if (evaluation.nonAuthorableAsks.length > 0 && implicitAskDecision === "deny")
    return {
      kind: "deny",
      decidedBy: "opaque-path",
      reason: `Bash command denied: it has dynamic or opaque path references and this profile denies implicit permission requests.\n\nNon-authorable path uncertainty:\n${evaluation.nonAuthorableAsks.join("\n")}`,
    };
  // An implicit allow resolves only the synthesized path ASK. Explicit path
  // and command ASK rules still require approval.
  const implicitPathAsk =
    pathDecision?.decision === "ask" &&
    evaluation.nonAuthorableAsks.includes(pathDecision.path);
  const askPaths = evaluation.pathTraces.filter(
    (trace) => trace.decision === "ask",
  );
  const pathAsk =
    pathDecision?.decision === "ask" &&
    !(implicitPathAsk && implicitAskDecision === "allow");
  if (
    pathAsk ||
    askPaths.length > 0 ||
    decisions.some(({ decision }) => decision === "ask")
  )
    return {
      kind: "ask",
      decidedBy: pathAsk || askPaths.length > 0 ? "path-rule" : "command-rule",
      askPaths,
    };
  return { kind: "allow" };
}
