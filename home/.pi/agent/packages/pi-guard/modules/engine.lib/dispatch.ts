import {
  decideBashScope,
  searchToolBlockedReason,
  type Operation,
  type PathPolicyState,
  type RuntimeInputs,
} from "../core.lib/index";
import type { ProfilePolicy } from "../policyHelpers";
import type { parseSubagentPermissibleRules } from "../subagentScopes";
import type { DecideAttempt } from "./call";
import {
  gateBash,
  gateCustomTool,
  gatePath,
  isRestartOperation,
} from "./gates";
import type { SessionPosture } from "./posture";
import type { createProfileAdoption, createProfileRefresh } from "./profiles";
import {
  sandboxApprovalFor,
  type createSandboxSession,
  type PreparedSandboxSummary,
  type SandboxApproval,
} from "./sandbox";
import {
  activeImplicitAskDecision,
  isUserOwnedProfile,
  type SessionState,
} from "./state";
import type { CallBlock, RecordGateDecision, SessionSurface } from "./types";

/**
 * What only the harness can do for one tool call: map its live input to an
 * operation, and rewrite that input in place.
 */
export type CallAdapter = {
  /**
   * Maps the call's live input to an operation, once per attempt, after the
   * posture check. Throws when the harness's tool and operation disagree.
   * It may run per-attempt host bookkeeping.
   */
  readonly operation: () => Operation;
  /**
   * Adds the protected-path globs to a shell command and writes the result
   * into the live input. Returns a block reason when it cannot.
   */
  readonly rewriteShell: (options: {
    /** The session's path policies, which expand the protected patterns. */
    readonly pathState: PathPolicyState;
    readonly command: string;
    readonly cwd: string;
    readonly protectedPathRules: NonNullable<
      ProfilePolicy["protectedPathRules"]
    >;
  }) => string | undefined;
  /** The shell command the harness will execute, read from the live input. */
  readonly executedCommand: () => string;
};

/**
 * A tool call's outcome: a block, or an allow. An allowed shell command
 * carries how it may run, for the executor to check.
 */
export type CallVerdict =
  | CallBlock
  | {
      readonly block: false;
      readonly sandboxApproval?: SandboxApproval;
    };

/**
 * The per-attempt decision for a tool call. The policy and implicit-ASK
 * decision are captured before the posture check and before any await; the
 * evaluated revision and profile are read immediately before each gate
 * (after the sandbox resolve, for shell).
 */
