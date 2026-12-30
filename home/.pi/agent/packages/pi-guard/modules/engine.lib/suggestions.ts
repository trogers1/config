import {
  decideCustomToolCall,
  decidePath,
  displayPath,
  evaluateBash,
  type AskRuleCandidate,
} from "../core.lib/index";
import { bashRuleScope, type DecisionSuggestion } from "../policyHelpers";
import { matchedPathRuleFields } from "./ruleSaving";
import type { SessionState } from "./state";

/** The rule(s) a recorded ASK could save. */
type SavableSuggestion = Exclude<DecisionSuggestion, { kind: "none" }>;

export type RecordedSuggestion = {
  /** The profile the request was recorded under. */
  readonly profile: string;
  /** Where the request ran; directory-scoped rules depend on it. */
  readonly cwd: string;
  readonly suggestion: SavableSuggestion;
};

/**
 * A recorded suggestion rebuilt against the current policy of its profile:
 * rows that no longer ask are dropped, and matched rules and scopes come only
 * from that policy, never from the record. Undefined when nothing still asks.
 */
export function currentSuggestion({
  state,
  startupCwd,
  profile,
  cwd,
  suggestion,
}: RecordedSuggestion & {
  readonly state: Pick<SessionState, "policyConfig" | "pathPolicyState">;
  /** The session root that relative path rules resolve against. */
  readonly startupCwd: string;
}): SavableSuggestion | undefined {
  if (!Object.hasOwn(state.policyConfig.profiles, profile))
    // The profile is gone, so nothing can be saved to it; show the recorded
    // rows without their stale matched rules.
    return suggestion.kind === "custom"
      ? suggestion
      : {
          kind: "rules",
          candidates: suggestion.candidates.map((candidate) => ({
            ...candidate,
            matchedRule: undefined,
            matchedPattern: undefined,
          })),
        };
  const { policy } = state.policyConfig.profiles[profile];
  const pathState = state.pathPolicyState;
  if (suggestion.kind === "custom") {
    const decided = decideCustomToolCall({
      pathState,
      toolName: suggestion.toolName,
      input: suggestion.input,
      policy,
      // Only rules count: the runtime fallback is not something to save.
      implicitAskDecision: "ask",
      cwd,
      startupCwd,
    });
    return decided.kind === "ask" && decided.askPaths.length === 0
      ? suggestion
      : undefined;
  }
  const candidates = suggestion.candidates.flatMap(
    (candidate): AskRuleCandidate[] => {
      if (candidate.kind === "bash") {
        const { decision, rule } = evaluateBash({
          pathState,
          segment: candidate.requestedValue,
          activePolicy: policy,
          // The Bash gate anchors relative rules at the session cwd.
          location: { cwd, startupCwd: cwd },
        });
        // A sandbox "off" rule is never saved from a request (`gateBash`).
        if (decision !== "ask" || rule?.sandbox === "off") return [];
        return [
          {
            ...candidate,
            // A live Bash row's pattern is its request; never trust a
            // recorded pattern that differs from what was re-checked.
            initialPattern: candidate.requestedValue,
            scope: rule === undefined ? undefined : bashRuleScope({ rule }),
            matchedRule: undefined,
            matchedPattern: undefined,
          },
        ];
      }
      const decision = decidePath({
        pathState,
        policy,
        context: candidate.context,
        path: candidate.requestedValue,
        startupCwd,
      });
      if (decision.decision !== "ask") return [];
      return [
        {
          ...candidate,
          requestedValue: decision.decidedPath,
          initialPattern: displayPath(decision.decidedPath, startupCwd),
          ...matchedPathRuleFields({
            rule: decision.trace?.pathMatches[0]?.item,
          }),
        },
      ];
    },
  );
  return candidates.length === 0 ? undefined : { kind: "rules", candidates };
}
