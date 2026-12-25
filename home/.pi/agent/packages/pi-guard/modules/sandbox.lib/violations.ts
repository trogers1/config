import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

/**
 * Seatbelt logs each denial with the log tag SRT derives from the run's
 * `commandId`: `CMD64_<base64 of its first 100 chars>_END_<session>`. A
 * fixed id prefix gives every Guard run the same base64 prefix, so one
 * `log stream` can select exactly Guard's runs.
 *
 * SRT's own monitor keeps only the first denial in each chunk the log
 * delivers, and the kernel batches a run's denials into one chunk. That
 * drops the denial that matters behind incidental noise, so Guard parses
 * every entry itself.
 */
const commandIdPrefix = "pi-guard-";
const encodedPrefix = Buffer.from(commandIdPrefix).toString("base64");
if (Buffer.from(commandIdPrefix).length % 3 !== 0)
  throw new Error("The run-id prefix must encode to a stable base64 prefix");

/** Denials every process hits; they never explain a failure. */
const incidentalDenials = [
  "sysctl-read kern.iossupportversion",
  "system-info vfs.disk-space",
  "mDNSResponder",
  "mach-lookup com.apple.diagnosticd",
  "mach-lookup com.apple.analyticsd",
];

/** Denials arrive within ~15 ms of a run's exit; wait a little longer. */
const settleMilliseconds = 150;
/** Report at most this many distinct denials per run. */
const reportLimit = 20;

const denialLine = /Sandbox:\s+(\S+?)\(\d+\) deny\(\d+\) (.+)$/;
const tagLine = /^CMD64_(\S+?)_END_/;

export type SandboxViolationMonitor = {
  /** A fresh id for one run; record its denials until `finish`. */
  readonly begin: () => string;
  /**
   * Stop recording the run. For a failed run, its denials as text to append
   * to its output; a run that succeeded reports nothing and does not wait.
   */
  readonly finish: (options: {
    readonly commandId: string;
    readonly failed: boolean;
  }) => Promise<string>;
  readonly stop: () => void;
};

/**
 * Stream macOS kernel sandbox denials for Guard's runs. Resolves once the
 * stream is attached, so a run started afterwards cannot be missed.
 */
export async function startSandboxViolationMonitor(): Promise<SandboxViolationMonitor> {
  const recording = new Map<string, string[]>();
  let failure: string | undefined;
  const stream: ChildProcess = spawn(
    "/usr/bin/log",
    [
      "stream",
      "--style",
      "compact",
      "--predicate",
      `eventMessage CONTAINS "CMD64_${encodedPrefix}"`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let pending = "";
  let lastDenial: string | undefined;
  stream.stdout?.setEncoding("utf8");
  const attached = new Promise<void>((resolve) => {
    stream.stdout?.on("data", (chunk: string) => {
      resolve();
      const lines = `${pending}${chunk}`.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const denial = denialLine.exec(line);
        if (denial) {
          lastDenial = `${denial[2]} (${denial[1]})`;
          continue;
        }
        const tag = tagLine.exec(line);
        if (!tag || lastDenial === undefined) continue;
        const denials = recording.get(tag[1]);
        if (
          denials &&
          !incidentalDenials.some((noise) => lastDenial?.includes(noise))
        )
          denials.push(lastDenial);
        lastDenial = undefined;
      }
    });
    stream.on("error", (error) => {
      failure = error.message;
      resolve();
    });
    stream.on("exit", (code, signal) => {
      failure ??= `log stream exited (${signal ?? code})`;
      resolve();
    });
  });
  await attached;

  return {
    begin() {
      const commandId = `${commandIdPrefix}${randomUUID()}`;
      recording.set(Buffer.from(commandId).toString("base64"), []);
      return commandId;
    },
    async finish({ commandId, failed }) {
      const key = Buffer.from(commandId).toString("base64");
      if (!recording.has(key))
        throw new Error(`No sandbox run is recording as ${commandId}`);
      if (!failed) {
        recording.delete(key);
        return "";
      }
      if (failure !== undefined) {
        recording.delete(key);
        return `Sandbox denials unavailable: ${failure}`;
      }
      await new Promise((resolve) => setTimeout(resolve, settleMilliseconds));
      const denials = [...new Set(recording.get(key))];
      recording.delete(key);
      if (!denials.length) return "";
      const shown = denials.slice(0, reportLimit);
      const more = denials.length - shown.length;
      return [
        "Kernel sandbox denied:",
        ...shown.map((denial) => `  ${denial}`),
        ...(more > 0 ? [`  … and ${more} more`] : []),
      ].join("\n");
    },
    stop() {
      stream.kill("SIGTERM");
    },
  };
}
