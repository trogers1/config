import { spawn } from "node:child_process";
import { Type, type Static } from "typebox";
import { terminalSafeText } from "../modules/core.lib";
import { isErrnoError, isPermissionError } from "../modules/errno";
import { parseOrThrow } from "../modules/policyHelpers";
import { type SandboxFailureCode } from "../modules/protocol.lib";

// One run of `guard-exec --self-check` (B6): whether this host's sandbox
// denies and allows what Guard relies on. What it prints is untrusted: only a
// clean exit with a report that names every check as passed is a pass, and
// everything else is a failure with its own code.

/** The checks guard-exec's `self_check.rs` runs, in its order. */
export const selfCheckIds = [
  "S1.sandbox-exec-present",
  "S1.trivial-profile-applies",
  "S2.guard-profile-applies",
  "S3.direct-write-denied",
  "S3.symlink-write-denied",
  "S3.rename-into-denied",
  "S4.allowed-write-succeeds",
  "S5.descendant-inherits-deny",
] as const;
type SelfCheckId = (typeof selfCheckIds)[number];

/** What `guard-exec --self-check` prints, or its own error without checks. */
export const selfCheckReportSchema = Type.Object(
  {
    ok: Type.Boolean(),
    error: Type.Optional(
      Type.Object(
        { code: Type.String(), message: Type.String() },
        { additionalProperties: false },
      ),
    ),
    checks: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: Type.Enum(selfCheckIds),
            passed: Type.Boolean(),
            detail: Type.Optional(Type.String()),
          },
          { additionalProperties: false },
        ),
      ),
    ),
  },
  { additionalProperties: false },
);
type SelfCheckReport = Static<typeof selfCheckReportSchema>;

/** The most stdout bytes a report may take; a real one takes under 1 KiB. */
export const maxReportBytes = 64 * 1024;

/** The most characters of the child's own text a failure's detail keeps. */
const maxDetailLength = 1000;

const selfCheckFlag = "--self-check";

/** A self-check that did not pass, and why. */
export type SelfCheckFailure = {
  readonly code: SandboxFailureCode;
  /** The checks the report says failed, in guard-exec's order. */
  readonly failedChecks: readonly SelfCheckId[];
  /** For the audit log only: it may name paths. Bounded and escaped. */
  readonly detail: string;
};

type SelfCheckResult =
  | { readonly outcome: "passed" }
  | ({ readonly outcome: "failed" } & SelfCheckFailure)
  /** The caller's signal ended it: there is no result. */
  | { readonly outcome: "aborted" };

function failure({
  code,
  detail,
  failedChecks = [],
}: Pick<SelfCheckFailure, "code" | "detail"> &
  Partial<Pick<SelfCheckFailure, "failedChecks">>): SelfCheckResult {
  return {
    outcome: "failed",
    code,
    failedChecks,
    detail: terminalSafeText({ text: detail.slice(0, maxDetailLength) }),
  };
}

/** How the child ended, with what it wrote. */
type ChildEnd = {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
};

/** The report in `stdout`, or why there is none. */
function reportIn({
  stdout,
}: Pick<ChildEnd, "stdout">):
  { readonly report: SelfCheckReport } | { readonly invalid: string } {
  try {
    return {
      report: parseOrThrow({
        unverifiedData: JSON.parse(stdout),
        schema: selfCheckReportSchema,
        message: "a self-check report",
      }),
    };
  } catch (error) {
    return { invalid: String(error) };
  }
}

