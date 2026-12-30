/** `/permissions explain`: the gate's decisions, explained. */
import {
  decideEveryPath,
  decideBashPathReferences,
  protectedPathGuidance,
  rankedPathRuleSpecificity,
  type PathPolicyState,
} from "../shell/pathPolicy";
import { resolveToolPaths } from "../shell/toolPath";
import { type Posture } from "../posture";
import {
  bashRuleScope,
  formatBashRuleScope,
  isCompositionFragmentName,
  type BashRuleScope,
  type Decision,
  type DurableDecision,
  type PathRule,
  type ProfilePolicy,
  type ProtectedPathRule,
  type ImplicitAskDecision,
  type Rule,
  decisionStrictness,
} from "../policyHelpers";
import {
  type RankedItem,
  type Specificity,
  type TiebreakReason,
} from "../ruleSpecificity";
import type { RawProfileConfig } from "../profileConfig";
import { builtinCompositionChain } from "../profiles.lib";
import type { ReadPathMatch } from "../ruleEditorDomain";
import { effectivePathAnalysisSegments, decideBash } from "./bashDecision";
import {
  decidePath,
  decidePathScope,
  decideProtectedPath,
} from "./pathDecision";
import {
  customToolRules,
  decideCustomToolCall,
  absentAnnotatedArgumentNotice,
  noPathProtectionNotice,
  rankCustomToolRules,
} from "./customToolDecision";
import { rankCommandRules } from "./messages";
import {
  operationPathContext,
  searchToolBlockedReason,
  type Operation,
} from "./operations";
import { terminalSafeText } from "./terminalText";
import { hasReadPathContext } from "../policyHelpers";

/**
 * What an explanation decides: the operation an adapter mapped the request
 * to, decided exactly as the gate decides it, and the tool name and input as
 * the user typed them, for display.
 */
type ExplainedRequest = {
  readonly operation: Operation;
  readonly tool: string;
  readonly input: string;
};

export function explainSubagentScope({
  pathState,
  profile,
  operation,
  tool,
  input,
  startupCwd,
  cwd,
  policy,
  subagentPermissibleRules,
}: ExplainedRequest & {
  readonly pathState: PathPolicyState;
  readonly profile: string;
  readonly startupCwd: string;
  readonly cwd: string;
  readonly policy: ProfilePolicy;
  readonly subagentPermissibleRules: Rule[] | undefined;
}): PermissionExplanation | undefined {
  if (!subagentPermissibleRules) return undefined;

  let matchedRule: Rule | undefined;
  if (operation.kind === "shell") {
    const scopedPolicy = {
      ...policy,
      readPaths: subagentPermissibleRules,
      writePaths: subagentPermissibleRules,
    };
    const decision = decideBashPathReferences({
      pathState,
      commandSegments: effectivePathAnalysisSegments(operation.command),
      startupCwd,
      cwd,
      activePolicy: scopedPolicy,
      protectedPathRules: policy.protectedPathRules ?? [],
    });
    if (!decision || decision.decision === "allow") return undefined;
    matchedRule = decision.rule;
  } else if (
    operation.kind === "path" &&
    !hasReadPathContext({ context: operation.context })
  ) {
    const { context } = operation;
    const { decision } = decideEveryPath({
      paths: resolveToolPaths({
        pathState,
        requestedPath: operation.path,
        cwd,
        context,
      }),
      decide: ({ path }) =>
        decidePathScope({
          pathState,
          policy,
          context,
          path,
          startupCwd,
          scopeRules: subagentPermissibleRules,
        }),
    });
    if (decision.decision === "allow") return undefined;
    matchedRule = decision.rule;
  } else {
    return undefined;
  }

  const winner = matchedRule
    ? {
        pattern: matchedRule.pattern,
        decision: matchedRule.decision,
        score: rankedPathRuleSpecificity({ pathState, rule: matchedRule }),
        index: subagentPermissibleRules.indexOf(matchedRule),
      }
    : undefined;
  return {
    tool,
    input,
    profile,
    compositionChain: [],
    decision: "deny",
    winner,
    matches: winner ? [winner] : [],
    protectedOverride: undefined,
    notes: [
      "PI_SUBAGENT_PERMISSIBLE_GLOBS narrows this subagent to its declared paths and denies this request.",
    ],
    fallback: "deny",
  };
}

