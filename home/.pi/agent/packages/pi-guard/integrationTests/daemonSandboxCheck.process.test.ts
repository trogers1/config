import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { minAuditSegmentBytes } from "../daemon/auditLog";
import {
  maxReportBytes,
  selfCheckIds,
  selfCheckReportSchema,
} from "../daemon/selfCheck";
import { type Operation } from "../modules/core.lib";
import { guardExecBinaryPath } from "../modules/nativeArtifacts";
import { parseOrThrow } from "../modules/policyHelpers";
import {
  type EventMessage,
  type SandboxFailureCode,
  type SandboxStatus,
} from "../modules/protocol.lib";
import {
  auditRecords,
  callBegin,
  callRequest,
  newRequest,
} from "./support/callMessages";
import {
  eventuallyGone,
  installGuardExec,
  type CheckBehaviour,
} from "./support/checkedGuardExec";
import {
  approverSnapshot,
  request,
  type DaemonClient,
} from "./support/daemonClient";
import {
  connect,
  eventuallyChecked,
  registeredAdapter,
  sandboxCheckRecords,
  startApprovingDaemon,
} from "./support/devDaemon";
import { eventually } from "./support/eventually";

// The sandbox self-check (B6) gates shell calls: the real daemon process and
// sockets, with this process as adapter and approver. Where a check must fail
// or hang, a fake executable stands at `guardExecPath`, because this host's
// sandbox works; every check that passes is the real guard-exec's.

const shellCall = { kind: "shell", command: "ls -la" } as const;
/** A shell command no rule names, so a usable sandbox leaves it an ASK. */
const askedShellCall = { kind: "shell", command: "unruled-command" } as const;
const usable = { status: "usable" } as const satisfies SandboxStatus;
const checking = { status: "checking" } as const satisfies SandboxStatus;
const anyString: unknown = expect.any(String);
const denied: unknown = expect.objectContaining({ decision: "deny" });

const requestCall = ({
  adapter,
  callId,
  operation,
}: {
  readonly adapter: DaemonClient;
  readonly callId: string;
  readonly operation: Operation;
}) =>
  request({
    client: adapter,
    role: "adapter",
    message: callRequest({ callId, operation }),
  });

const beginCall = ({
  adapter,
  callId,
  operation,
}: {
  readonly adapter: DaemonClient;
  readonly callId: string;
  readonly operation: Operation;
}) =>
  request({
    client: adapter,
    role: "adapter",
    message: callBegin({ callId, operation }),
  });

const checkAgain = ({ approver }: { readonly approver: DaemonClient }) =>
  request({
    client: approver,
    role: "approver",
    message: newRequest({ method: "sandbox.check" }),
  });

const sandboxChanged = ({ sandbox }: { readonly sandbox: SandboxStatus }) =>
  ({
    type: "event",
    event: "sandbox.changed",
    data: { sandbox },
  }) satisfies EventMessage<"sandbox.changed">;

/** A daemon whose guard-exec behaves so; not waited for past `ready`. */
async function startWith({
  behaviour,
  limits,
}: {
  readonly behaviour: CheckBehaviour;
} & Pick<NonNullable<Parameters<typeof startApprovingDaemon>[0]>, "limits">) {
  const guardExec = installGuardExec({ behaviour });
  const target = await startApprovingDaemon({
    guardExecPath: guardExec.guardExecPath,
    limits,
    awaitSandboxCheck: false,
  });
  return { guardExec, target };
}

/** A daemon whose first check has finished, an approver and an adapter. */
async function checkedDaemon({
  behaviour,
}: {
  readonly behaviour: CheckBehaviour;
}) {
  const { guardExec, target } = await startWith({ behaviour });
  await eventuallyChecked({ stateRoot: target.stateRoot, count: 1 });
  const { adapter } = await registeredAdapter({ target });
  const approver = await connect({ target, role: "approver" });
  const { sandbox } = await approverSnapshot({ approver });
  return { guardExec, target, adapter, approver, sandbox };
}

const passingReport = {
  ok: true,
  checks: selfCheckIds.map((id) => ({ id, passed: true })),
};
const reportFailing = ({ ids }: { readonly ids: readonly string[] }) => ({
  ok: false,
  checks: selfCheckIds.map((id) =>
    ids.includes(id)
      ? { id, passed: false, detail: "/private/secret/path: status 71" }
      : { id, passed: true },
  ),
});
const printing = ({
  report,
  exitCode,
}: {
  readonly report: unknown;
  readonly exitCode: number;
}): CheckBehaviour => ({
  kind: "prints",
  stdout: JSON.stringify(report),
  exitCode,
});
const guardProfileCheck = "S2.guard-profile-applies";
const failedCheck = printing({
  report: reportFailing({ ids: [guardProfileCheck] }),
  exitCode: 1,
});

