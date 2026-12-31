import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { guardLogTagPrefix } from "../modules/core.lib";
import { errorDetail, logLifecycle } from "./log";

// The daemon's one `log stream` of kernel sandbox denials (B6): it is started,
// started again after it ends, and stopped with the daemon. It reports lines
// and gaps, and decides nothing.

/** The lifecycle code logged each time the denial stream attaches. */
export const denialStreamAttachedCode = "denial_stream_attached";
/** The lifecycle code logged each time it ends, or could not start. */
export const denialStreamEndedCode = "denial_stream_ended";

const systemLogPath = "/usr/bin/log";

/**
 * How `log` marks a message it cut to its limit, about 1 KB. The cut can take
 * the whole tag with it, so the tag alone does not select such a denial.
 */
const truncationMark = "<…>";

/**
 * The kernel's Sandbox extension only: another process can log the same text,
 * but the system names the sender. Narrower than Pi's predicate.
 */
const denialPredicate = [
  "processID == 0",
  'senderImagePath ENDSWITH "/Sandbox"',
  `(eventMessage CONTAINS "${guardLogTagPrefix}" OR eventMessage ENDSWITH "${truncationMark}")`,
].join(" AND ");

/**
 * Runs its arguments until they end or its stdin does. The daemon holds the
 * other end of stdin, so however the daemon ends, a crash included, the
 * stream ends with it. `log` alone would stay until its next line.
 */
const stopWithDaemonScript =
  '"$@" & child=$!; exec >&-; read -r _; kill "$child" 2>/dev/null';

/** The longest line read, in UTF-16 units; a real denial's is about 2000. */
export const maxLogLineLength = 16 * 1024;

/** The wait before the stream is started again, doubled up to the longest. */
const firstRetryMs = 1000;
const longestRetryMs = 60_000;

export type DenialStream = {
  /** Whether a denial logged now would be read. */
  readonly isAttached: () => boolean;
  /** End the stream, and start no other. */
  readonly stop: () => void;
};

type LineHandlers = {
  /** One whole line, without its newline. */
  readonly onLine: ({ line }: { readonly line: string }) => void;
  /** Lines may have been missed: one was too long, or the stream ended. */
  readonly onGap: () => void;
};

/** Splits what it is given into lines, holding at most one long line's text. */
function lineSplitter({
  onLine,
  onGap,
}: LineHandlers): ({ chunk }: { readonly chunk: string }) => void {
  let pending = "";
  /** The rest of a line already reported as a gap is being dropped. */
  let dropping = false;
  return ({ chunk }) => {
    const lines = `${pending}${chunk}`.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (dropping) dropping = false;
      else if (line.length > maxLogLineLength) onGap();
      else onLine({ line });
    }
    if (dropping) pending = "";
    else if (pending.length > maxLogLineLength) {
      onGap();
      dropping = true;
      pending = "";
    }
  };
}

/** Start the stream; it never throws, and a failed start is tried again. */
export function startDenialStream({
  logPath = systemLogPath,
  onLine,
  onGap,
}: LineHandlers & {
  /** Another executable in place of `log`, for a test. */
  readonly logPath?: string;
}): DenialStream {
  let attachedAt: number | undefined;
  let retryMs = firstRetryMs;
  let stopped = false;
  let endCurrent: (() => void) | undefined;
  let retryTimer: NodeJS.Timeout | undefined;

  const ended = ({ reason }: { readonly reason: string }) => {
    // One that stayed attached was healthy: its end starts the waits afresh.
    if (
      attachedAt !== undefined &&
      performance.now() - attachedAt >= longestRetryMs
    )
      retryMs = firstRetryMs;
    attachedAt = undefined;
    endCurrent = undefined;
    onGap();
    if (stopped) return;
    logLifecycle({
      code: denialStreamEndedCode,
      detail: `${reason}; starting again in ${retryMs} ms`,
    });
    retryTimer = setTimeout(start, retryMs);
    retryMs = Math.min(retryMs * 2, longestRetryMs);
  };

  const start = () => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn("/bin/sh", [
        "-c",
        stopWithDaemonScript,
        "guard-denials",
        logPath,
        "stream",
        "--style",
        "ndjson",
        "--predicate",
        denialPredicate,
      ]);
    } catch (error) {
      ended({ reason: errorDetail({ error }) });
      return;
    }
    if (child.pid === undefined) {
      // It never started, and says why later. It has no pipes when the daemon
      // is out of descriptors. A stop before then has nothing to end.
      child.once("error", (error) => ended({ reason: errorDetail({ error }) }));
      return;
    }
    let over = false;
    const end = ({ reason }: { readonly reason: string }) => {
      if (over) return;
      over = true;
      child.stdin.end();
      ended({ reason });
    };
    endCurrent = () => end({ reason: "stopped" });
    const push = lineSplitter({ onLine, onGap });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (over) return;
      // `log` prints a header line once it is attached.
      if (attachedAt === undefined) {
        attachedAt = performance.now();
        logLifecycle({ code: denialStreamAttachedCode });
      }
      push({ chunk });
    });
    // Closed when `log` ends: the shell has closed its own copy.
    child.stdout.once("close", () => end({ reason: "log ended" }));
    // The shell may be gone already when stdin is ended.
    child.stdin.on("error", () => undefined);
    child.stderr.resume();
  };

  start();
  return {
    isAttached: () => attachedAt !== undefined,
    stop: () => {
      stopped = true;
      clearTimeout(retryTimer);
      endCurrent?.();
    },
  };
}
