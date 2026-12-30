import {
  appendPolicySteering,
  decideBash,
  decideCustomToolCall,
  decideEveryPath,
  decidePath,
  decidePathScope,
  denialReasons,
  displayPath,
  formatBashAskMessage,
  formatCustomToolAskMessage,
  operationPathContext,
  reachedPathHeading,
  resolveToolPaths,
  terminalSafeText,
  type BashGateEvaluation,
  type BashPathReferenceTrace,
  type Operation,
  type PathPolicyState,
} from "../core.lib/index";
import type { PostureReader } from "../posture";
import {
  hasReadPathContext,
  type DecisionOutcome,
  type ImplicitAskDecision,
  type ProfilePolicy,
  type Rule,
} from "../policyHelpers";
import {
  explicitBashPermissionTitle,
  gateBlockReasons,
  invalidPermissionsReason,
  parseErrorBashPermissionTitle,
  PERMISSION_BLOCK_PREFIX,
  unsavableReasons,
} from "./constants";
import { matchedPathRuleFields } from "./ruleSaving";
import type {
  Approval,
  AskRequest,
  CallBlock,
  GateDecision,
  OperationApprover,
  PendingRuleChangeDraft,
  RecordGateDecision,
  RefreshAfterUiAwait,
  SaveOffer,
} from "./types";

/** The gate wants the whole tool call evaluated again from the start. */
export type RestartOperation = {
  readonly restart: true;
  readonly block?: false;
  readonly reason?: undefined;
};
function restartOperation(): RestartOperation {
  return { restart: true };
}
export function isRestartOperation(value: unknown): value is RestartOperation {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "restart") === true
  );
}

/** Mark every tool-call denial with a machine-readable, stable prefix. */
export function markPermissionBlock<
  T extends { block?: boolean; reason?: string } | undefined,
>(result: T): T {
  if (
    result?.block &&
    result.reason &&
    !result.reason.startsWith(PERMISSION_BLOCK_PREFIX)
  ) {
    return {
      ...result,
      reason: `${PERMISSION_BLOCK_PREFIX}${result.reason}`,
    };
  }
  return result;
}

/** What the gate records about the ASK it resolves. */
type GateAudit = Pick<GateDecision, "request" | "suggestion"> & {
  /** The ASK rules involved; their guidance is recorded. */
  readonly rules: ReadonlyArray<Pick<Rule, "guidance"> | undefined>;
  readonly record: RecordGateDecision;
};

/** What the user decided at a prompt; undefined when the answer did not count. */
function userOutcome({
  approval,
}: {
  readonly approval: Approval;
}): DecisionOutcome | undefined {
  if (approval.stale || approval.refreshFailed || approval.back)
    return undefined;
  if (approval.profileUpdated) return `saved-${approval.savedDecision}`;
  return approval.approved ? "allow-once" : "deny";
}

/**
 * The permission gate: the only path to a permission prompt. Everything that
 * reaches it is an ASK left after profile composition, so a session posture
 * resolves it here, before any UI opens.
 */
async function confirmOrBlock({
  posture,
  audit,
  operationApprover,
  ...request
}: AskRequest & {
  /** Read at decision time; required so no caller can forget it. */
  readonly posture: PostureReader;
  /** Required so every decision reaches the host's decision log. */
  readonly audit: GateAudit;
  readonly operationApprover: OperationApprover;
}): Promise<Approval> {
  const current = posture();
  const record = ({
    source,
    outcome,
  }: Pick<GateDecision, "source" | "outcome">): void =>
    audit.record({
      kind: request.kind,
      request: audit.request,
      suggestion: audit.suggestion,
      askRuleGuidance: [
        ...new Set(audit.rules.flatMap((rule) => rule?.guidance ?? [])),
      ],
      posture: current ?? null,
      source,
      outcome,
    });
  if (current === "allow") {
    record({ source: "posture", outcome: "allow" });
    return { approved: true };
  }
  if (current === "deny") {
    record({ source: "posture", outcome: "deny" });
    return { approved: false, postureDenied: true };
  }
  if (!operationApprover.interactive) {
    record({ source: "no-ui", outcome: "deny" });
    return { approved: false };
  }
  const approval = await operationApprover.ask(request);
  const outcome = userOutcome({ approval });
  if (outcome) record({ source: "user", outcome });
  return approval;
}