/** A rule as explained; a Bash rule also carries its whole scope. */
type RuleExplanation = BashRuleScope & {
  pathMatch?: ReadPathMatch | undefined | "glob";
  pattern: string;
  decision: Decision;
  score: Specificity;
  index: number;
  tiebreak?: TiebreakReason;
};

type DisplayableRule = BashRuleScope & {
  decision: Decision;
  pattern?: string;
  match?: Record<string, string>;
  pathMatch?: ReadPathMatch | undefined;
};

/** A Bash rule's scope as shown after its pattern, safe for a terminal. */
function displayedScope({ rule }: { readonly rule: RuleExplanation }): string {
  return terminalSafeText({
    text: formatBashRuleScope({ scope: bashRuleScope({ rule }) }),
  });
}

export type PermissionExplanation = {
  tool: string;
  input: string;
  profile: string;
  compositionChain: string[];
  decision: Decision;
  winner?: RuleExplanation;
  matches: RuleExplanation[];
  pathWinner?: RuleExplanation;
  pathMatches?: RuleExplanation[];
  protectedOverride?: {
    decision: DurableDecision;
    pattern: string;
    guidance?: string;
  };
  protectedMatches?: RuleExplanation[];
  notes: string[];
  fallback: Decision;
};

/**
 * Explain a decision exactly as the permission gate makes it: composition
 * decides allow, deny, or ASK, and a session posture resolves a remaining ASK.
 */
export function explainPermission({
  posture,
  ...request
}: Parameters<typeof explainComposedDecision>[0] & {
  readonly posture?: Posture;
}): PermissionExplanation {
  const explanation = explainComposedDecision(request);
  if (explanation.decision !== "ask" || posture === undefined)
    return explanation;
  return {
    ...explanation,
    decision: posture,
    notes: [
      ...explanation.notes,
      `This session's ${posture} posture resolves the remaining ASK to ${posture}.`,
    ],
  };
}