export function createCallDispatch<TPrepared extends PreparedSandboxSummary>({
  state,
  runtime,
  posture,
  adoption,
  refresh,
  sandbox,
  configurationErrorReason,
  subagentPermissibleRules,
}: {
  readonly state: SessionState;
  readonly runtime: RuntimeInputs;
  readonly posture: SessionPosture;
  readonly adoption: Pick<
    ReturnType<typeof createProfileAdoption>,
    "activePolicy"
  >;
  readonly refresh: Pick<
    ReturnType<typeof createProfileRefresh>,
    "refreshAfterPolicyUi"
  >;
  readonly sandbox: Pick<
    ReturnType<typeof createSandboxSession<TPrepared>>,
    "resolveActiveSandbox" | "checkSandboxResolution"
  >;
  readonly configurationErrorReason: () => string | undefined;
  readonly subagentPermissibleRules: ReturnType<
    typeof parseSubagentPermissibleRules
  >;
}) {
  return function decideFor({
    toolName,
    surface,
    snapshot,
    adapter,
    recordDecision,
  }: {
    readonly toolName: string;
    readonly surface: SessionSurface;
    /** The call's input as it arrived, before any rewrite. */
    readonly snapshot: unknown;
    readonly adapter: CallAdapter;
    readonly recordDecision: RecordGateDecision;
  }): DecideAttempt<CallVerdict> {
    return async ({ operationApprover }) => {
      // The profile `policy` belongs to, read with it, before any await.
      const policyProfile = state.activeProfile;
      const policy = adoption.activePolicy({ profile: policyProfile });
      const implicitAskDecision = activeImplicitAskDecision({ state });
      const postureError = posture.error();
      if (postureError) return { block: true, reason: postureError.message };
      const evaluatedPostureRevision = posture.revision();
      const operation = adapter.operation();

      // Pi's grep is blocked for every profile and never asks the approver.
      if (operation.kind === "search")
        return { block: true, reason: searchToolBlockedReason };

      if (operation.kind === "shell") {
        const command = operation.command;
        const effectiveCwd = surface.cwd ?? runtime.sessionRoot;
        const scopeDecision = decideBashScope({
          pathState: state.pathPolicyState,
          command,
          startupCwd: runtime.sessionRoot,
          cwd: effectiveCwd,
          policy,
          subagentPermissibleRules,
        });
        if (scopeDecision) return scopeDecision;

        const rewriteReason = adapter.rewriteShell({
          pathState: state.pathPolicyState,
          command,
          cwd: effectiveCwd,
          protectedPathRules: policy.protectedPathRules ?? [],
        });
        if (rewriteReason) return { block: true, reason: rewriteReason };
        const sandboxResolution = await sandbox.resolveActiveSandbox({
          cwd: effectiveCwd,
        });

        const sandboxBlock = sandbox.checkSandboxResolution({
          resolution: sandboxResolution,
          surface,
        });
        if (sandboxBlock) return sandboxBlock;

        // policy and implicitAskDecision were captured before the resolve
        // await above; the revision and profile the approval is checked
        // against are read after it, as the gate starts. Do not unify them.
        const evaluatedRevision = state.profileConfigRevision;
        const evaluatedProfile = state.activeProfile;
        const gateResult = await gateBash({
          pathState: state.pathPolicyState,
          command: adapter.executedCommand(),
          startupCwd: effectiveCwd,
          cwd: surface.cwd ?? effectiveCwd,
          activePolicy: policy,
          implicitAskDecision,
          posture: posture.current,
          recordDecision,
          allowUnsandboxed: subagentPermissibleRules === undefined,
          operationApprover,
          freshness: () =>
            refresh.refreshAfterPolicyUi({
              surface,
              revision: evaluatedRevision,
              profile: evaluatedProfile,
              evaluatedPostureRevision,
            }),
        });
        if (isRestartOperation(gateResult)) return gateResult;
        if ("block" in gateResult) return gateResult;

        const sandboxApproval = sandboxApprovalFor({
          // A subagent's write scope is kernel-enforced, so its commands
          // always stay sandboxed.
          unsandboxed:
            gateResult.unsandboxed && subagentPermissibleRules === undefined,
          resolution: sandboxResolution,
          command: adapter.executedCommand(),
          cwd: effectiveCwd,
          revision: evaluatedRevision,
          profile: policyProfile,
        });
        return sandboxApproval
          ? { block: false, sandboxApproval }
          : { block: false };
      }

      if (operation.kind === "customTool") {
        // A custom tool without rules is an implicit ASK, never a bypass:
        // the profile's implicit-ASK resolution decides it like any other.
        const evaluatedRevision = state.profileConfigRevision;
        const evaluatedProfile = state.activeProfile;
        const userOwned = isUserOwnedProfile({
          state,
          profile: evaluatedProfile,
        });
        return (
          (await gateCustomTool({
            pathState: state.pathPolicyState,
            toolName,
            input: snapshot,
            policy,
            implicitAskDecision,
            cwd: surface.cwd ?? runtime.sessionRoot,
            startupCwd: runtime.sessionRoot,
            scopeRules: subagentPermissibleRules,
            posture: posture.current,
            recordDecision,
            operationApprover,
            // Durable authoring is offered only for a writable local profile;
            // Allow once and Reject never depend on it.
            savable: userOwned,
            freshness: () =>
              refresh.refreshAfterPolicyUi({
                surface,
                revision: evaluatedRevision,
                profile: evaluatedProfile,
                evaluatedPostureRevision,
              }),
          })) ?? { block: false }
        );
      }

      if (operation.kind !== "path")
        throw new Error(
          `Pi mapped '${toolName}' to an operation it cannot decide: ${operation.kind}`,
        );
      const evaluatedRevision = state.profileConfigRevision;
      const evaluatedProfile = state.activeProfile;
      return (
        (await gatePath({
          pathState: state.pathPolicyState,
          operation,
          toolName,
          policy,
          cwd: surface.cwd ?? runtime.sessionRoot,
          startupCwd: runtime.sessionRoot,
          scopeRules: subagentPermissibleRules,
          posture: posture.current,
          recordDecision,
          operationApprover,
          freshness: () =>
            refresh.refreshAfterPolicyUi({
              surface,
              revision: evaluatedRevision,
              profile: evaluatedProfile,
              evaluatedPostureRevision,
            }),
          configurationErrorReason,
        })) ?? { block: false }
      );
    };
  };
}
