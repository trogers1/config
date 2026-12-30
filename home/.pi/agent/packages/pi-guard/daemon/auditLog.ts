import fs from "node:fs";
import path from "node:path";
import { parseOrThrow } from "../modules/policyHelpers";
import {
  auditRecordSchema,
  auditRecordVersion,
  type AuditEvent,
  type AuditRecord,
} from "./auditRecords";
import { fsyncDirectory, privateFileMode } from "./durableFiles";
import {
  PrivateFileError,
  assertPrivateRegularFile,
  type PrivateFileProblem,
} from "./privateFile";
import { redactString } from "./redact";
import { assertPrivateDirectory } from "./runDirectory";

// D21, D31: the audit log. A directory of JSONL segments named
// `audit-<firstSeq>.jsonl`, mode 0600, each at most `segmentBytes`, at most
// `segmentCount` kept. Appends are synchronous and flushed when a segment is
// rolled and when the log closes, not per record: a crash can lose the last
// few records, and a torn last line is recovered on the next open. Every
// string is redacted at `append`, the one place records are written.
//
// Retention names its loss: dropping the oldest segments writes an
// `audit.truncated` record at the head of the new one, and the reader reports
// any gap or corrupt line instead of presenting a complete log.
//
// An unclean end names itself too. A healthy `close` writes `audit.closed`;
// opening a log whose newest record is anything else skips one seq and starts
// a segment with `audit.unclean_end` (or `audit.recovered` for a torn tail).
// A crash or a failed write can lose records without leaving a gap, so this
// marker, not the seq, is what shows the loss.

/** The smallest segment: room for a marker, a recovery record and an event. */
export const minAuditSegmentBytes = 1024;

const segmentPattern = /^audit-([1-9][0-9]*)\.jsonl$/;
const newline = "\n";
const newlineByte = 0x0a;

/**
 * The private-file problems a segment check can report. No size cap is passed
 * and the path is never opened there, so a symlink, an access or an oversize
 * refusal cannot happen.
 */
const segmentFileProblems = [
  "not_regular_file",
  "wrong_owner",
  "wrong_mode",
] as const satisfies readonly PrivateFileProblem[];
type SegmentFileProblem = (typeof segmentFileProblems)[number];

/** Why the audit log refused to open, write or read. */
export type AuditLogProblem =
  | "invalid_bounds"
  | "unexpected_entry"
  | SegmentFileProblem
  | "record_too_large"
  | "short_write"
  | "failed"
  | "closed";

export class AuditLogError extends Error {
  readonly problem: AuditLogProblem;

  constructor({
    problem,
    detail,
    cause,
  }: {
    readonly problem: AuditLogProblem;
    readonly detail: string;
    readonly cause?: unknown;
  }) {
    super(`Audit log (${problem}): ${detail}`, { cause });
    this.name = "AuditLogError";
    this.problem = problem;
  }
}

export type AuditLog = {
  /**
   * Record an event: assigns `seq`, `time` and `epoch`, redacts, writes. A
   * write or roll that fails fails the log: every later append throws, and the
   * seq the failed record would have had is skipped so a reader sees the gap.
   * A record too large for a segment is refused, also skipping its seq, and
   * the log keeps working.
   */
  readonly append: ({ event }: { readonly event: AuditEvent }) => void;
  /**
   * Record `audit.closed` if the log is healthy, flush and close. Appending
   * afterwards throws.
   */
  readonly close: () => void;
};

function segmentPath({
  directory,
  firstSeq,
}: {
  readonly directory: string;
  readonly firstSeq: number;
}): string {
  return path.join(directory, `audit-${firstSeq}.jsonl`);
}

/**
 * Refuse a segment that is not a private regular file of this uid, from what
 * an lstat or an open descriptor's fstat says about it. The one check for
 * listing, reading and the append reopen.
 */
function assertPrivateSegment({
  name,
  stat,
}: {
  readonly name: string;
  readonly stat: fs.Stats;
}): void {
  try {
    assertPrivateRegularFile({ filePath: name, stat });
  } catch (cause) {
    if (!(cause instanceof PrivateFileError)) throw cause;
    const problem = segmentFileProblems.find((each) => each === cause.problem);
    if (problem === undefined) throw cause;
    throw new AuditLogError({
      problem,
      detail: `${name}: ${cause.detail}`,
      cause,
    });
  }
}

