import { execFileSync, spawn } from "node:child_process";

// A real FIFO planted where Guard expects a regular file. Opening a FIFO for
// reading blocks until a writer appears, which would hang a synchronous reader
// and, in a test, the whole run. `refusedBeforeWriter` therefore runs the code
// under test while a real writer opens the FIFO after `writerDelayMs`: code
// that blocks is released by that writer (and then fails the elapsed check)
// instead of hanging forever.

const writerDelayMs = 1500;

export function plantFifo({ filePath }: { readonly filePath: string }): void {
  execFileSync("/usr/bin/mkfifo", [filePath]);
}

/**
 * Run `run` with a delayed writer on the FIFO at `filePath`; report what it
 * returned and whether it finished before the writer opened the FIFO.
 */
export function refusedBeforeWriter<Result>({
  filePath,
  run,
}: {
  readonly filePath: string;
  readonly run: () => Result;
}): { readonly beforeWriter: boolean; readonly result: Result } {
  const writer = spawn(
    "/bin/sh",
    ["-c", `sleep ${writerDelayMs / 1000}; : > "$0"`, filePath],
    { stdio: "ignore" },
  );
  const started = Date.now();
  try {
    const result = run();
    return { beforeWriter: Date.now() - started < writerDelayMs, result };
  } finally {
    writer.kill("SIGKILL");
  }
}
