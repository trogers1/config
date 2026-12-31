import { randomUUID } from "node:crypto";

// What every reader of the kernel's sandbox denials shares: how a run's log
// tag is made, which denials say nothing, and how many a report shows. Pi's
// monitor (`sandbox.lib/violations.ts`) and the daemon's use it; each parses
// `log stream` itself, because they ask it for different formats.

/**
 * Seatbelt logs each denial with the profile's log tag, in sandbox-runtime's
 * form: `CMD64_<base64 of the run id>_END_`, which sandbox-runtime follows
 * with a suffix of its own. A fixed id prefix gives every Guard run the same
 * base64 prefix, so one `log stream` can select exactly Guard's runs.
 */
const runIdPrefix = "pi-guard-";
if (Buffer.from(runIdPrefix).length % 3 !== 0)
  throw new Error("The run-id prefix must encode to a stable base64 prefix");

const encoded = ({ text }: { readonly text: string }) =>
  Buffer.from(text).toString("base64");

/** What surrounds the encoded run id in a log tag. */
const tagStart = "CMD64_";
const tagEnd = "_END_";

/** What the log tag of every Guard run starts with. */
export const guardLogTagPrefix = `${tagStart}${encoded({ text: runIdPrefix })}`;

/**
 * A whole log tag and nothing else, with or without sandbox-runtime's suffix.
 * A tag that was cut, or has anything else after it, does not match.
 */
export const wholeLogTagPattern = new RegExp(
  `^${tagStart}[A-Za-z0-9+/=]+${tagEnd}(?:_[a-z0-9]+_SBX)?$`,
  "u",
);

/** A new id for one sandboxed run. */
export function newGuardRunId(): string {
  return `${runIdPrefix}${randomUUID()}`;
}

/** The log tag of the run `runId`, without a suffix. */
export function guardLogTag({ runId }: { readonly runId: string }): string {
  return `${tagStart}${encoded({ text: runId })}${tagEnd}`;
}

/** Denials every process hits; they never explain a failure. */
const incidentalDenials = [
  "sysctl-read kern.iossupportversion",
  "system-info vfs.disk-space",
  "mDNSResponder",
  "mach-lookup com.apple.diagnosticd",
  "mach-lookup com.apple.analyticsd",
];

/** Whether every process hits this denial, so that it explains nothing. */
export function isIncidentalDenial({
  denial,
}: {
  readonly denial: string;
}): boolean {
  return incidentalDenials.some((noise) => denial.includes(noise));
}

/** A denial as a report shows it: what was denied, then to which process. */
export function denialText({
  denied,
  processName,
}: {
  readonly denied: string;
  readonly processName: string;
}): string {
  return `${denied} (${processName})`;
}

/** Denials arrive within ~15 ms of a run's exit; wait a little longer. */
export const denialSettleMilliseconds = 150;

/** Report at most this many distinct denials per run. */
export const denialReportLimit = 20;

/** The distinct denials a report shows, and how many it leaves out. */
export function denialReport({
  denials,
}: {
  readonly denials: Iterable<string>;
}): { readonly shown: string[]; readonly more: number } {
  const distinct = [...new Set(denials)];
  const shown = distinct.slice(0, denialReportLimit);
  return { shown, more: distinct.length - shown.length };
}
