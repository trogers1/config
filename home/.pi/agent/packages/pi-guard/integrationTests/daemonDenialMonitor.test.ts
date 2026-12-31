import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  maxDenialsPerRun,
  maxRecordedRuns,
  startDenialMonitor,
  type DenialMonitor,
} from "../daemon/denialMonitor";
import { handleCallBegin } from "../daemon/beginCall";
import { handleCallRequest } from "../daemon/calls";
import { maxCallRecords } from "../daemon/callTable";
import { maxLogLineLength, startDenialStream } from "../daemon/denialStream";
import { type HandlerConnection } from "../daemon/handler";
import { ownSession } from "../daemon/ownSession";
import { registerSession } from "../daemon/registerSession";
import {
  denialReportLimit,
  guardLogTag,
  newGuardRunId,
  wholeLogTagPattern,
} from "../modules/core.lib";
import { shellQuote } from "../modules/shell/parse";
import { callBegin, callRequest, newRequest } from "./support/callMessages";
import { eventually } from "./support/eventually";
import { inProcessAdapterConnection } from "./support/inProcessConnection";

// The denial monitor's bounds, which the real `log` cannot be made to reach: a
// line longer than it prints, more runs than a test can begin, and a start
// that fails. A script that follows a file stands in for `log`.
// `daemonCallFinish.process.test.ts` covers the monitor with the real one.

const sessionId = "session-1";
const newTag = () => guardLogTag({ runId: newGuardRunId() });

/** A line as `log` prints a kernel denial. */
const denialLine = ({
  logTag,
  name,
  processID = 0,
  repeats = "",
}: {
  readonly logTag: string;
  readonly name: string;
  readonly processID?: number;
  /** What the kernel puts before a repeat it sums up. */
  readonly repeats?: string;
}) =>
  `${JSON.stringify({
    eventMessage: `${repeats}Sandbox: touch(1) deny(1) file-write-create ${name}\n${logTag}`,
    processID,
    senderImagePath: "/System/Sandbox",
  })}\n`;

const reported = ({ name }: { readonly name: string }) => ({
  status: "reported",
  denials: [`file-write-create ${name} (touch)`],
  more: 0,
});

