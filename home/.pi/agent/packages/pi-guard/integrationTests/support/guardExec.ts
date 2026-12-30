import { spawn } from "node:child_process";
import { Type } from "typebox";
import { expect } from "vitest";
import { guardExecBinaryPath } from "../../modules/nativeArtifacts";
import { parseOrThrow } from "../../modules/policyHelpers";
import { execTicket } from "./protocolSamples";

// Running the installed `guard-exec --ticket <ticket> --socket <path>` (D32)
// and reading what it reports.

/** guard-exec's exit status for a failure before any command ran (Rust `EXIT_GUARD_FAILURE`). */
const guardFailureExitStatus = 125;

export type GuardExecResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

/** The arguments guard-exec takes. */
export function guardExecArguments({
  socketPath,
  ticket,
}: {
  readonly socketPath: string;
  readonly ticket: string;
}): readonly string[] {
  return ["--ticket", ticket, "--socket", socketPath];
}

/** Run the installed guard-exec. Async: a daemon in this process must keep serving. */
export function runGuardExec({
  socketPath,
  ticket = execTicket,
}: {
  readonly socketPath: string;
  readonly ticket?: string;
}): Promise<GuardExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      guardExecBinaryPath,
      guardExecArguments({ socketPath, ticket }),
      {
        // guard-exec reads no environment of its own; PATH is for sandbox-exec.
        env: { PATH: process.env.PATH },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      stdout += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data: string) => {
      stderr += data;
    });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const guardFailureSchema = Type.Object({
  ok: Type.Literal(false),
  error: Type.Object({ code: Type.String(), message: Type.String() }),
});

/** The code guard-exec reported for a failure before any command ran. */
export function failureCode({
  result,
}: {
  readonly result: GuardExecResult;
}): string {
  expect(result.status, result.stderr).toBe(guardFailureExitStatus);
  expect(result.stdout).toBe("");
  return parseOrThrow({
    unverifiedData: JSON.parse(result.stderr),
    schema: guardFailureSchema,
    message: "guard-exec's error report",
  }).error.code;
}