/** Explain a gate result that was not approved, for every gate caller. */
function notApprovedReason({
  reason,
  approval,
  rules = [],
}: {
  readonly reason: string;
  readonly approval: Approval;
  /** The ASK rules involved; their guidance applies to a posture denial. */
  readonly rules?: ReadonlyArray<Pick<Rule, "guidance"> | undefined>;
}): string {
  if (approval.postureDenied)
    return appendPolicySteering({
      reason: `${reason}\n\nThis session's deny posture refuses permission requests without prompting. Use an explicitly allowed command, path, or tool.`,
      rules,
    });
  return approval.guidance
    ? `${reason}\n\nUser steering after denial:\n${approval.guidance}`
    : reason;
}

/** Why no rule could answer a Bash ASK; undefined when one can be saved. */
function bashUnsavableReason({
  evaluation: { parseErrors, nonAuthorableAsks, commandDecisions },
  askPaths,
}: {
  readonly evaluation: BashGateEvaluation;
  /** The path references the resolution left asking. */
  readonly askPaths: readonly BashPathReferenceTrace[];
}): string | undefined {
  if (parseErrors.length > 0) return unsavableReasons.unparsedCommand;
  // Any unresolved opaque/dynamic path is required for this request but
  // cannot be represented truthfully as a durable rule.
  if (nonAuthorableAsks.length > 0) return unsavableReasons.unresolvedPath;
  const asking = commandDecisions.filter(({ decision }) => decision === "ask");
  // An unsandboxed rule needs the user's presence to author, so a rule that
  // asked while `sandbox: "off"` is never saved from the prompt.
  if (asking.some(({ rule }) => rule?.sandbox === "off"))
    return unsavableReasons.unsandboxedRule;
  if (asking.length === 0 && askPaths.length === 0)
    return unsavableReasons.noAskingRule;
  return undefined;
}

/** A Bash command the gate let through, and how it runs. */
type BashApproval = {
  /** A sandbox "off" rule decided it (`BashGateEvaluation.unsandboxed`). */
  readonly unsandboxed: boolean;
};

export async function gateBash({
  pathState,
  command,
  startupCwd,
  cwd,
  activePolicy,
  implicitAskDecision,
  posture,
  recordDecision,
  operationApprover,
  freshness,
  allowUnsandboxed = true,
}: {
  /** The session's path policies, as loaded when the gate is called. */
  readonly pathState: PathPolicyState;
  readonly command: string;
  readonly startupCwd: string;
  /** The command's working directory, read when the gate is called. */
  readonly cwd: string;
  readonly allowUnsandboxed?: boolean;
  readonly activePolicy: ProfilePolicy;
  /** Runtime decision for ASK states not represented by an authorable rule. */
  readonly implicitAskDecision: ImplicitAskDecision;
  /** Reads the posture that resolves ASKs left after composition. */
  readonly posture: PostureReader;
  readonly recordDecision: RecordGateDecision;
  readonly operationApprover: OperationApprover;
  readonly freshness?: RefreshAfterUiAwait;
}): Promise<CallBlock | RestartOperation | BashApproval> {
  const resolved = decideBash({
    pathState,
    command,
    startupCwd,
    cwd,
    activePolicy,
    implicitAskDecision,
    allowUnsandboxed,
  });
  if (resolved.evaluation === undefined)
    return { block: true, reason: resolved.resolution.reason };
  const { resolution, evaluation } = resolved;
  if (resolution.kind === "deny")
    return { block: true, reason: resolution.reason };
  const approved: BashApproval = {
    unsandboxed: allowUnsandboxed && evaluation.unsandboxed,
  };
  if (resolution.kind === "allow") return approved;

  const { parseErrors, pathDecision, commands } = evaluation;
  const decisions = evaluation.commandDecisions;
  if (resolution.decidedBy === "parse-error") {
    const details = parseErrors
      .map((error) => `- offset ${error.pos}: ${error.message}`)
      .join("\n");
    const approval = await confirmOrBlock({
      operationApprover,
      posture,
      audit: {
        request: command,
        suggestion: { kind: "none", reason: unsavableReasons.unparsedCommand },
        rules: [],
        record: recordDecision,
      },
      kind: "bash",
      title: parseErrorBashPermissionTitle,
      message: formatBashAskMessage({
        command,
        evaluation,
        implicitAskDecision,
      }),
      freshness,
    });
    if (approval.refreshFailed)
      return {
        block: true,
        reason: gateBlockReasons.refreshFailedDuringApproval,
      };
    if (approval.stale) return restartOperation();
    if (approval.approved) return approved;
    return {
      block: true,
      reason: notApprovedReason({
        reason: `Bash command was not approved because it could not be classified completely,\n\n${details}`,
        approval,
      }),
    };
  }

  const { askPaths } = resolution;
  const askRules = [
    ...new Set([
      pathDecision?.rule,
      ...askPaths.map((trace) => trace.pathMatches[0]?.item),
      ...decisions
        .filter(({ decision }) => decision === "ask")
        .map(({ rule }) => rule),
    ]),
  ];
  const unsavableReason = bashUnsavableReason({ evaluation, askPaths });
  const suggestion: GateDecision["suggestion"] =
    unsavableReason === undefined
      ? {
          kind: "bash",
          command,
          commands: commands.flatMap((pattern, index) => {
            const decided = decisions[index];
            return decided?.decision === "ask"
              ? [{ pattern, rule: decided.rule }]
              : [];
          }),
          pathTraces: askPaths,
        }
      : { kind: "none", reason: unsavableReason };
  const approval = await confirmOrBlock({
    operationApprover,
    posture,
    audit: {
      request: command,
      suggestion,
      rules: askRules,
      record: recordDecision,
    },
    kind: "bash",
    title: explicitBashPermissionTitle,
    message: formatBashAskMessage({
      command,
      evaluation,
      implicitAskDecision,
    }),
    save: suggestion.kind === "none" ? undefined : suggestion,
    freshness,
  });
  if (approval.refreshFailed)
    return {
      block: true,
      reason: gateBlockReasons.refreshFailedDuringApproval,
    };
  if (approval.profileUpdated || approval.stale) return restartOperation();
  if (approval.approved) return approved;
  return {
    block: true,
    reason: notApprovedReason({
      reason:
        pathDecision?.decision === "ask"
          ? gateBlockReasons.pathReferenceNotApproved({
              path: pathDecision.path,
            })
          : gateBlockReasons.commandNotApproved({ command }),
      approval,
      rules: askRules,
    }),
  };
}

