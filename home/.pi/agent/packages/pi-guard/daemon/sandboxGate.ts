import { isDeepStrictEqual } from "node:util";
import {
  type EventMessage,
  type SandboxFailureCode,
  type SandboxStatus,
} from "../modules/protocol.lib";
import { type ApproverHub } from "./approverHub";
import { type AuditLog } from "./auditLog";
import { appendOrLog } from "./log";
import { runSelfCheck, type SelfCheckFailure } from "./selfCheck";

// Whether shell calls may run (B6): only while the last finished self-check
// passed. A pass is recorded before it opens Bash; anything else keeps or
// makes it shut. While a later check runs, Bash stays as the last one left it.
// A failure that says nothing of the sandbox itself, only that the check could
// not start or finish, may pass: the gate then runs the check again by itself.

export type SandboxGate = {
  /** The status approvers are told. */
  readonly status: () => SandboxStatus;
  /**
   * Why no shell call may run now, for the agent; `undefined` when one may.
   * It names failed checks, and never the child's own text or a path.
   */
  readonly refusal: () => string | undefined;
  /**
   * Run the self-check, or join the one running; resolves with the status it
   * leaves, and never rejects.
   */
  readonly check: () => Promise<SandboxStatus>;
  /**
   * A finished run's exit code says a profile may not apply any more: run the
   * check, unless a run asked for one within the interval. Any command can
   * exit with that code.
   */
  readonly recheck: () => void;
  /** End a running check, without a result, and start no other. */
  readonly stop: () => void;
};

type GateState =
  | { readonly status: "checking" }
  | { readonly status: "usable" }
  | ({ readonly status: "failed" } & Pick<
      SelfCheckFailure,
      "code" | "failedChecks"
    >);

/** What happens next, for the agent, after a failure that may pass. */
const retriedAdvice =
  "Guard runs the check again by itself. If it keeps failing, a user must fix the problem.";
/** What happens next after any other failure. */
const userAdvice =
  "A user must fix the problem, then run the check again or restart the Guard daemon.";

/**
 * By failure code: what went wrong, for the agent, and whether the gate runs
 * the check again by itself.
 */
const failures = {
  check_not_started: { summary: "could not be started", retried: true },
  check_timed_out: { summary: "did not finish in time", retried: true },
  check_exited: {
    summary: "ended with an error before it reported a result",
    retried: false,
  },
  report_too_large: {
    summary: "printed more than a report can hold",
    retried: false,
  },
  report_invalid: {
    summary: "printed something that is not a report",
    retried: false,
  },
  report_contradictory: {
    summary: "gave a report that contradicts itself",
    retried: false,
  },
  report_incomplete: {
    summary: "gave a report without every check",
    retried: false,
  },
  check_failed: { summary: "failed", retried: false },
  result_unrecorded: {
    summary: "passed, but the audit log could not record it",
    retried: false,
  },
} satisfies Record<
  SandboxFailureCode,
  { readonly summary: string; readonly retried: boolean }
>;

const checkingRefusal =
  "Guard's sandbox self-check has not finished, so no shell command can run yet.";

function failedRefusal({
  code,
  failedChecks,
}: Pick<SelfCheckFailure, "code" | "failedChecks">): string {
  const named =
    failedChecks.length === 0
      ? ""
      : ` (failed checks: ${failedChecks.join(", ")})`;
  const { summary, retried } = failures[code];
  return `Guard's sandbox self-check ${summary}${named}, so no shell command can run. ${retried ? retriedAdvice : userAdvice} The audit log has the details.`;
}

/** The gate, shut until its first `check` passes. */
export function createSandboxGate({
  guardExecPath,
  timeoutMs,
  recheckIntervalMs,
  audit,
  approvers,
}: {
  readonly guardExecPath: string;
  readonly timeoutMs: number;
  /** Between checks nobody asked for: a finished run's, and the gate's own. */
  readonly recheckIntervalMs: number;
  readonly audit: Pick<AuditLog, "append">;
  readonly approvers: Pick<ApproverHub, "broadcast">;
}): SandboxGate {
  let state: GateState = { status: "checking" };
  let running: Promise<SandboxStatus> | undefined;
  /** When a finished run last had the check run, on the monotonic clock. */
  let recheckedAt: number | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  const stopping = new AbortController();

  const status = (): SandboxStatus =>
    state.status === "failed"
      ? { status: state.status, code: state.code }
      : { status: state.status };

  const become = (next: GateState) => {
    const before = status();
    state = next;
    const sandbox = status();
    if (isDeepStrictEqual(before, sandbox)) return;
    approvers.broadcast({
      message: {
        type: "event",
        event: "sandbox.changed",
        data: { sandbox },
      } satisfies EventMessage<"sandbox.changed">,
    });
  };

  /** Shut Bash, whether or not the failure can be recorded. */
  const fail = ({ code, failedChecks, detail }: SelfCheckFailure) => {
    appendOrLog({
      audit,
      event: {
        kind: "sandbox.check_failed",
        guardExecPath,
        code,
        failedChecks: [...failedChecks],
        detail,
      },
    });
    become({ status: "failed", code, failedChecks });
    if (failures[code].retried)
      retryTimer = setTimeout(() => void check(), recheckIntervalMs);
  };

  /** Open Bash, once the pass is recorded. */
  const pass = () => {
    try {
      audit.append({ event: { kind: "sandbox.check_passed", guardExecPath } });
    } catch (error) {
      fail({
        code: "result_unrecorded",
        failedChecks: [],
        detail: String(error),
      });
      return;
    }
    become({ status: "usable" });
  };

  const run = async (): Promise<SandboxStatus> => {
    // This check takes the place of one the gate was waiting to run.
    clearTimeout(retryTimer);
    const result = await runSelfCheck({
      guardExecPath,
      timeoutMs,
      signal: stopping.signal,
    });
    running = undefined;
    if (result.outcome === "passed") pass();
    else if (result.outcome === "failed") fail(result);
    return status();
  };

  const check = () => (running ??= run());

  return {
    status,
    refusal: () => {
      switch (state.status) {
        case "usable":
          return undefined;
        case "checking":
          return checkingRefusal;
        case "failed":
          return failedRefusal(state);
      }
    },
    check,
    recheck: () => {
      const now = performance.now();
      if (recheckedAt !== undefined && now - recheckedAt < recheckIntervalMs)
        return;
      recheckedAt = now;
      // Not awaited: Bash stays as it is until the result.
      void check();
    },
    stop: () => {
      clearTimeout(retryTimer);
      stopping.abort();
    },
  };
}