/** A monitor whose `log` prints what is appended to a file. */
function monitorWithLog() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pg-denials-"));
  const printed = path.join(directory, "printed");
  const logPath = path.join(directory, "log");
  fs.writeFileSync(printed, "header\n");
  const install = () =>
    fs.writeFileSync(
      logPath,
      `#!/bin/sh\nexec /usr/bin/tail -n +1 -f ${shellQuote({ value: printed })}\n`,
      { mode: 0o755 },
    );
  const start = (): DenialMonitor => {
    const monitor = startDenialMonitor({ logPath });
    onTestFinished(() => {
      monitor.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    return monitor;
  };
  const print = ({ text }: { readonly text: string }) =>
    fs.appendFileSync(printed, text);
  /** Wait until the monitor has read everything printed so far. */
  const allRead = ({ monitor }: { readonly monitor: DenialMonitor }) =>
    eventually({
      description: "the monitor reading what was printed",
      probe: async () => {
        const logTag = newTag();
        monitor.record({ logTag, sessionId: "probe" });
        print({ text: denialLine({ logTag, name: "/probe" }) });
        const { status } = await monitor.finish({ logTag, succeeded: false });
        return status === "reported" || undefined;
      },
    });
  return { install, start, print, allRead };
}

async function startedMonitor() {
  const log = monitorWithLog();
  log.install();
  const monitor = log.start();
  await log.allRead({ monitor });
  const record = (owner = sessionId) => {
    const logTag = newTag();
    monitor.record({ logTag, sessionId: owner });
    return logTag;
  };
  const finish = ({ logTag }: { readonly logTag: string }) =>
    monitor.finish({ logTag, succeeded: false });
  return {
    monitor,
    record,
    finish,
    print: log.print,
    allRead: () => log.allRead({ monitor }),
  };
}

describe("the denial monitor's bounds", () => {
  it.each([
    { label: "whole", parts: ["x".repeat(maxLogLineLength + 1), "\n"] },
    {
      label: "still unfinished",
      parts: ["x".repeat(maxLogLineLength + 1), "y".repeat(10), "\n"],
    },
  ])(
    "drops a line past the length limit ($label), and reads the next",
    async ({ parts }) => {
      const { record, finish, print, allRead } = await startedMonitor();
      const during = record();
      for (const text of parts) print({ text });
      await allRead();
      expect(await finish({ logTag: during })).toEqual({
        status: "unavailable",
      });

      const later = record();
      print({ text: denialLine({ logTag: later, name: "/later" }) });
      await allRead();
      expect(await finish({ logTag: later })).toEqual(
        reported({ name: "/later" }),
      );
    },
  );

  it("keeps a limited number of one run's denials", async () => {
    const { record, finish, print, allRead } = await startedMonitor();
    const logTag = record();
    for (let index = 0; index < maxDenialsPerRun + 5; index++)
      print({ text: denialLine({ logTag, name: `/f${index}` }) });
    await allRead();
    expect(await finish({ logTag })).toMatchObject({
      status: "reported",
      more: maxDenialsPerRun - denialReportLimit,
    });
  });

  it("drops the oldest run past the limit, which is then unavailable", async () => {
    const { record, finish, print } = await startedMonitor();
    const oldest = record();
    const second = record();
    for (let count = 2; count <= maxRecordedRuns; count++) record();
    print({ text: denialLine({ logTag: oldest, name: "/oldest" }) });
    print({ text: denialLine({ logTag: second, name: "/second" }) });
    // Not `allRead`: its own runs would push `second` out as well.
    expect(await finish({ logTag: second })).toEqual(
      reported({ name: "/second" }),
    );
    expect(await finish({ logTag: oldest })).toEqual({ status: "unavailable" });
  });

  it("makes room with the oldest run of the session that has the most", async () => {
    const { record, finish } = await startedMonitor();
    const oldest = record();
    const busy = "session-busy";
    const busysOldest = [record(busy), record(busy), record(busy)];
    for (let count = 4; count < maxRecordedRuns; count++) record(busy);

    record(busy);
    const others = [record("session-new"), record("session-new")];

    for (const logTag of [oldest, ...others])
      expect(await finish({ logTag })).toEqual({ status: "none" });
    for (const logTag of busysOldest)
      expect(await finish({ logTag })).toEqual({ status: "unavailable" });
  });

  it("drops the run of a call its session's table dropped, and no other's", async () => {
    const { monitor, finish } = await startedMonitor();
    const directories: string[] = [];
    const { connection: real, audit } = await inProcessAdapterConnection({
      directories,
    });
    const project = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
    );
    directories.push(project);
    onTestFinished(() => {
      audit.close();
      for (const directory of directories)
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const connection: HandlerConnection = {
      ...real,
      services: { ...real.services, denials: monitor },
    };
    const register = newRequest({ method: "session.register" });
    expect(
      registerSession({
        request: {
          ...register,
          params: { ...register.params, startupCwd: project },
        },
        connection,
      }),
    ).toMatchObject({ ok: true });
    const session = ownSession({ connection });
    if (session === undefined) throw new Error("No session was registered");
    const operation = { kind: "shell", command: "ls -la" } as const;
    const begin = async ({ callId }: { readonly callId: string }) => {
      await handleCallRequest({
        request: callRequest({ callId, operation }),
        connection,
      });
      expect(
        handleCallBegin({
          request: callBegin({ callId, operation }),
          connection,
        }),
      ).toMatchObject({ ok: true });
      const record = session.calls.record({ callId });
      if (record.state !== "begun" || record.logTag === undefined)
        throw new Error(`Call ${callId} has no run`);
      return { logTag: record.logTag, revisions: record.revisions };
    };
    const dropped = await begin({ callId: "dropped" });
    const kept = await begin({ callId: "kept" });
    for (let count = 2; count < maxCallRecords; count++)
      session.calls.reserve({
        callId: `waiting-${count}`,
        operation,
        reservedUnder: kept.revisions,
      });

    await handleCallRequest({
      request: callRequest({ callId: "one-more", operation }),
      connection,
    });

    expect(await finish(dropped)).toEqual({ status: "unavailable" });
    expect(await finish(kept)).toEqual({ status: "none" });
  });

  it("drops the runs of a session that ended, and no other's", async () => {
    const { monitor, record, finish } = await startedMonitor();
    const ended = record();
    const other = newTag();
    monitor.record({ logTag: other, sessionId: "session-2" });
    monitor.endSession({ sessionId });
    expect(await finish({ logTag: ended })).toEqual({ status: "unavailable" });
    expect(await finish({ logTag: other })).toEqual({ status: "none" });
  });

  it("reads the kernel's summary of repeats as the same denial", async () => {
    const { record, finish, print, allRead } = await startedMonitor();
    const logTag = record();
    for (const repeats of [
      "",
      "1 duplicate report for ",
      "2 duplicate reports for ",
    ])
      print({ text: denialLine({ logTag, name: "/again", repeats }) });
    await allRead();
    expect(await finish({ logTag })).toEqual(reported({ name: "/again" }));
  });

  it("reports no line that a process other than the kernel sent", async () => {
    const { record, finish, print, allRead } = await startedMonitor();
    const logTag = record();
    print({ text: denialLine({ logTag, name: "/forged", processID: 42 }) });
    await allRead();
    expect(await finish({ logTag })).toEqual({ status: "unavailable" });
  });

  it("tries again when log cannot start", async () => {
    const log = monitorWithLog();
    const monitor = log.start();
    const logTag = newTag();
    monitor.record({ logTag, sessionId });
    expect(await monitor.finish({ logTag, succeeded: false })).toEqual({
      status: "unavailable",
    });
    log.install();
    await log.allRead({ monitor });
  });

  it("waits twice as long before each further start of a log that ends at once", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pg-denials-"));
    const logPath = path.join(directory, "log");
    fs.writeFileSync(logPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const ends: number[] = [];
    const stream = startDenialStream({
      logPath,
      onLine: () => undefined,
      onGap: () => ends.push(performance.now()),
    });
    onTestFinished(() => {
      stream.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    const [first, second, third] = await eventually({
      description: "three ends",
      probe: () => {
        const [one, two, three] = ends;
        return Promise.resolve(
          one === undefined || two === undefined || three === undefined
            ? undefined
            : ([one, two, three] as const),
        );
      },
    });
    // Each wait is timed with the short run after it, and timers may fire a
    // little early.
    expect(second - first).toBeGreaterThan(980);
    expect(second - first).toBeLessThan(1900);
    expect(third - second).toBeGreaterThan(1980);
  });
});

describe("a whole log tag", () => {
  const logTag = newTag();

  it.each([
    { label: "a Guard run's", tag: logTag },
    { label: "one with sandbox-runtime's suffix", tag: `${logTag}_x1y2_SBX` },
  ])("is $label", ({ tag }) => {
    expect(tag).toMatch(wholeLogTagPattern);
  });

  it("is not one cut anywhere, or with text around it", () => {
    const cut = Array.from(logTag, (_, length) => logTag.slice(0, length));
    for (const text of [...cut, `${logTag}x`, `x${logTag}`, `${logTag}\n`])
      expect(text).not.toMatch(wholeLogTagPattern);
  });
});