export async function gatePath({
  pathState,
  operation,
  toolName,
  policy,
  cwd,
  startupCwd,
  scopeRules,
  posture,
  recordDecision,
  operationApprover,
  freshness,
  configurationErrorReason,
}: {
  /** The session's path policies, as loaded when the gate is called. */
  readonly pathState: PathPolicyState;
  readonly operation: Extract<Operation, { kind: "path" }>;
  readonly toolName: string;
  readonly policy: ProfilePolicy;
  /** The call's working directory, read when the gate is called. */
  readonly cwd: string;
  readonly startupCwd: string;
  /** The subagent write scope, when this session has one. */
  readonly scopeRules: readonly Rule[] | undefined;
  /** Reads the posture that resolves ASKs left after composition. */
  readonly posture: PostureReader;
  readonly recordDecision: RecordGateDecision;
  readonly operationApprover: OperationApprover;
  readonly freshness?: RefreshAfterUiAwait;
  /** Read after the approval await, when the refresh failed. */
  readonly configurationErrorReason: () => string | undefined;
}): Promise<CallBlock | RestartOperation | undefined> {
  const context = operationPathContext({ operation });
  const readsPath = hasReadPathContext({ context });

  // Resolved once, so the scope check and the decision see the same paths.
  const toolPaths = resolveToolPaths({
    pathState,
    requestedPath: operation.path,
    cwd,
    context,
  });
  if (!readsPath && scopeRules) {
    const { path: scopedPath, decision: scopeDecision } = decideEveryPath({
      paths: toolPaths,
      decide: ({ path }) =>
        decidePathScope({
          pathState,
          policy,
          context,
          path,
          startupCwd,
          scopeRules,
        }),
    });
    if (scopeDecision.decision !== "allow") {
      return {
        block: true,
        reason: appendPolicySteering({
          reason: denialReasons.outsideSubagentScope({
            toolName,
            displayedPath: displayPath(scopedPath, startupCwd),
          }),
          rules: [scopeDecision.rule],
        }),
      };
    }
  }
  const {
    path: absolutePath,
    decision: policyDecision,
    asking,
  } = decideEveryPath({
    paths: toolPaths,
    decide: ({ path }) =>
      decidePath({ pathState, policy, context, path, startupCwd }),
  });

  if (policyDecision.decision === "deny") {
    return {
      block: true,
      reason: appendPolicySteering({
        reason: denialReasons.pathPolicy({
          toolName,
          displayedPath: displayPath(absolutePath, startupCwd),
        }),
        rules: [policyDecision.rule],
      }),
    };
  }

  if (policyDecision.decision === "ask") {
    const pathDraft: PendingRuleChangeDraft = {
      kind: readsPath ? "read" : "write",
      pattern: displayPath(policyDecision.decidedPath, startupCwd),
      contexts: [context],
      requestedValue: policyDecision.decidedPath,
      source: `${toolName} tool`,
      ...matchedPathRuleFields({
        rule: policyDecision.trace?.pathMatches[0]?.item,
      }),
    };
    // One rule cannot answer for several paths, so none is offered then.
    const save: SaveOffer | undefined =
      asking.length > 1 ? undefined : { kind: "path", draft: pathDraft };
    const askRules = asking.map(({ decision }) => decision.rule);
    const approval = await confirmOrBlock({
      operationApprover,
      posture,
      audit: {
        request: asking.map(({ path }) => path).join(", "),
        suggestion: save ?? {
          kind: "none",
          reason: unsavableReasons.severalPaths,
        },
        rules: askRules,
        record: recordDecision,
      },
      kind: readsPath ? "read" : "write",
      title: `${readsPath ? "Read" : "Write"} path permission request`,
      message: `${terminalSafeText({ text: toolName })} wants to access:\n${asking
        .map(
          ({ path, decision }) =>
            `${terminalSafeText({ text: path })}${decision.reachedPath === path ? "" : `\n\n${reachedPathHeading}\n${terminalSafeText({ text: decision.reachedPath })}`}\n\nMatched policy path:\n${terminalSafeText({ text: decision.matchPath })}`,
        )
        .join("\n\nPi may open this name instead:\n")}`,
      save,
      freshness,
    });
    if (approval.refreshFailed)
      return {
        block: true,
        reason: configurationErrorReason() ?? invalidPermissionsReason,
      };
    if (approval.profileUpdated || approval.stale) return restartOperation();
    if (!approval.approved)
      return {
        block: true,
        reason: notApprovedReason({
          reason: `${toolName} was not approved: ${absolutePath}`,
          approval,
          rules: askRules,
        }),
      };
  }

  return undefined;
}