export function explainComposedDecision({
  pathState,
  policy,
  profileName,
  operation,
  tool,
  input,
  cwd,
  startupCwd = cwd,
  rawConfig,
  implicitAskDecision = "ask",
  scopeRules,
}: ExplainedRequest & {
  /** The session's loaded path policies (`loadPathPolicies`). */
  readonly pathState: PathPolicyState;
  readonly policy: ProfilePolicy;
  readonly profileName: string;
  readonly cwd: string;
  readonly startupCwd?: string;
  /**
   * The profile file the policy was resolved from, or `undefined` when there
   * is none. The caller supplies it; explain never reads the file itself.
   */
  readonly rawConfig: RawProfileConfig | undefined;
  /** The profile's resolved implicit-ASK decision ("ask" without transforms). */
  readonly implicitAskDecision?: ImplicitAskDecision;
  /** The subagent write scope, which annotated write paths must stay in. */
  readonly scopeRules?: readonly Rule[];
}): PermissionExplanation {
  const compositionChain = resolveCompositionChain({ profileName, rawConfig });

  if (operation.kind === "shell") {
    return explainBashPermission({
      pathState,
      policy,
      profileName,
      input: operation.command,
      cwd,
      startupCwd,
      compositionChain,
      implicitAskDecision,
      allowUnsandboxed: scopeRules === undefined,
    });
  }

  // The gate blocks Pi's grep before any rule is read, for every profile.
  if (operation.kind === "search") {
    return {
      tool,
      input,
      profile: profileName,
      compositionChain,
      decision: "deny",
      winner: undefined,
      matches: [],
      protectedOverride: undefined,
      notes: [searchToolBlockedReason],
      fallback: "deny",
    };
  }

  if (operation.kind === "path") {
    const context = operationPathContext({ operation });
    const fallback: Decision = "allow";
    const paths = resolveToolPaths({
      pathState,
      requestedPath: operation.path,
      cwd,
      context,
    });
    const { path: absolutePath, decision: decided } = decideEveryPath({
      paths,
      decide: ({ path }) =>
        decidePath({ pathState, policy, context, path, startupCwd }),
    });
    // The gate's own evaluation, so the explanation follows links and
    // reports an unresolvable path exactly as enforcement decides them:
    // the protected stage alone, then every rule on both paths.
    const protectedStage = decideProtectedPath({
      pathState,
      policy,
      context,
      path: absolutePath,
      startupCwd,
    });
    const ranked = decided.trace?.pathMatches;
    if (ranked === undefined)
      throw new Error(`Path evaluation returned no trace for ${absolutePath}`);
    const winner = ranked[0];
    const protectedRanked = protectedStage.trace?.protectedMatches;
    if (protectedRanked === undefined)
      throw new Error(`Path evaluation returned no trace for ${absolutePath}`);
    const protectedWinner = protectedRanked[0];
    const protectedOverride =
      protectedStage.decision === "deny"
        ? protectedPathLayerDecision(protectedStage).protectedOverride
        : protectedWinner
          ? protectedOverrideExplanation({ rule: protectedWinner.item })
          : undefined;

    return {
      tool,
      input,
      profile: profileName,
      compositionChain,
      decision: decided.decision,
      winner: winner ? ruleExplanation(winner) : undefined,
      matches: ranked.map(ruleExplanation),
      protectedOverride,
      protectedMatches: protectedRanked.map(ruleExplanation),
      notes:
        paths.length > 1
          ? [
              `Pi reads this path as any of several existing names, so the strictest decision applies: ${absolutePath} (of ${paths.join(", ")}).`,
            ]
          : [],
      fallback,
    };
  }

  // The custom-tool gate's own decision: annotated path arguments first,
  // then rules, with an unmatched call resolved as the implicit ASK.
  if (operation.kind !== "customTool")
    throw new Error(
      `/permissions explain cannot decide a ${operation.kind} operation`,
    );
  const ranked = rankCustomToolRules(
    input,
    customToolRules({ policy, toolName: operation.toolName }),
  );
  const winner = ranked[0];
  const decided = decideCustomToolCall({
    pathState,
    toolName: operation.toolName,
    input: operation.input,
    policy,
    implicitAskDecision,
    cwd,
    startupCwd,
    scopeRules,
  });
  const pathProtected =
    policy.toolPathArguments !== undefined &&
    Object.hasOwn(policy.toolPathArguments, operation.toolName);
  return {
    tool,
    input,
    profile: profileName,
    compositionChain,
    decision: decided.kind,
    winner: winner ? ruleExplanation(winner) : undefined,
    matches: ranked.map(ruleExplanation),
    protectedOverride: undefined,
    notes: [
      ...(winner
        ? []
        : [
            `No custom tool policy matched '${tool}'; the implicit ASK resolves as ${implicitAskDecision}.`,
          ]),
      ...(decided.kind === "deny" ? [decided.reason] : []),
      ...(decided.kind === "ask"
        ? decided.askPaths.map(
            ({ argument, path, decision }) =>
              `Path argument '${argument}' asks: ${path} (matched ${decision.matchPath})`,
          )
        : []),
      ...decided.absentArguments.map((absent) =>
        absentAnnotatedArgumentNotice(absent),
      ),
      ...(pathProtected
        ? []
        : [noPathProtectionNotice({ toolName: operation.toolName })]),
    ],
    fallback: implicitAskDecision,
  };
}

type BashSegmentExplanation = {
  segment: string;
  command: string;
  decision: Decision;
  winner?: RankedItem<Rule>;
  matches: RankedItem<Rule>[];
};

type BashPathLayerDecision = {
  decision: Decision;
  decidedBy: "protected-path" | "path-rule";
  protectedOverride?: PermissionExplanation["protectedOverride"];
  pathRule?: { decision: Decision; pattern: string; guidance?: string };
};

