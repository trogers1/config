import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, onTestFinished } from "vitest";
import { createApproverHub } from "../daemon/approverHub";
import { createSandboxGate } from "../daemon/sandboxGate";
import { selfCheckIds } from "../daemon/selfCheck";
import { auditedStateRoot } from "./support/auditedStore";
import {
  eventuallyGone,
  installGuardExec,
  type CheckBehaviour,
} from "./support/checkedGuardExec";
import { sandboxCheckRecords } from "./support/devDaemon";
import { eventually } from "./support/eventually";

// When the gate runs a self-check by itself (B6). In this process, because a
// daemon that stops takes its timers with it, so only the gate can show that
// it left none. The audit log, the approver hub and the check's processes are
// real. `daemonSandboxCheck.process.test.ts` covers the gate in the daemon.

const recheckIntervalMs = 1000;
/** Longer than the interval, by enough for a run it started to be seen. */
const pastTheInterval = recheckIntervalMs + 500;
/** Timers may fire this much before the clock says so. */
const clockSlackMs = 20;

const failedCheck: CheckBehaviour = {
  kind: "prints",
  stdout: JSON.stringify({
    ok: false,
    checks: selfCheckIds.map((id) => ({ id, passed: false })),
  }),
  exitCode: 1,
};

/** A gate that has not run a check, on a state root of its own. */
function newGate({ guardExecPath }: { readonly guardExecPath: string }) {
  const directories: string[] = [];
  const { stateRoot, audit } = auditedStateRoot({ directories });
  const gate = createSandboxGate({
    guardExecPath,
    timeoutMs: 1000,
    recheckIntervalMs,
    audit,
    approvers: createApproverHub(),
  });
  onTestFinished(() => {
    gate.stop();
    audit.close();
    for (const directory of directories)
      fs.rmSync(directory, { recursive: true, force: true });
  });
  return { gate, records: () => sandboxCheckRecords({ stateRoot }) };
}

/** A gate whose first check timed out. */
async function timedOutGate() {
  const guardExec = installGuardExec({ behaviour: { kind: "blocked" } });
  const { gate, records } = newGate(guardExec);
  expect(await gate.check()).toEqual({
    status: "failed",
    code: "check_timed_out",
  });
  return { guardExec, gate, records };
}

describe("a check the gate runs again by itself", () => {
  it("waits for the interval after one that timed out, with Bash shut, and is recorded", async () => {
    const { guardExec, gate, records } = await timedOutGate();
    const failedAt = performance.now();
    guardExec.become({ kind: "real" });

    await eventually({
      description: "the second run",
      probe: () => {
        const second = guardExec.pids().runs[1];
        if (second === undefined) expect(gate.refusal()).toBeDefined();
        return Promise.resolve(second);
      },
    });
    expect(performance.now() - failedAt).toBeGreaterThanOrEqual(
      recheckIntervalMs - clockSlackMs,
    );
    await eventually({
      description: "Bash opening",
      probe: () => Promise.resolve(gate.refusal() === undefined || undefined),
    });
    expect(records().at(-1)).toMatchObject({ kind: "sandbox.check_passed" });
  });

  it("follows one that could not be started", async () => {
    const guardExec = installGuardExec({ behaviour: { kind: "real" } });
    const elsewhere = `${guardExec.guardExecPath}-moved`;
    fs.renameSync(guardExec.guardExecPath, elsewhere);
    const { gate } = newGate(guardExec);
    expect(await gate.check()).toEqual({
      status: "failed",
      code: "check_not_started",
    });
    fs.renameSync(elsewhere, guardExec.guardExecPath);
    await eventually({
      description: "Bash opening",
      probe: () => Promise.resolve(gate.refusal() === undefined || undefined),
    });
  });

  it("never follows one that found the sandbox failing", async () => {
    const guardExec = installGuardExec({ behaviour: failedCheck });
    const { gate } = newGate(guardExec);
    expect(await gate.check()).toEqual({
      status: "failed",
      code: "check_failed",
    });
    await delay(pastTheInterval);
    expect(guardExec.pids().runs).toHaveLength(1);
  });

  it("is replaced by a check started another way", async () => {
    const { guardExec, gate } = await timedOutGate();
    guardExec.become(failedCheck);
    await gate.check();
    await delay(pastTheInterval);
    expect(guardExec.pids().runs).toHaveLength(2);
  });
});

describe("a gate that stops", () => {
  it("leaves no timer, and starts no check it was waiting to run", async () => {
    const { guardExec, gate } = await timedOutGate();
    const timers = () =>
      process.getActiveResourcesInfo().filter((name) => name === "Timeout")
        .length;
    const before = timers();
    gate.stop();
    // Counted in the tick it stopped in, so no other timer can come or go.
    expect(timers()).toBe(before - 1);
    await delay(pastTheInterval);
    expect(guardExec.pids().runs).toHaveLength(1);
  });

  it("ends one it started by itself, with its child, and records nothing", async () => {
    const { guardExec, gate, records } = await timedOutGate();
    const [run, child] = await eventually({
      description: "the second run and its child",
      probe: () => {
        const { runs, children } = guardExec.pids();
        const [second, started] = [runs[1], children[1]];
        return Promise.resolve(
          second === undefined || started === undefined
            ? undefined
            : ([second, started] as const),
        );
      },
    });
    gate.stop();
    for (const pid of [run, child]) await eventuallyGone({ pid });
    expect(records()).toHaveLength(1);
  });

  it("records nothing of a check that had yet to say it could not start", async () => {
    const { gate, records } = newGate({
      guardExecPath: path.join(import.meta.dirname, "no-such-guard-exec"),
    });
    const checking = gate.check();
    gate.stop();
    expect(await checking).toEqual({ status: "checking" });
    expect(records()).toEqual([]);
  });
});
