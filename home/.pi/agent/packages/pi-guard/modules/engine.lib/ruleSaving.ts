import {
  applyProfileRuleChanges,
  displayPath,
  ProfileConfigConflictError,
  type AskRuleCandidate,
  type BashPathReferenceTrace,
  type RuntimeInputs,
} from "../core.lib/index";
import {
  bashRuleIdentityKey,
  bashRuleScope,
  formatBashRuleScope,
  type DurableDecision,
  type OrdinaryPathRuleKind,
  type PathRule,
} from "../policyHelpers";
import type { ProfileMutationTarget } from "../profileConfig";
import type { createProfileRefresh } from "./profiles";
import { isUserOwnedProfile, type SessionState } from "./state";
import type {
  PendingRuleChangeDraft,
  SaveOffer,
  SessionSurface,
} from "./types";

/** The commands that ask, each with the rule that matched it, if any. */
export type AskCommands = Extract<SaveOffer, { kind: "bash" }>["commands"];

// Candidates are the same row exactly when this matches: a Bash command
// with a different scope, or a path with a different match mode, is a
// different rule.
export function askCandidateIdentity({
  candidate,
}: {
  readonly candidate: AskRuleCandidate;
}): string {
  return candidate.kind === "bash"
    ? `bash\0${bashRuleIdentityKey({ pattern: candidate.requestedValue, scope: candidate.scope })}`
    : `${candidate.kind}\0${candidate.context}\0${candidate.requestedValue}\0${candidate.pathMatch ?? "glob"}`;
}

function pathRuleMatchMode({
  rule,
}: {
  readonly rule: PathRule | undefined;
}): Extract<AskRuleCandidate, { kind: OrdinaryPathRuleKind }>["pathMatch"] {
  return rule && "pathMatch" in rule ? rule.pathMatch : undefined;
}

/** What an ASK prompt shows and replaces for the path rule that asked. */
export function matchedPathRuleFields({
  rule,
}: {
  readonly rule: PathRule | undefined;
}): Pick<
  Extract<AskRuleCandidate, { kind: OrdinaryPathRuleKind }>,
  "pathMatch" | "matchedRule" | "matchedPattern"
> {
  return {
    pathMatch: pathRuleMatchMode({ rule }),
    matchedRule: rule ? `${rule.pattern} → ${rule.decision}` : undefined,
    matchedPattern: rule?.pattern,
  };
}

/**
 * The editor rows an ASK offers to save, derived from what was asked: the
 * traced path references, the evaluated commands, or the pending draft when
 * neither names anything. Pure: every input is explicit.
 */
export function deriveAskCandidates({
  draft,
  commands,
  pathTraces,
  displayRoot,
}: {
  readonly draft: PendingRuleChangeDraft;
  readonly commands: AskCommands | undefined;
  readonly pathTraces: readonly BashPathReferenceTrace[];
  /** The session root that path patterns are displayed relative to. */
  readonly displayRoot: string;
}): AskRuleCandidate[] {
  const candidates: AskRuleCandidate[] = [];
  const seen = new Set<string>();
  const addCandidate = ({
    candidate,
  }: {
    readonly candidate: AskRuleCandidate;
  }): void => {
    const identity = askCandidateIdentity({ candidate });
    if (seen.has(identity)) return;
    seen.add(identity);
    candidates.push(candidate);
  };
  // Enforcement evaluates ordinary path policy before command policy, so
  // retain that same stable ordering in the combined change set.
  for (const trace of pathTraces) {
    if (trace.decision !== "ask") continue;
    addCandidate({
      candidate: {
        kind: trace.kind,
        context: trace.context,
        requestedValue: trace.path,
        initialPattern: displayPath(trace.path, displayRoot),
        currentDecision: "ask",
        ...matchedPathRuleFields({ rule: trace.pathMatches[0]?.item }),
        source: { tool: "bash", role: `${trace.context} path reference` },
      },
    });
  }
  for (const { pattern, rule } of commands ??
    (draft.kind === "bash" ? [{ pattern: draft.pattern }] : [])) {
    const scope = rule === undefined ? undefined : bashRuleScope({ rule });
    addCandidate({
      candidate: {
        kind: "bash",
        requestedValue: pattern,
        initialPattern: pattern,
        currentDecision: "ask",
        // Not `matchedPattern`: that is the pattern a save replaces, and
        // this row saves the command text.
        matchedRule:
          rule === undefined || scope === undefined
            ? undefined
            : `${rule.pattern}${formatBashRuleScope({ scope })} → ${rule.decision}`,
        scope,
      },
    });
  }
  if (candidates.length === 0) {
    const kind = draft.kind;
    candidates.push(
      kind === "bash"
        ? {
            kind,
            requestedValue: draft.requestedValue ?? draft.pattern,
            initialPattern: draft.pattern,
            currentDecision: "ask",
            matchedRule: draft.matchedRule,
            matchedPattern: draft.matchedPattern,
          }
        : {
            kind,
            pathMatch: draft.pathMatch,
            context:
              draft.contexts?.[0] ?? (kind === "read" ? "read" : "write"),
            requestedValue: draft.requestedValue ?? draft.pattern,
            initialPattern: draft.pattern,
            currentDecision: "ask",
            matchedRule: draft.matchedRule,
            matchedPattern: draft.matchedPattern,
            source: { tool: draft.source ?? kind },
          },
    );
  }
  return candidates;
}