function explainBashPermission({
  pathState,
  policy,
  profileName,
  input,
  cwd,
  startupCwd,
  compositionChain,
  implicitAskDecision,
  allowUnsandboxed,
}: {
  readonly pathState: PathPolicyState;
  readonly policy: ProfilePolicy;
  readonly profileName: string;
  readonly input: string;
  readonly cwd: string;
  readonly startupCwd: string;
  readonly compositionChain: string[];
  readonly implicitAskDecision: ImplicitAskDecision;
  readonly allowUnsandboxed: boolean;
}): PermissionExplanation {
  // The same resolution, in the same order, as gateBash.
  const { resolution, evaluation } = decideBash({
    pathState,
    command: input,
    startupCwd,
    cwd,
    activePolicy: policy,
    implicitAskDecision,
    allowUnsandboxed,
  });
  if (evaluation === undefined)
    return {
      tool: "bash",
      input,
      profile: profileName,
      compositionChain,
      decision: "deny",
      winner: undefined,
      matches: [],
      protectedOverride: undefined,
      notes: [resolution.reason],
      fallback: "ask",
    };
  const commands = evaluation.commands.length > 0 ? evaluation.commands : [""];
  const segments = evaluation.commands.length > 0 ? evaluation.segments : [""];
  const rules = policy.tools.bash ?? [];
  const fallback: Decision = "ask";
  const { protectedPathDecision, pathDecision, pathTrace } = evaluation;
  const pathLayer = protectedPathDecision
    ? protectedPathLayerDecision(protectedPathDecision)
    : pathDecision && pathDecision.decision !== "allow"
      ? {
          decision: pathDecision.decision,
          decidedBy: "path-rule" as const,
          pathRule: {
            decision: pathDecision.decision,
            pattern: pathDecision.rule?.pattern ?? pathDecision.matchPath,
            guidance: pathDecision.rule?.guidance,
          },
        }
      : undefined;

  const segmentExplanations: BashSegmentExplanation[] = commands.map(
    (command, index) => {
      const segment = segments[index];
      if (segment === undefined)
        throw new Error(`Bash evaluation has no raw segment for '${command}'`);
      const ranked = rankCommandRules({
        pathState,
        segment,
        rules,
        location: { cwd: evaluation.segmentCwds[index], startupCwd },
      });
      const winner = ranked[0];
      return {
        segment: command,
        command,
        decision: evaluation.commandDecisions[index]?.decision ?? fallback,
        winner,
        matches: ranked,
      };
    },
  );

  const mostRestrictiveCommand = segmentExplanations.reduce(
    (most, current) =>
      decisionStrictness[current.decision] > decisionStrictness[most.decision]
        ? current
        : most,
    segmentExplanations[0],
  );

  const finalDecision: Decision = resolution.kind;
  const decidedBy =
    resolution.kind === "allow" ? "command-rule" : resolution.decidedBy;

  const bashPathExplanation = pathTrace
    ? {
        protectedMatches: pathTrace.protectedMatches.map(ruleExplanation),
        pathWinner: pathTrace.pathMatches[0]
          ? ruleExplanation(pathTrace.pathMatches[0])
          : undefined,
        pathMatches: pathTrace.pathMatches.map(ruleExplanation),
        protectedOverride: pathTrace.protectedMatches[0]
          ? protectedOverrideExplanation({
              rule: pathTrace.protectedMatches[0].item,
            })
          : undefined,
      }
    : {
        protectedMatches: undefined,
        pathWinner: undefined,
        pathMatches: undefined,
        protectedOverride: undefined,
      };

  const notes: string[] = [];
  if (segmentExplanations.length > 1) {
    notes.push(
      `Compound command with ${segmentExplanations.length} segments; showing the most restrictive decision.`,
    );
  }
  // Notes follow the shared resolution, so they cannot contradict it.
  if (resolution.kind === "deny") notes.push(resolution.reason);
  if (decidedBy === "path-rule" && pathLayer?.pathRule) {
    notes.push(
      `Bash path-reference rule: [${pathLayer.pathRule.decision}] ${terminalSafeText({ text: pathLayer.pathRule.pattern })}`,
    );
  }

  if (allowUnsandboxed && resolution.kind !== "deny" && evaluation.unsandboxed)
    notes.push(
      'Runs outside the kernel sandbox: a sandbox "off" rule decides this lone literal command (after at most one cd &&), with no redirects, expansions or wrappers.',
    );

  if (resolution.kind === "ask" && resolution.decidedBy === "parse-error")
    notes.push(
      "Shell parse/classification errors require approval before policy evaluation of ordinary rules; non-interactive execution blocks.",
    );

  return {
    tool: "bash",
    input,
    profile: profileName,
    compositionChain,
    decision: finalDecision,
    winner:
      decidedBy === "command-rule" && mostRestrictiveCommand.winner
        ? ruleExplanation(mostRestrictiveCommand.winner)
        : undefined,
    matches: mostRestrictiveCommand.matches.map(ruleExplanation),
    protectedOverride:
      pathLayer?.protectedOverride ?? bashPathExplanation.protectedOverride,
    protectedMatches: bashPathExplanation.protectedMatches,
    pathWinner: bashPathExplanation.pathWinner,
    pathMatches: bashPathExplanation.pathMatches,
    notes,
    fallback,
  };
}