export async function gateCustomTool({
  pathState,
  toolName,
  input,
  policy,
  implicitAskDecision,
  cwd,
  startupCwd,
  scopeRules,
  posture,
  recordDecision,
  operationApprover,
  savable,
  freshness,
}: {
  /** The session's path policies, as loaded when the gate is called. */
  readonly pathState: PathPolicyState;
  readonly toolName: string;
  readonly input: unknown;
  readonly policy: ProfilePolicy;
  readonly implicitAskDecision: ImplicitAskDecision;
  readonly cwd: string;
  readonly startupCwd: string;
  /** The subagent write scope, when this session has one. */
  readonly scopeRules: readonly Rule[] | undefined;
  /** Reads the posture that resolves ASKs left after composition. */
  readonly posture: PostureReader;
  readonly recordDecision: RecordGateDecision;
  readonly operationApprover: OperationApprover;
  /** Offers "Save rule(s) to profile…"; false when the profile is not writable. */
  readonly savable: boolean;
  readonly freshness?: RefreshAfterUiAwait;
}): Promise<CallBlock | RestartOperation | undefined> {
  const decided = decideCustomToolCall({
    pathState,
    toolName,
    input,
    policy,
    implicitAskDecision,
    cwd,
    startupCwd,
    scopeRules,
  });
  if (decided.kind === "deny") return { block: true, reason: decided.reason };
  if (decided.kind === "ask") {
    const matchedRule = decided.rule;
    const approval = await confirmOrBlock({
      operationApprover,
      posture,
      audit: {
        request: JSON.stringify(input) ?? "",
        suggestion:
          decided.askPaths.length === 0
            ? { kind: "custom", toolName, input }
            : {
                kind: "none",
                reason: unsavableReasons.customToolPath,
              },
        rules: [matchedRule],
        record: recordDecision,
      },
      kind: "custom",
      title: `Allow ${terminalSafeText({ text: toolName })}?`,
      message: formatCustomToolAskMessage({
        toolName,
        input,
        decision: decided,
      }),
      // A saved custom-tool rule cannot satisfy a path rule's ASK.
      save:
        savable && decided.askPaths.length === 0
          ? { kind: "custom", toolName, input }
          : undefined,
      freshness,
    });
    if (approval.refreshFailed) {
      return {
        block: true,
        reason: gateBlockReasons.refreshFailedDuringApproval,
      };
    }
    // A saved rule is not approval: re-evaluate the captured request.
    if (approval.stale || approval.profileUpdated) return restartOperation();
    if (!approval.approved) {
      return {
        block: true,
        reason: notApprovedReason({
          reason: `${toolName} was not approved.`,
          approval,
          // The path rules that ask block saving, so their guidance is the
          // way forward, beside any custom-tool rule's.
          rules: [
            matchedRule,
            ...decided.askPaths.map(({ decision }) => decision.rule),
          ],
        }),
      };
    }
  }
  return undefined;
}