/**
 * Saves rules an ASK offered, over one session's state. It persists the drafts
 * to the active profile and then refreshes the session onto the saved
 * revision; the caller decides what to do with the outcome. `state` is read
 * when a save runs, never earlier.
 */
export function createRuleSaving({
  state,
  runtime,
  profileConfigPath,
  refresh,
}: {
  readonly state: SessionState;
  readonly runtime: RuntimeInputs;
  readonly profileConfigPath: string | undefined;
  readonly refresh: Pick<
    ReturnType<typeof createProfileRefresh>,
    "refreshOrPreserveConfiguration"
  >;
}) {
  /** Resolves true only when the rules were saved and the session adopted them. */
  async function saveDecisions({
    drafts,
    surface,
  }: {
    readonly drafts: ReadonlyArray<{
      readonly draft: PendingRuleChangeDraft;
      readonly decision: DurableDecision;
      readonly guidance?: string;
    }>;
    readonly surface: SessionSurface;
  }): Promise<boolean> {
    const profile = state.activeProfile;
    try {
      // Persistent decisions may change only the active user-owned source
      // profile. Authoritative built-ins and composed profiles cannot create
      // ineffective children which would immediately lose profile selection.
      const userOwned = isUserOwnedProfile({ state, profile });
      if (!userOwned) {
        surface.notify({
          level: "error",
          message: `Cannot save a permission decision: active profile '${profile}' is not user-owned. Switch to or edit a user-owned profile first.`,
        });
        return false;
      }
      const target: ProfileMutationTarget = { mode: "update", profile };

      // The active user-owned profile and its rules are one mutation, so a
      // failed write cannot leave a partial durable permission update behind.
      applyProfileRuleChanges({
        runtimeInputs: runtime,
        configPath: profileConfigPath,
        expectedRevision: state.profileConfigRevision,
        target,
        changes: drafts.map(({ draft, decision, guidance }) => {
          const common = {
            pattern: draft.pattern,
            replacePattern: draft.replacePattern,
            decision,
            guidance,
          };
          if (draft.kind === "bash")
            return { ...common, kind: draft.kind, scope: draft.scope };
          if (draft.kind === "read")
            return {
              ...common,
              kind: draft.kind,
              contexts: draft.contexts,
              pathMatch: draft.pathMatch,
            };
          if (draft.pathMatch !== undefined)
            throw new Error(
              "Write permission changes cannot specify a read-path match mode.",
            );
          return { ...common, kind: draft.kind, contexts: draft.contexts };
        }),
      });
      const effectCounts = new Map<string, number>();
      for (const { draft, decision } of drafts) {
        const layer =
          draft.kind === "bash"
            ? "Bash"
            : draft.kind === "read"
              ? "read-path"
              : "write-path";
        const effect = `${layer} ${decision}`;
        effectCounts.set(effect, (effectCounts.get(effect) ?? 0) + 1);
      }
      const effects = [...effectCounts]
        .map(([effect, count]) => `${count} ${effect}`)
        .join(", ");
      // Awaited here so the catch below still sees a rejection.
      return await refresh.refreshOrPreserveConfiguration({
        surface,
        selectionIntent: {
          kind: "post-save",
          intended: profile,
          message: ({ profile: selectedProfile }) =>
            `Saved ${effects} to ${selectedProfile}.`,
        },
      });
    } catch (error) {
      if (error instanceof ProfileConfigConflictError)
        await refresh.refreshOrPreserveConfiguration({ surface });
      surface.notify({
        level: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  return { saveDecisions };
}