/** The first seq of every segment, oldest first. Anything else is refused. */
function listSegments({ directory }: { readonly directory: string }): number[] {
  const firstSeqs = fs.readdirSync(directory).map((name) => {
    const match = segmentPattern.exec(name);
    if (match?.[1] === undefined)
      throw new AuditLogError({
        problem: "unexpected_entry",
        detail: `${name} is not an audit segment`,
      });
    assertPrivateSegment({
      name,
      stat: fs.lstatSync(path.join(directory, name)),
    });
    return Number(match[1]);
  });
  return firstSeqs.sort((first, second) => first - second);
}

/**
 * Read a segment without following a symlink or blocking on a FIFO swapped in
 * after `listSegments` checked the entry.
 */
function readSegment({
  directory,
  firstSeq,
}: {
  readonly directory: string;
  readonly firstSeq: number;
}): Buffer {
  const descriptor = fs.openSync(
    segmentPath({ directory, firstSeq }),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    assertPrivateSegment({
      name: `audit-${firstSeq}.jsonl`,
      stat: fs.fstatSync(descriptor),
    });
    return fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function parseAuditLine({ line }: { readonly line: string }): AuditRecord {
  return parseOrThrow({
    unverifiedData: JSON.parse(line),
    schema: auditRecordSchema,
    message: "Invalid audit record",
  });
}

function redactingReplacer(_key: string, value: unknown): unknown {
  return typeof value === "string" ? redactString({ value }) : value;
}

function openSegment({
  directory,
  firstSeq,
}: {
  readonly directory: string;
  readonly firstSeq: number;
}): number {
  const descriptor = fs.openSync(
    segmentPath({ directory, firstSeq }),
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_APPEND |
      fs.constants.O_NOFOLLOW,
    privateFileMode,
  );
  // open's mode is masked by the umask, which can only remove bits.
  fs.fchmodSync(descriptor, privateFileMode);
  return descriptor;
}

function writeLine({
  descriptor,
  line,
}: {
  readonly descriptor: number;
  readonly line: string;
}): number {
  const bytes = Buffer.from(line);
  const written = fs.writeSync(descriptor, bytes);
  if (written !== bytes.length)
    throw new AuditLogError({
      problem: "short_write",
      detail: `wrote ${written} of ${bytes.length} bytes`,
    });
  return bytes.length;
}

/** A segment's complete lines and the bytes after its last newline (torn). */
function splitSegment({ content }: { readonly content: Buffer }): {
  readonly lines: string[];
  readonly tornBytes: number;
} {
  const completeEnd = content.lastIndexOf(newlineByte) + 1;
  return {
    lines: content
      .subarray(0, completeEnd)
      .toString()
      .split(newline)
      .slice(0, -1),
    tornBytes: content.length - completeEnd,
  };
}

/**
 * What the newest segment says about where to continue: its last valid record
 * (`undefined` if it has none) and the bytes after its last newline (a torn
 * record).
 */
function scanLatestSegment({
  directory,
  firstSeq,
}: {
  readonly directory: string;
  readonly firstSeq: number;
}): {
  readonly last: AuditRecord | undefined;
  readonly tornBytes: number;
} {
  const { lines, tornBytes } = splitSegment({
    content: readSegment({ directory, firstSeq }),
  });
  // Only the last good seq matters to the writer. Corrupt lines are the
  // reader's to report, so the scan walks back to the newest valid one.
  for (const line of lines.reverse()) {
    try {
      return { last: parseAuditLine({ line }), tornBytes };
    } catch {
      // Not a valid record: try the one before it.
    }
  }
  return { last: undefined, tornBytes };
}

/**
 * The epoch of the newest valid record in the newest of `segments` that has
 * one, or `null` when none does. A crash right after a roll leaves an empty
 * newest segment, so the epoch is in an older one.
 */
function newestEpoch({
  directory,
  segments,
}: {
  readonly directory: string;
  readonly segments: readonly number[];
}): AuditRecord["epoch"] | null {
  for (const firstSeq of [...segments].reverse()) {
    const { last } = scanLatestSegment({ directory, firstSeq });
    if (last !== undefined) return last.epoch;
  }
  return null;
}

/**
 * Open the log in a private directory. Continues the newest segment if it
 * ends with `audit.closed`; otherwise starts a new one, skipping a seq, that
 * begins with `audit.recovered` (torn tail) or `audit.unclean_end`.
 */
export function openAuditLog({
  directory,
  epoch,
  segmentBytes,
  segmentCount,
}: {
  readonly directory: string;
  readonly epoch: AuditRecord["epoch"];
  readonly segmentBytes: number;
  readonly segmentCount: number;
}): AuditLog {
  if (segmentBytes < minAuditSegmentBytes || segmentCount < 1)
    throw new AuditLogError({
      problem: "invalid_bounds",
      detail: `segmentBytes must be at least ${minAuditSegmentBytes} and segmentCount at least 1`,
    });
  assertPrivateDirectory({ directory });
  const segments = listSegments({ directory });
  let descriptor: number | undefined;
  let size = 0;
  let nextSeq = 1;
  let closed = false;
  /** Set by the first write or roll that fails; the log never writes again. */
  let failure: { readonly error: unknown } | undefined;

  function encode({
    event,
    seq,
  }: {
    readonly event: AuditEvent;
    readonly seq: number;
  }): string {
    const record = parseOrThrow({
      unverifiedData: {
        v: auditRecordVersion,
        seq,
        time: new Date().toISOString(),
        epoch,
        ...event,
      },
      schema: auditRecordSchema,
      message: "Invalid audit event",
    });
    return `${JSON.stringify(record, redactingReplacer)}${newline}`;
  }

  /**
   * Begin a segment named for `nextSeq` with `leading` events at its head
   * (after an `audit.truncated` record if retention drops segments). The new
   * file is complete before any state changes or old file is removed, so a
   * failure leaves the log as it was.
   */
  function startSegment({
    leading,
  }: {
    readonly leading: readonly AuditEvent[];
  }): void {
    const firstSeq = nextSeq;
    const kept = [...segments, firstSeq];
    const dropped = kept.slice(0, Math.max(0, kept.length - segmentCount));
    const remaining = kept.slice(dropped.length);
    const head: AuditEvent[] =
      dropped.length === 0
        ? [...leading]
        : [
            {
              kind: "audit.truncated",
              droppedThroughSeq: (remaining[0] ?? firstSeq) - 1,
            },
            ...leading,
          ];
    const newDescriptor = openSegment({ directory, firstSeq });
    let newSize = 0;
    let seq = firstSeq;
    try {
      for (const event of head) {
        newSize += writeLine({
          descriptor: newDescriptor,
          line: encode({ event, seq }),
        });
        seq += 1;
      }
    } catch (error) {
      fs.closeSync(newDescriptor);
      fs.rmSync(segmentPath({ directory, firstSeq }), { force: true });
      throw error;
    }
    if (descriptor !== undefined) {
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
    }
    descriptor = newDescriptor;
    size = newSize;
    nextSeq = seq;
    segments.splice(0, segments.length, ...remaining);
    fsyncDirectory({ directory });
    for (const droppedSeq of dropped)
      fs.rmSync(segmentPath({ directory, firstSeq: droppedSeq }));
    if (dropped.length > 0) fsyncDirectory({ directory });
  }

  const latest = segments.at(-1);
  if (latest === undefined) {
    startSegment({ leading: [] });
  } else {
    const { last, tornBytes } = scanLatestSegment({
      directory,
      firstSeq: latest,
    });
    const lastSeq = last?.seq ?? latest - 1;
    if (tornBytes === 0 && last?.kind === "audit.closed") {
      nextSeq = lastSeq + 1;
      const reopened = fs.openSync(
        segmentPath({ directory, firstSeq: latest }),
        fs.constants.O_WRONLY |
          fs.constants.O_APPEND |
          fs.constants.O_NOFOLLOW |
          fs.constants.O_NONBLOCK,
      );
      // The path may have been swapped since it was listed and scanned.
      try {
        const stat = fs.fstatSync(reopened);
        assertPrivateSegment({
          name: path.basename(segmentPath({ directory, firstSeq: latest })),
          stat,
        });
        size = stat.size;
      } catch (error) {
        fs.closeSync(reopened);
        throw error;
      }
      descriptor = reopened;
    } else {
      // The run did not end with `audit.closed`. Whatever it lost would have
      // had seq lastSeq + 1; skip it so the gap shows, and lead the new
      // segment with the record that explains it. A torn tail is already an
      // unclean end, so it needs no second marker.
      nextSeq = lastSeq + 2;
      startSegment({
        leading: [
          tornBytes > 0
            ? {
                kind: "audit.recovered",
                tornSegmentFirstSeq: latest,
                discardedBytes: tornBytes,
              }
            : {
                kind: "audit.unclean_end",
                previousEpoch: newestEpoch({ directory, segments }),
              },
        ],
      });
    }
  }

  function tooLarge({ bytes }: { readonly bytes: number }): AuditLogError {
    return new AuditLogError({
      problem: "record_too_large",
      detail: `a ${bytes} byte record does not fit a ${segmentBytes} byte segment`,
    });
  }

  /** Roll if needed, then write. Throws what refuses or fails the record. */
  function write({
    event,
    firstLine,
  }: {
    readonly event: AuditEvent;
    readonly firstLine: string;
  }): void {
    let line = firstLine;
    if (size > 0 && size + Buffer.byteLength(line) > segmentBytes) {
      startSegment({ leading: [] });
      line = encode({ event, seq: nextSeq });
    }
    const bytes = Buffer.byteLength(line);
    if (size + bytes > segmentBytes) throw tooLarge({ bytes });
    if (descriptor === undefined)
      throw new AuditLogError({
        problem: "closed",
        detail: "the log has no open segment",
      });
    size += writeLine({ descriptor, line });
  }

  function appendEvent({ event }: { readonly event: AuditEvent }): void {
    if (closed)
      throw new AuditLogError({
        problem: "closed",
        detail: "the log is closed",
      });
    if (failure !== undefined)
      throw new AuditLogError({
        problem: "failed",
        detail: "an earlier write failed, so the log writes nothing more",
        cause: failure.error,
      });
    const firstLine = encode({ event, seq: nextSeq });
    // Refuse before rolling: a record no segment can hold must not cost a
    // segment (O2). Its seq is skipped, so the reader shows the gap.
    const bytes = Buffer.byteLength(firstLine);
    try {
      if (bytes > segmentBytes) throw tooLarge({ bytes });
      write({ event, firstLine });
    } catch (error) {
      // The record had a seq: it is consumed whether refused or failed.
      nextSeq += 1;
      const refused =
        error instanceof AuditLogError && error.problem === "record_too_large";
      if (!refused) failure = { error };
      throw error;
    }
    nextSeq += 1;
  }

  return {
    append: appendEvent,
    close() {
      if (closed) return;
      try {
        // Only a healthy log vouches for its own end; a failed one stays
        // unmarked so the next open reports the unclean end.
        if (failure === undefined && descriptor !== undefined)
          appendEvent({ event: { kind: "audit.closed" } });
      } finally {
        closed = true;
        if (descriptor !== undefined)
          try {
            fs.fsyncSync(descriptor);
          } finally {
            fs.closeSync(descriptor);
          }
      }
    },
  };
}

/** A way the log on disk is not a complete, intact sequence. */
export type AuditProblem =
  | {
      /** Records between these seqs are missing (afterSeq 0: from the start). */
      readonly kind: "seq_gap";
      readonly afterSeq: number;
      readonly nextSeq: number;
    }
  | {
      readonly kind: "corrupt_line";
      readonly segmentFirstSeq: number;
      readonly lineNumber: number;
    }
  | {
      readonly kind: "torn_final_line";
      readonly segmentFirstSeq: number;
      readonly bytes: number;
    };

/**
 * Read every segment oldest first. The records are the valid ones; `problems`
 * lists every gap, corrupt line and torn line, so a log that lost records,
 * through retention, a crash or tampering, never reads as complete.
 */
export function readAuditLog({ directory }: { readonly directory: string }): {
  readonly records: readonly AuditRecord[];
  readonly problems: readonly AuditProblem[];
} {
  assertPrivateDirectory({ directory });
  const records: AuditRecord[] = [];
  const problems: AuditProblem[] = [];
  let previousSeq = 0;
  for (const firstSeq of listSegments({ directory })) {
    const { lines, tornBytes } = splitSegment({
      content: readSegment({ directory, firstSeq }),
    });
    lines.forEach((line, index) => {
      let record: AuditRecord;
      try {
        record = parseAuditLine({ line });
      } catch {
        problems.push({
          kind: "corrupt_line",
          segmentFirstSeq: firstSeq,
          lineNumber: index + 1,
        });
        return;
      }
      if (record.seq !== previousSeq + 1)
        problems.push({
          kind: "seq_gap",
          afterSeq: previousSeq,
          nextSeq: record.seq,
        });
      previousSeq = record.seq;
      records.push(record);
    });
    if (tornBytes > 0)
      problems.push({
        kind: "torn_final_line",
        segmentFirstSeq: firstSeq,
        bytes: tornBytes,
      });
  }
  return { records, problems };
}