/**
 * A profile's composition chain cannot be explained from the profile file
 * the caller supplied: a profile it names is not defined there, or its
 * `extends` chain returns to itself. The loader rejects both, so this means
 * the file and the policy being explained disagree.
 */
type CompositionChainFailure = {
  /** The profile being explained. */
  readonly explainedProfile: string;
  /** The undefined profile, or the profile where the cycle closes. */
  readonly offendingProfile: string;
} & (
  | { readonly reason: "cycle" }
  | {
      readonly reason: "missing-definition";
      /** The profile whose `extends` names the undefined one, if any. */
      readonly extendedBy: string | undefined;
    }
);

export class CompositionChainError extends Error {
  readonly explainedProfile: CompositionChainFailure["explainedProfile"];
  readonly offendingProfile: CompositionChainFailure["offendingProfile"];
  readonly reason: CompositionChainFailure["reason"];

  constructor(failure: CompositionChainFailure) {
    const { explainedProfile, offendingProfile } = failure;
    super(
      `Cannot explain profile '${explainedProfile}': ${
        failure.reason === "cycle"
          ? `its extends chain returns to '${offendingProfile}'`
          : failure.extendedBy === undefined
            ? "it is not defined in the supplied profile configuration"
            : `'${failure.extendedBy}' extends '${offendingProfile}', which is not defined in the supplied profile configuration`
      }`,
    );
    this.name = "CompositionChainError";
    this.explainedProfile = explainedProfile;
    this.offendingProfile = offendingProfile;
    this.reason = failure.reason;
  }
}

function resolveCompositionChain({
  profileName,
  rawConfig,
}: {
  readonly profileName: string;
  readonly rawConfig: RawProfileConfig | undefined;
}): string[] {
  const definitions = rawConfig?.profiles;
  const resolving = new Set<string>();

  const resolve = ({
    name,
    extendedBy,
  }: {
    readonly name: string;
    readonly extendedBy: string | undefined;
  }): string[] => {
    const builtinChain = builtinCompositionChain({ name });
    if (builtinChain) return [...builtinChain];
    if (isCompositionFragmentName({ name })) {
      return [name];
    }

    if (resolving.has(name))
      throw new CompositionChainError({
        reason: "cycle",
        explainedProfile: profileName,
        offendingProfile: name,
      });
    const definition =
      definitions !== undefined && Object.hasOwn(definitions, name)
        ? definitions[name]
        : undefined;
    if (definition === undefined)
      throw new CompositionChainError({
        reason: "missing-definition",
        explainedProfile: profileName,
        offendingProfile: name,
        extendedBy,
      });

    resolving.add(name);
    const chain = [
      ...(definition.extends ?? []).flatMap((parent) =>
        resolve({ name: parent, extendedBy: name }),
      ),
      ...(definition.transforms ?? []),
      `custom profile: ${name}`,
    ];
    resolving.delete(name);
    return chain;
  };

  return resolve({ name: profileName, extendedBy: undefined });
}

function ruleExplanation<T extends DisplayableRule>(
  ranked: RankedItem<T>,
): RuleExplanation {
  return {
    pattern:
      ranked.item.pattern ??
      (ranked.item.match ? JSON.stringify(ranked.item.match) : "(catch-all)"),
    pathMatch: ranked.item.pathMatch ?? "glob",
    decision: ranked.item.decision,
    score: ranked.score,
    index: ranked.index,
    tiebreak: ranked.tiebreak,
    ...bashRuleScope({ rule: ranked.item }),
  };
}

/** Explain a protected winner with the guidance a deny would return. */
function protectedOverrideExplanation({
  rule,
}: {
  readonly rule: ProtectedPathRule;
}): NonNullable<PermissionExplanation["protectedOverride"]> {
  return {
    decision: rule.decision,
    pattern: rule.pattern,
    guidance:
      rule.decision === "deny"
        ? protectedPathGuidance({ authoredGuidance: rule.guidance })
        : rule.guidance,
  };
}

function protectedPathLayerDecision(decision: {
  rule?: PathRule;
  matchPath: string;
}): BashPathLayerDecision {
  return {
    decision: "deny",
    decidedBy: "protected-path",
    protectedOverride: {
      decision: "deny",
      pattern: decision.rule?.pattern ?? decision.matchPath,
      guidance: decision.rule?.guidance,
    },
  };
}