describe("a self-check that passes", () => {
  it("expects exactly the checks the real guard-exec reports, in its order", () => {
    const report = parseOrThrow({
      unverifiedData: JSON.parse(
        execFileSync(guardExecBinaryPath, ["--self-check"], {
          encoding: "utf8",
        }),
      ),
      schema: selfCheckReportSchema,
      message: "a self-check report",
    });
    expect(report.checks?.map(({ id }) => id)).toEqual(selfCheckIds);
  });

  it("opens Bash with the real guard-exec, and is recorded once with its path", async () => {
    const target = await startApprovingDaemon({});
    const { adapter } = await registeredAdapter({ target });

    expect(
      await requestCall({ adapter, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true, result: { decision: "allow" } });
    expect(
      await beginCall({ adapter, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true, result: { execTicket: anyString } });
    expect(sandboxCheckRecords(target)).toEqual([
      expect.objectContaining({
        kind: "sandbox.check_passed",
        guardExecPath: guardExecBinaryPath,
      }),
    ]);
    const approver = await connect({ target, role: "approver" });
    expect((await approverSnapshot({ approver })).sandbox).toEqual(usable);
  });
});

describe("while the first self-check runs", () => {
  it("serves approvers and other tools, and holds a shell call until it passes", async () => {
    const { guardExec, target } = await startWith({
      behaviour: { kind: "blocked" },
    });
    const { adapter } = await registeredAdapter({ target });
    const approver = await connect({ target, role: "approver" });
    expect((await approverSnapshot({ approver })).sandbox).toEqual(checking);

    adapter.send({
      message: callRequest({ callId: "shell", operation: shellCall }),
    });
    const read = {
      kind: "path",
      context: "read",
      path: path.join(import.meta.dirname, "no-such-file"),
    } as const;
    // Answered first, though it was asked second.
    expect(
      await requestCall({ adapter, callId: "read", operation: read }),
    ).toMatchObject({ ok: true, result: { state: "pending" } });
    expect(await approver.nextFrame()).toMatchObject({ event: "ask.added" });
    expect(
      auditRecords({ target }).filter(({ kind }) => kind === "call.decided"),
    ).not.toContainEqual(expect.objectContaining({ callId: "shell" }));

    guardExec.release();
    expect(await adapter.nextResponse()).toMatchObject({
      ok: true,
      result: { state: "decided", decision: "allow" },
    });
    expect(await approver.nextFrame()).toEqual(
      sandboxChanged({ sandbox: usable }),
    );
  });

  it("ends a shell call's wait when the call is cancelled", async () => {
    const { target } = await startWith({ behaviour: { kind: "blocked" } });
    const { adapter } = await registeredAdapter({ target });
    const waiting = callRequest({ callId: "c1", operation: shellCall });
    adapter.send({ message: waiting });
    const cancel = newRequest({ method: "call.cancel" });
    adapter.send({ message: { ...cancel, params: { callId: "c1" } } });

    const answers = [
      await adapter.nextResponse(),
      await adapter.nextResponse(),
    ];
    expect(answers).toContainEqual(
      expect.objectContaining({
        requestId: cancel.requestId,
        result: { outcome: "cancelled" },
      }),
    );
    expect(answers).toContainEqual(
      expect.objectContaining({
        requestId: waiting.requestId,
        result: denied,
      }),
    );
    expect(sandboxCheckRecords(target)).toEqual([]);
  });

  it("drops a waiting shell call when its connection closes, and never decides it", async () => {
    const { guardExec, target } = await startWith({
      behaviour: { kind: "blocked" },
    });
    const { adapter } = await registeredAdapter({ target });
    adapter.send({
      message: callRequest({ callId: "c1", operation: shellCall }),
    });
    // Answered after the shell call was reserved: requests are read in order.
    await requestCall({
      adapter,
      callId: "c2",
      operation: { kind: "search", path: "." },
    });
    adapter.destroy();
    await eventually({
      description: "the waiting call's cancellation",
      probe: () =>
        Promise.resolve(
          auditRecords({ target }).find(
            (record) =>
              record.kind === "call.cancelled" &&
              record.callId === "c1" &&
              record.cause === "sessionEnded",
          ),
        ),
    });
    guardExec.release();
    await eventuallyChecked({ stateRoot: target.stateRoot, count: 1 });
    expect(
      auditRecords({ target }).filter(
        (record) => record.kind === "call.decided" && record.callId === "c1",
      ),
    ).toEqual([]);
  });

  it("ends the check, and what it started, when the daemon stops", async () => {
    const { guardExec, target } = await startWith({
      behaviour: { kind: "blocked" },
    });
    const child = await eventually({
      description: "the blocked check's child",
      probe: () => Promise.resolve(guardExec.pids().children[0]),
    });
    const [run] = guardExec.pids().runs;
    if (run === undefined) throw new Error("The check recorded no pid");

    expect(await target.stop()).toEqual({ code: 0, signal: null });

    for (const pid of [run, child]) await eventuallyGone({ pid });
    expect(sandboxCheckRecords(target)).toEqual([]);
  });
});

const failureRows: readonly {
  readonly label: string;
  readonly behaviour: CheckBehaviour;
  readonly code: SandboxFailureCode;
  readonly failedChecks?: readonly string[];
}[] = [
  {
    label: "a failed check",
    behaviour: failedCheck,
    code: "check_failed",
    failedChecks: [guardProfileCheck],
  },
  {
    label: "an exit without a report",
    behaviour: {
      kind: "prints",
      stdout: "",
      stderr: "usage: /private/secret/path\u202e\u001b[31m",
      exitCode: 125,
    },
    code: "check_exited",
  },
  {
    label: "guard-exec's own error, which lists no checks",
    behaviour: printing({
      report: {
        ok: false,
        error: { code: "self_check_scratch_unavailable", message: "/private" },
      },
      exitCode: 1,
    }),
    code: "check_exited",
  },
  {
    label: "a non-zero exit though every check passed",
    behaviour: printing({ report: passingReport, exitCode: 1 }),
    code: "check_exited",
  },
  {
    label: "output that is not JSON",
    behaviour: { kind: "prints", stdout: "all good", exitCode: 0 },
    code: "report_invalid",
  },
  {
    label: "a check guard-exec does not have",
    behaviour: printing({
      report: {
        ...passingReport,
        checks: [...passingReport.checks, { id: "S9.made-up", passed: true }],
      },
      exitCode: 0,
    }),
    code: "report_invalid",
  },
  {
    label: "a report over the size limit",
    behaviour: {
      kind: "prints",
      stdout: `${JSON.stringify(passingReport)}${" ".repeat(maxReportBytes)}`,
      exitCode: 0,
    },
    code: "report_too_large",
  },
  {
    label: "exit 0 with ok: false",
    behaviour: printing({
      report: { ...passingReport, ok: false },
      exitCode: 0,
    }),
    code: "report_contradictory",
  },
  {
    label: "exit 0 and ok: true with a failed check",
    behaviour: printing({
      report: { ...reportFailing({ ids: [guardProfileCheck] }), ok: true },
      exitCode: 0,
    }),
    code: "report_contradictory",
    failedChecks: [guardProfileCheck],
  },
  {
    label: "a report without one of the checks",
    behaviour: printing({
      report: { ...passingReport, checks: passingReport.checks.slice(1) },
      exitCode: 0,
    }),
    code: "report_incomplete",
  },
];

/** What an agent is told of a failure only a person can clear. */
const needsUser = "A user must fix";
/** What an agent is told of a failure that may clear by itself. */
const triedAgain = "Guard runs the check again by itself";

/** What a denied agent is told: what happens next, and no host detail. */
function expectAgentReason({
  answer,
  failedChecks = [],
  next = needsUser,
}: {
  readonly answer: unknown;
  readonly failedChecks?: readonly string[];
  readonly next?: typeof needsUser | typeof triedAgain;
}) {
  expect(answer).toMatchObject({
    ok: true,
    result: { state: "decided", decision: "deny", message: anyString },
  });
  const text = JSON.stringify(answer);
  for (const each of [needsUser, triedAgain])
    expect(text.includes(each), each).toBe(each === next);
  for (const id of failedChecks) expect(text).toContain(id);
  expect(text).not.toContain("/private");
  expect(text).not.toContain("secret");
}

describe("a self-check that does not pass", () => {
  it.each(failureRows)(
    "refuses shell calls, and only those, after $label",
    async ({ behaviour, code, failedChecks }) => {
      const { target, adapter, sandbox } = await checkedDaemon({ behaviour });
      expect(sandbox).toEqual({ status: "failed", code });

      expectAgentReason({
        answer: await requestCall({
          adapter,
          callId: "c1",
          operation: askedShellCall,
        }),
        failedChecks,
      });
      expect(
        await requestCall({
          adapter,
          callId: "c2",
          operation: { kind: "path", context: "read", path: "/etc/hosts" },
        }),
      ).toMatchObject({ ok: true, result: { state: "pending" } });
      const records = sandboxCheckRecords(target);
      expect(records).toEqual([
        expect.objectContaining({
          kind: "sandbox.check_failed",
          code,
          failedChecks: failedChecks ?? [],
        }),
      ]);
      // The child's text is escaped where the audit keeps it.
      expect(JSON.stringify(records)).not.toContain("\u202e");
    },
  );

  it("fails when guard-exec cannot be started", async () => {
    const guardExecPath = path.join(import.meta.dirname, "no-such-guard-exec");
    const target = await startApprovingDaemon({ guardExecPath });
    const { adapter } = await registeredAdapter({ target });
    expectAgentReason({
      answer: await requestCall({
        adapter,
        callId: "c1",
        operation: shellCall,
      }),
      next: triedAgain,
    });
    expect(sandboxCheckRecords(target)).toEqual([
      expect.objectContaining({ code: "check_not_started", guardExecPath }),
    ]);
  });

  it("kills a check that times out, and the processes it started", async () => {
    const { guardExec, target } = await startWith({
      behaviour: { kind: "blocked" },
      limits: { sandboxCheckTimeoutMs: 1000 },
    });
    const { adapter } = await registeredAdapter({ target });
    expectAgentReason({
      answer: await requestCall({
        adapter,
        callId: "c1",
        operation: shellCall,
      }),
      next: triedAgain,
    });
    expect(sandboxCheckRecords(target)).toEqual([
      expect.objectContaining({ code: "check_timed_out" }),
    ]);
    const { runs, children } = guardExec.pids();
    expect([runs.length, children.length]).toEqual([1, 1]);
    for (const pid of [...runs, ...children]) await eventuallyGone({ pid });
  });

  it("opens Bash without an approver once a check that timed out passes", async () => {
    const { guardExec, target } = await startWith({
      behaviour: { kind: "blocked" },
      limits: { sandboxCheckTimeoutMs: 1000, sandboxRecheckIntervalMs: 500 },
    });
    const { adapter } = await registeredAdapter({ target });
    expect(
      await requestCall({ adapter, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true, result: denied });
    guardExec.become({ kind: "real" });

    await eventually({
      description: "a recorded pass",
      probe: () =>
        Promise.resolve(
          sandboxCheckRecords(target).find(
            ({ kind }) => kind === "sandbox.check_passed",
          ),
        ),
    });
    expect(
      await requestCall({ adapter, callId: "c2", operation: shellCall }),
    ).toMatchObject({ ok: true, result: { decision: "allow" } });
  });
});

describe("sandbox.check", () => {
  it("opens Bash once a failed check passes, and tells approvers", async () => {
    const { guardExec, target, adapter, approver } = await checkedDaemon({
      behaviour: failedCheck,
    });
    guardExec.become({ kind: "real" });

    expect(await checkAgain({ approver })).toMatchObject({
      ok: true,
      result: { sandbox: usable },
    });
    expect(await approver.nextFrame()).toEqual(
      sandboxChanged({ sandbox: usable }),
    );
    // The command that was denied without an ASK now gets one.
    expect(
      await requestCall({ adapter, callId: "c1", operation: askedShellCall }),
    ).toMatchObject({ ok: true, result: { state: "pending" } });
    expect(sandboxCheckRecords(target).map(({ kind }) => kind)).toEqual([
      "sandbox.check_failed",
      "sandbox.check_passed",
    ]);
  });

  it("keeps a begin refused by a failed check for when a later one passes", async () => {
    const { guardExec, target, adapter, approver } = await checkedDaemon({
      behaviour: { kind: "real" },
    });
    expect(
      await requestCall({ adapter, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true, result: { decision: "allow" } });
    guardExec.become(failedCheck);
    await checkAgain({ approver });

    const refused = await beginCall({
      adapter,
      callId: "c1",
      operation: shellCall,
    });
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "sandbox_unavailable" },
    });
    expect(JSON.stringify(refused)).toContain(guardProfileCheck);
    expect(
      auditRecords({ target }).filter(({ kind }) => kind === "call.begun"),
    ).toEqual([]);

    guardExec.become({ kind: "real" });
    await checkAgain({ approver });
    expect(
      await beginCall({ adapter, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true, result: { execTicket: anyString } });
  });

  it("refuses to begin a call whose ASK is approved after a later check failed", async () => {
    const { guardExec, target, adapter, approver } = await checkedDaemon({
      behaviour: { kind: "real" },
    });
    const asked = await requestCall({
      adapter,
      callId: "c1",
      operation: askedShellCall,
    });
    if (asked.type !== "response" || !asked.ok || !("askId" in asked.result))
      throw new Error(`Not an ASK: ${JSON.stringify(asked)}`);
    guardExec.become(failedCheck);
    await checkAgain({ approver });

    const decide = newRequest({ method: "ask.decide" });
    expect(
      await request({
        client: approver,
        role: "approver",
        message: {
          ...decide,
          params: {
            ...decide.params,
            askId: asked.result.askId,
            viewRevision: 0,
            choice: { kind: "allowOnce" },
          },
        },
      }),
    ).toMatchObject({ ok: true });
    expect(await adapter.nextFrame()).toMatchObject({
      event: "call.resolved",
      data: { callId: "c1", decision: "allow" },
    });
    expect(
      await beginCall({ adapter, callId: "c1", operation: askedShellCall }),
    ).toMatchObject({ ok: false, error: { code: "sandbox_unavailable" } });
    expect(
      auditRecords({ target }).filter(({ kind }) => kind === "call.begun"),
    ).toEqual([]);
  });

  it("leaves Bash as it was while it runs, joins a running check, and outlives its approver", async () => {
    const { guardExec, target, adapter, approver } = await checkedDaemon({
      behaviour: { kind: "real" },
    });
    guardExec.become({ kind: "blocked" });
    const again = () => newRequest({ method: "sandbox.check" });
    approver.send({ message: again() });
    approver.send({ message: again() });
    await eventually({
      description: "the second run",
      probe: () => Promise.resolve(guardExec.pids().runs[1]),
    });
    expect(
      await requestCall({ adapter, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true, result: { decision: "allow" } });
    expect(
      await beginCall({ adapter, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true });

    approver.destroy();
    guardExec.release();
    await eventuallyChecked({ stateRoot: target.stateRoot, count: 2 });
    expect(guardExec.pids().runs).toHaveLength(2);
  });

  it("denies at once, without waiting, while a failed check is run again", async () => {
    const { guardExec, adapter, approver } = await checkedDaemon({
      behaviour: failedCheck,
    });
    guardExec.become({ kind: "blocked" });
    approver.send({ message: newRequest({ method: "sandbox.check" }) });
    await eventually({
      description: "the second run",
      probe: () => Promise.resolve(guardExec.pids().runs[1]),
    });
    expectAgentReason({
      answer: await requestCall({
        adapter,
        callId: "c1",
        operation: shellCall,
      }),
    });
    guardExec.release();
    expect(await approver.nextResponse()).toMatchObject({
      ok: true,
      result: { sandbox: usable },
    });
  });

  it("is refused to an adapter", async () => {
    const { guardExec, adapter } = await checkedDaemon({
      behaviour: { kind: "real" },
    });
    adapter.send({ message: newRequest({ method: "sandbox.check" }) });
    expect(await adapter.nextResponse()).toMatchObject({
      type: "error",
      error: { code: "role_not_allowed" },
    });
    expect(guardExec.pids().runs).toHaveLength(1);
  });
});

describe("a pass that cannot be recorded", () => {
  // guard-exec's path makes the record longer than the smallest segment, so
  // the audit log refuses it for real.
  it("does not open Bash", async () => {
    const guardExec = installGuardExec({
      behaviour: { kind: "blocked" },
      within: 4,
    });
    const target = await startApprovingDaemon({
      guardExecPath: guardExec.guardExecPath,
      awaitSandboxCheck: false,
      limits: { auditSegmentBytes: minAuditSegmentBytes },
    });
    const { adapter } = await registeredAdapter({ target });
    const approver = await connect({ target, role: "approver" });
    await approverSnapshot({ approver });
    guardExec.release();
    expect(await approver.nextFrame()).toEqual(
      sandboxChanged({
        sandbox: { status: "failed", code: "result_unrecorded" },
      }),
    );
    expect(
      await requestCall({ adapter, callId: "c1", operation: shellCall }),
    ).toMatchObject({ ok: true, result: denied });
  });
});
