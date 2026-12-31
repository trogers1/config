import { Type } from "typebox";
import {
  denialReport,
  denialSettleMilliseconds,
  denialText,
  isIncidentalDenial,
  terminalSafeText,
  wholeLogTagPattern,
} from "../modules/core.lib";
import { parseOrThrow } from "../modules/policyHelpers";
import { type SandboxDenials } from "../modules/protocol.lib";
import { startDenialStream } from "./denialStream";

// Which denials belong to which run (B6, D32). A sandboxed process chooses the
// names in its denials, so a denial is a run's only when the last line of the
// kernel's message is exactly that run's tag. One that may have been missed,
// or names no run, makes every run recording then incomplete: such a run is
// never told `none`.

/**
 * Runs recorded at once. Past it the oldest run of the session with the
 * most is dropped, and unavailable.
 */
export const maxRecordedRuns = 1024;

/** Distinct denials kept for one run; later ones are not counted. */
export const maxDenialsPerRun = 100;

export type DenialMonitor = {
  /** Record the run with this tag until it finishes or is dropped. */
  readonly record: ({
    logTag,
    sessionId,
  }: {
    readonly logTag: string;
    readonly sessionId: string;
  }) => void;
  /**
   * What the kernel denied the run, which is then no longer recorded. A run
   * that succeeded is `none` at once; a failed one waits for late denials.
   */
  readonly finish: ({
    logTag,
    succeeded,
  }: {
    readonly logTag: string;
    readonly succeeded: boolean;
  }) => Promise<SandboxDenials>;
  /** Drop a run that will not finish. */
  readonly drop: ({ logTag }: { readonly logTag: string }) => void;
  /** Drop every run of a session that ended. */
  readonly endSession: ({ sessionId }: { readonly sessionId: string }) => void;
  /** End the log stream. */
  readonly stop: () => void;
};

type RecordedRun = {
  readonly sessionId: string;
  /** Distinct, in the order they came, ready to show. */
  readonly denials: Set<string>;
  /** Whether every denial of the run so far was read. */
  complete: boolean;
};

/** What the monitor reads of an entry, which only the kernel can have sent. */
const logEntrySchema = Type.Object({
  eventMessage: Type.String(),
  processID: Type.Literal(0),
  senderImagePath: Type.String({ pattern: "/Sandbox$" }),
});

/**
 * A denial's message up to its tag: the process, then what was denied it. The
 * kernel sums up quick repeats as `2 duplicate reports for Sandbox: ...`.
 */
const deniedPattern =
  /^(?:\d+ duplicate reports? for )?Sandbox: (.+?)\(\d+\) deny\(\d+\) (.+)$/su;

/** The message of a log line; `undefined` when it is no log entry. */
function messageIn({ line }: { readonly line: string }): string | undefined {
  try {
    return parseOrThrow({
      unverifiedData: JSON.parse(line),
      schema: logEntrySchema,
      message: "a log entry",
    }).eventMessage;
  } catch {
    // The caller counts it as a denial that may have been missed.
    return undefined;
  }
}

/** The monitor, with its log stream started. */
export function startDenialMonitor({
  logPath,
}: Pick<
  Parameters<typeof startDenialStream>[0],
  "logPath"
> = {}): DenialMonitor {
  // Insertion order is age order, which is what the limit needs.
  const runs = new Map<string, RecordedRun>();

  const missed = () => {
    for (const run of runs.values()) run.complete = false;
  };

  const drop = ({ logTag }: { readonly logTag: string }) => {
    const run = runs.get(logTag);
    if (run === undefined) return;
    // It may be waiting to finish, and hears of no denial from now on.
    run.complete = false;
    runs.delete(logTag);
  };

  /** The oldest run of the session with the most, so no other makes room. */
  const dropFromBusiest = () => {
    const tagsBySession = new Map<string, string[]>();
    for (const [logTag, { sessionId }] of runs) {
      const tags = tagsBySession.get(sessionId);
      if (tags === undefined) tagsBySession.set(sessionId, [logTag]);
      else tags.push(logTag);
    }
    const [busiest] = [...tagsBySession.values()].sort(
      (left, right) => right.length - left.length,
    );
    if (busiest?.[0] !== undefined) drop({ logTag: busiest[0] });
  };

  const read = ({ line }: { readonly line: string }) => {
    const message = messageIn({ line });
    const tagStart = message?.lastIndexOf("\n") ?? -1;
    const tag = message?.slice(tagStart + 1);
    // `log`'s own first line comes here too, before any run is complete.
    if (
      message === undefined ||
      tag === undefined ||
      tagStart < 0 ||
      !wholeLogTagPattern.test(tag)
    ) {
      missed();
      return;
    }
    // Pi's runs, another daemon's, and runs that have finished are not here.
    const run = runs.get(tag);
    if (run === undefined) return;
    const denied = deniedPattern.exec(message.slice(0, tagStart));
    if (denied?.[1] === undefined || denied[2] === undefined) {
      run.complete = false;
      return;
    }
    const denial = denialText({ processName: denied[1], denied: denied[2] });
    if (isIncidentalDenial({ denial }) || run.denials.size >= maxDenialsPerRun)
      return;
    run.denials.add(terminalSafeText({ text: denial }));
  };

  const stream = startDenialStream({ logPath, onLine: read, onGap: missed });

  return {
    record: ({ logTag, sessionId }) => {
      if (runs.size >= maxRecordedRuns) dropFromBusiest();
      runs.set(logTag, {
        sessionId,
        denials: new Set(),
        complete: stream.isAttached(),
      });
    },
    finish: async ({ logTag, succeeded }) => {
      const run = runs.get(logTag);
      if (succeeded) {
        drop({ logTag });
        return { status: "none" };
      }
      if (run === undefined) return { status: "unavailable" };
      await new Promise((resolve) =>
        setTimeout(resolve, denialSettleMilliseconds),
      );
      runs.delete(logTag);
      const { shown, more } = denialReport({ denials: run.denials });
      if (shown.length > 0) return { status: "reported", denials: shown, more };
      return { status: run.complete ? "none" : "unavailable" };
    },
    drop,
    endSession: ({ sessionId }) => {
      for (const [logTag, run] of runs)
        if (run.sessionId === sessionId) drop({ logTag });
    },
    stop: stream.stop,
  };
}