/** The lines every explanation opens with. */
function explanationHeader({
  profile,
  compositionChain,
  tool,
  input,
  decision,
}: Pick<
  PermissionExplanation,
  "profile" | "compositionChain" | "tool" | "input" | "decision"
>): string[] {
  return [
    `Profile: ${terminalSafeText({ text: profile })}`,
    ...(compositionChain.length > 0
      ? [
          `Composition: ${compositionChain.map((text) => terminalSafeText({ text })).join(" → ")}`,
        ]
      : []),
    `Tool: ${tool}`,
    `Input: ${input}`,
    `Decision: ${decision}`,
  ];
}

/** An explanation for a search the gate denies before evaluating it. */
export function formatSearchExclusionDenial({
  profile,
  tool,
  input,
  reason,
}: {
  readonly profile: string;
  readonly tool: string;
  readonly input: string;
  readonly reason: string;
}): string {
  return [
    ...explanationHeader({
      profile,
      compositionChain: [],
      tool,
      input,
      decision: "deny",
    }),
    "",
    reason,
  ].join("\n");
}

export function formatExplanation(explanation: PermissionExplanation): string {
  const lines = explanationHeader(explanation);

  if (explanation.protectedOverride) {
    const label =
      explanation.protectedOverride.decision === "deny"
        ? "Protected-layer override"
        : "Protected-layer winner";
    lines.push(
      `${label}: ${explanation.protectedOverride.decision} (${terminalSafeText({ text: explanation.protectedOverride.pattern })})`,
    );
    if (explanation.protectedOverride.guidance) {
      // Guidance is multiline; keep every line inside the override block.
      lines.push(
        "  guidance:",
        ...explanation.protectedOverride.guidance
          .split("\n")
          .map((line) =>
            line ? `    ${terminalSafeText({ text: line })}` : "",
          ),
      );
    }
  }

  if (explanation.protectedMatches?.length) {
    lines.push("Protected matches:");
    for (const match of explanation.protectedMatches) {
      lines.push(
        `  [${match.decision}] ${terminalSafeText({ text: match.pattern })} (segments=${match.score.literalSegments}, chars=${match.score.literalCharacters}, index=${match.index})`,
      );
    }
  }

  if (explanation.winner) {
    const winner = explanation.winner;
    const tiebreak = winner.tiebreak ? ` (tiebreak: ${winner.tiebreak})` : "";
    lines.push(
      `Winner: [${winner.decision}] ${terminalSafeText({ text: winner.pattern })}${displayedScope({ rule: winner })} (pathMatch=${winner.pathMatch ?? "glob"}, segments=${winner.score.literalSegments}, chars=${winner.score.literalCharacters}, index=${winner.index})${tiebreak}`,
    );
  }

  if (explanation.pathWinner) {
    const winner = explanation.pathWinner;
    lines.push(
      `Path-layer winner: [${winner.decision}] ${terminalSafeText({ text: winner.pattern })} (pathMatch=${winner.pathMatch ?? "glob"}, segments=${winner.score.literalSegments}, chars=${winner.score.literalCharacters}, index=${winner.index})`,
    );
  }

  if (explanation.pathMatches?.length) {
    lines.push("Path matches:");
    for (const match of explanation.pathMatches) {
      lines.push(
        `  [${match.decision}] ${terminalSafeText({ text: match.pattern })} (segments=${match.score.literalSegments}, chars=${match.score.literalCharacters}, index=${match.index})`,
      );
    }
  }

  if (explanation.matches.length > 0) {
    lines.push("Matches:");
    for (const match of explanation.matches) {
      lines.push(
        `  [${match.decision}] ${terminalSafeText({ text: match.pattern })}${displayedScope({ rule: match })} (segments=${match.score.literalSegments}, chars=${match.score.literalCharacters}, index=${match.index})`,
      );
    }
  } else {
    lines.push(
      `Matches: (none — falling back to default ${explanation.fallback})`,
    );
  }

  if (explanation.notes.length > 0) {
    lines.push("Notes:");
    for (const note of explanation.notes) {
      lines.push(`  - ${note}`);
    }
  }

  return lines.join("\n");
}
