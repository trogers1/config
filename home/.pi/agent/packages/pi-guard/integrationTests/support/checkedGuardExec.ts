import fs from "node:fs";
import path from "node:path";
import { onTestFinished } from "vitest";
import { isErrnoError } from "../../modules/errno";
import { guardExecBinaryPath } from "../../modules/nativeArtifacts";
import { shellQuote } from "../../modules/shell/parse";
import { makeStateRoot } from "./devDaemon";
import { eventually } from "./eventually";

// A guard-exec at a path the test owns, for `daemon.json`'s `guardExecPath`.
// The host's sandbox works, so a failing self-check cannot be produced with
// the real binary: these are fake executables that run in its place. One
// that should pass runs the real binary.

const realCheck = `exec ${shellQuote({ value: guardExecBinaryPath })} "$@"`;

/** What the executable does when the daemon runs it. */
export type CheckBehaviour =
  /** Run the real self-check. */
  | { readonly kind: "real" }
  /** Print `stdout` and exit. */
  | {
      readonly kind: "prints";
      readonly stdout: string;
      readonly stderr?: string;
      readonly exitCode: number;
    }
  /** Wait for `release`, then run the real self-check. */
  | { readonly kind: "blocked" };

export type CheckedGuardExec = {
  readonly guardExecPath: string;
  /** Replace what the next run does; a run in progress is not affected. */
  readonly become: (behaviour: CheckBehaviour) => void;
  /** Let every blocked run continue. */
  readonly release: () => void;
  /** The pids of every run so far and of the child each blocked one started. */
  readonly pids: () => { readonly runs: number[]; readonly children: number[] };
};

/**
 * Install a guard-exec in a new directory, removed when the test finishes;
 * `within` puts it that many directories of 220 characters deeper, for a long
 * path (4 stay under macOS's 1024-byte limit).
 */
export function installGuardExec({
  behaviour,
  within = 0,
}: {
  readonly behaviour: CheckBehaviour;
  readonly within?: number;
}): CheckedGuardExec {
  const root = makeStateRoot();
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(
    root,
    ...Array.from({ length: within }, () => "d".repeat(220)),
  );
  fs.mkdirSync(directory, { recursive: true });
  const file = (name: string) => path.join(directory, name);
  const guardExecPath = file("guard-exec");
  const released = file("released");
  const runs = file("runs");
  const children = file("children");
  const script = (next: CheckBehaviour): string => {
    switch (next.kind) {
      case "real":
        return realCheck;
      case "prints":
        fs.writeFileSync(file("stdout"), next.stdout);
        fs.writeFileSync(file("stderr"), next.stderr ?? "");
        return [
          `/bin/cat ${shellQuote({ value: file("stderr") })} >&2`,
          `/bin/cat ${shellQuote({ value: file("stdout") })}`,
          `exit ${next.exitCode}`,
        ].join("\n");
      case "blocked":
        // The child inherits stdout, so it also holds the daemon's pipe open.
        return [
          "/bin/sleep 600 &",
          `echo $! >> ${shellQuote({ value: children })}`,
          `while [ ! -e ${shellQuote({ value: released })} ]; do /bin/sleep 0.02; done`,
          "kill $!",
          realCheck,
        ].join("\n");
    }
  };
  const become = (next: CheckBehaviour) => {
    const staged = file("staged");
    fs.writeFileSync(
      staged,
      `#!/bin/sh\necho $$ >> ${shellQuote({ value: runs })}\n${script(next)}\n`,
      { mode: 0o700 },
    );
    // Renamed into place: a shell still reading the old script keeps it.
    fs.renameSync(staged, guardExecPath);
  };
  const pidsIn = ({ name }: { readonly name: string }) =>
    fs.existsSync(name)
      ? fs.readFileSync(name, "utf8").trim().split("\n").map(Number)
      : [];
  become(behaviour);
  return {
    guardExecPath,
    become,
    release: () => fs.writeFileSync(released, ""),
    pids: () => ({
      runs: pidsIn({ name: runs }),
      children: pidsIn({ name: children }),
    }),
  };
}

/** Whether a process with this pid exists. */
function isRunning({ pid }: { readonly pid: number }): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isErrnoError(error) && error.code === "ESRCH") return false;
    throw error;
  }
}

/** Wait until no process has this pid. */
export const eventuallyGone = ({ pid }: { readonly pid: number }) =>
  eventually({
    description: `process ${pid} ending`,
    probe: () => Promise.resolve(isRunning({ pid }) ? undefined : true),
  });
