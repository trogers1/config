import { gateBlockReasons, invalidPermissionsReason } from "./constants";
import {
  isRestartOperation,
  markPermissionBlock,
  type RestartOperation,
} from "./gates";
import type {
  CallBlock,
  GuardOperationObserver,
  OperationApprover,
} from "./types";

/** A changing policy must not create an unbounded chain of stale prompts. */
const maxOperationEvaluationAttempts = 4;

export type ToolCallBlock = { block?: boolean; reason?: string } | undefined;

/** The per-attempt decision for one tool call. */
export type DecideAttempt<TResult extends ToolCallBlock> = ({
  operationApprover,
}: {
  readonly operationApprover: OperationApprover;
}) => Promise<TResult | RestartOperation>;

/**
 * One tool call's attempts loop around the per-attempt decision. The
 * approver is opened first and closed in `finally`, so its retained editor
 * state survives every restarted attempt and never outlives the call.
 */
export async function evaluateToolCall<TResult extends ToolCallBlock>({
  toolName,
  openOperation,
  resetInput,
  refresh,
  configurationErrorReason,
  observer,
  decide,
}: {
  readonly toolName: string;
  readonly openOperation: () => OperationApprover;
  /** Resets the executed input in place from the immutable snapshot. */
  readonly resetInput: () => void;
  readonly refresh: () => Promise<boolean>;
  readonly configurationErrorReason: () => string | undefined;
  readonly observer: GuardOperationObserver;
  readonly decide: DecideAttempt<TResult>;
}): Promise<TResult | CallBlock> {
  const operationApprover = openOperation();
  try {
    for (let attempt = 0; attempt < maxOperationEvaluationAttempts; attempt++) {
      if (attempt > 0) resetInput();
      const result = await (async () => {
        observer.onRefreshRequested?.({ toolName });
        if (!(await refresh())) {
          return {
            block: true as const,
            reason: configurationErrorReason() ?? invalidPermissionsReason,
          };
        }
        const errorReason = configurationErrorReason();
        if (errorReason) {
          return { block: true as const, reason: errorReason };
        }

        observer.onEvaluationStarted?.({ toolName });
        return await decide({ operationApprover });
      })();
      if (isRestartOperation(result)) continue;
      return markPermissionBlock(result);
    }
    return markPermissionBlock({
      block: true as const,
      reason: gateBlockReasons.policyChangedRepeatedly,
    });
  } finally {
    operationApprover.close();
  }
}