/** What a child that ended by itself says of the sandbox. */
function resultOf({ stdout, stderr, code, signal }: ChildEnd): SelfCheckResult {
  const parsed = reportIn({ stdout });
  const report = "report" in parsed ? parsed.report : undefined;
  const checks = report?.checks ?? [];
  const failing = checks.filter(({ passed }) => !passed);
  const failedChecks = selfCheckIds.filter((id) =>
    failing.some((check) => check.id === id),
  );
  const failingDetail = failing
    .map(({ id, detail = "no detail" }) => `${id}: ${detail}`)
    .join("; ");
  if (code !== 0) {
    if (failedChecks.length > 0)
      return failure({
        code: "check_failed",
        failedChecks,
        detail: failingDetail,
      });
    const said =
      report?.error === undefined
        ? stderr
        : `${report.error.code}: ${report.error.message}`;
    return failure({
      code: "check_exited",
      detail: `ended with ${signal ?? `code ${code}`}: ${said}`,
    });
  }
  if ("invalid" in parsed)
    return failure({ code: "report_invalid", detail: parsed.invalid });
  if (
    !parsed.report.ok ||
    parsed.report.error !== undefined ||
    failedChecks.length > 0
  )
    return failure({
      code: "report_contradictory",
      failedChecks,
      detail: `exited 0 with ok: ${parsed.report.ok}; ${failingDetail}`,
    });
  const missing = selfCheckIds.filter(
    (id) => !checks.some((check) => check.id === id),
  );
  if (missing.length > 0)
    return failure({
      code: "report_incomplete",
      detail: `not reported: ${missing.join(", ")}`,
    });
  return { outcome: "passed" };
}

/**
 * SIGKILL the child's process group: the child and what it started. A group
 * that is already gone is what was wanted; macOS answers `EPERM` for one
 * with only zombies left.
 */
function killGroup({ pid }: { readonly pid: number }): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (isPermissionError({ error })) return;
    if (isErrnoError(error) && error.code === "ESRCH") return;
    throw error;
  }
}

/**
 * Run the self-check once. Resolves with its result, never rejects; past
 * `timeoutMs`, past the report's size, or when `signal` aborts, the child
 * and the processes it started are killed.
 */
export function runSelfCheck({
  guardExecPath,
  timeoutMs,
  signal,
}: {
  readonly guardExecPath: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}): Promise<SelfCheckResult> {
  return new Promise<SelfCheckResult>((resolve) => {
    if (signal.aborted) {
      resolve({ outcome: "aborted" });
      return;
    }
    // Its own process group, so what it starts can be killed with it.
    const child = spawn(guardExecPath, [selfCheckFlag], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const { pid } = child;
    if (pid === undefined) {
      // It never started, and says why later. It has no process to kill or
      // time, and no pipes either when the daemon is out of descriptors.
      child.once("error", (error) =>
        resolve(
          signal.aborted
            ? { outcome: "aborted" }
            : failure({ code: "check_not_started", detail: String(error) }),
        ),
      );
      return;
    }
    const settle = (result: SelfCheckResult) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve(result);
    };
    const end = (result: SelfCheckResult) => {
      killGroup({ pid });
      child.stdout.destroy();
      child.stderr.destroy();
      settle(result);
    };
    const abort = () => end({ outcome: "aborted" });
    const timer = setTimeout(
      () =>
        end(
          failure({
            code: "check_timed_out",
            detail: `did not finish within ${timeoutMs} ms`,
          }),
        ),
      timeoutMs,
    );
    signal.addEventListener("abort", abort, { once: true });

    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxReportBytes)
        end(
          failure({
            code: "report_too_large",
            detail: `printed more than ${maxReportBytes} bytes`,
          }),
        );
      else stdout.push(chunk);
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      // The rest is read and dropped, so the child never blocks on it.
      if (stderr.length < maxDetailLength)
        stderr += chunk.slice(0, maxDetailLength - stderr.length);
    });
    // `close`, not `exit`: only then is its output fully read.
    child.once("close", (code, endSignal) =>
      settle(
        resultOf({
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr,
          code,
          signal: endSignal,
        }),
      ),
    );
  }).catch((error: unknown) =>
    // `spawn` throws for a path no process can have, such as one with a NUL.
    failure({ code: "check_not_started", detail: String(error) }),
  );
}
