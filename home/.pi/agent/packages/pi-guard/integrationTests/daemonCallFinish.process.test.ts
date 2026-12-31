import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  denialStreamAttachedCode,
  denialStreamEndedCode,
} from "../daemon/denialStream";
import { profileNotAppliedExitCode } from "../daemon/finishCall";
import {
  denialReportLimit,
  guardLogTagPrefix,
  wholeLogTagPattern,
  type Operation,
} from "../modules/core.lib";
import { guardExecBinaryPath } from "../modules/nativeArtifacts";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { parseOrThrow } from "../modules/policyHelpers";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import { shellQuote } from "../modules/shell/parse";
import {
  parseMessage,
  protocolMethods,
  type MethodErrorCode,
  type RequestMessage,
  type SandboxDenials,
} from "../modules/protocol.lib";
import {
  auditRecords,
  callBegin,
  callFinish,
  callRequest,
  newRequest,
} from "./support/callMessages";
import { eventuallyGone, installGuardExec } from "./support/checkedGuardExec";
import { handshake, request, type DaemonClient } from "./support/daemonClient";
import {
  approverOn,
  connect,
  eventuallyChecked,
  importSource,
  registeredAdapter,
  sandboxCheckRecords,
  startApprovingDaemon,
  teamProfile,
  type DevDaemon,
} from "./support/devDaemon";
import { eventually } from "./support/eventually";
import { guardExecArguments } from "./support/guardExec";
import { startSessionProcessTree } from "./support/sessionProcess";

// `call.finish` and the daemon's denial stream (B6, D32) end to end: the real
// daemon process, a real session process whose child is the real guard-exec, a
// write the kernel refuses, and the system's real `log stream`. The one double
// is the guard-exec that holds a re-check open, which the real one cannot do.
// Run outside any other Seatbelt sandbox: guard-exec's does not nest.

const none = { status: "none" } as const satisfies SandboxDenials;
const unavailable = {
  status: "unavailable",
} as const satisfies SandboxDenials;
const shellCall = { kind: "shell", command: "ls -la" } as const;
const slowTestTimeoutMs = 60_000;

/** Wait until the daemon has logged `count` events with this code. */
const eventuallyLogged = ({
  target,
  code,
  count = 1,
}: {
  readonly target: DevDaemon;
  readonly code: string;
  readonly count?: number;
}) =>
  eventually({
    description: `${count} ${code} events`,
    probe: () =>
      Promise.resolve(
        target.lifecycleEvents().filter((event) => event.code === code)
          .length >= count || undefined,
      ),
  });

/** An approving daemon whose denial stream has attached. */
async function attachedDaemon(
  options: Parameters<typeof startApprovingDaemon>[0] = {},
): Promise<DevDaemon> {
  const target = await startApprovingDaemon(options);
  await eventuallyLogged({ target, code: denialStreamAttachedCode });
  return target;
}

/** Sends one adapter request and resolves with its unparsed response. */
type Send = (options: { readonly message: RequestMessage }) => Promise<unknown>;

type SessionRequest =
  | RequestMessage<"call.request">
  | RequestMessage<"call.begin">
  | RequestMessage<"call.finish">;

/** The successful result of `message`, sent by `send`. */
async function resultOf({
  send,
  message,
}: {
  readonly send: Send;
  readonly message: SessionRequest;
}): Promise<unknown> {
  const response = parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await send({ message }),
    outstandingRequests: new Map([[message.requestId, message.method]]),
  });
  if (response.type !== "response" || !response.ok)
    throw new Error(`${message.method} failed: ${JSON.stringify(response)}`);
  return response.result;
}

/** Request and begin an allowed call; its exec ticket, if it got one. */
async function begin({
  send,
  callId,
  operation,
}: {
  readonly send: Send;
  readonly callId: string;
  readonly operation: Operation;
}): Promise<string | undefined> {
  expect(
    await resultOf({ send, message: callRequest({ callId, operation }) }),
  ).toMatchObject({ state: "decided", decision: "allow" });
  return parseOrThrow({
    unverifiedData: await resultOf({
      send,
      message: callBegin({ callId, operation }),
    }),
    schema: protocolMethods["call.begin"].result,
    message: "a call.begin result",
  }).execTicket;
}

/** The denials `call.finish` answers with. */
async function finish({
  send,
  callId,
  exitCode,
}: {
  readonly send: Send;
  readonly callId: string;
  readonly exitCode: number | null;
}): Promise<SandboxDenials> {
  return parseOrThrow({
    unverifiedData: await resultOf({
      send,
      message: callFinish({ callId, exitCode }),
    }),
    schema: protocolMethods["call.finish"].result,
    message: "a call.finish result",
  }).sandboxDenials;
}

/** `Send` over a connection of this process. */
const sendOn =
  ({ adapter }: { readonly adapter: DaemonClient }): Send =>
  ({ message }) => {
    adapter.send({ message });
    return adapter.nextResponse();
  };

/**
 * A real session process in a project whose profile allows `sh` scripts, and
 * a directory no policy lets a session write: it is in the daemon's own state
 * root.
 */
async function scriptSession({ target }: { readonly target: DevDaemon }) {
  const project = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  onTestFinished(() => fs.rmSync(project, { recursive: true, force: true }));
  const refused = path.join(target.stateRoot, "refused");
  fs.mkdirSync(refused, { recursive: true });
  const { defaultProfile } = builtinPolicyConfig({
    runtime: piRuntimeInputs({}),
  });
  importSource({
    stateRoot: target.stateRoot,
    source: JSON.stringify({
      defaultProfile,
      profiles: {
        [teamProfile]: {
          description: "Runs the project's scripts",
          extends: [defaultProfile],
          directoryGlobs: [project],
          tools: { bash: [{ pattern: "sh *", decision: "allow" }] },
        },
      },
    }),
  });
  const tree = startSessionProcessTree({ socketPath: target.requestSocket });
  onTestFinished(() => tree.dispose());
  expect(await tree.register({ path: [], startupCwd: project })).toMatchObject({
    ok: true,
  });
  const send: Send = ({ message }) => tree.request({ path: [], message });

  /** Begin a call that runs `script`; `run` runs it with the real guard-exec. */
  const beginScript = async ({
    callId,
    script,
  }: {
    readonly callId: string;
    readonly script: string;
  }) => {
    fs.writeFileSync(path.join(project, `${callId}.sh`), script);
    const ticket = await begin({
      send,
      callId,
      operation: { kind: "shell", command: `sh ./${callId}.sh` },
    });
    if (ticket === undefined) throw new Error(`Call ${callId} has no ticket`);
    return () =>
      tree.run({
        path: [],
        // zsh reads the project's startup file, which there is none of, and
        // not this user's, whose commands could be denied things too.
        argv: [
          "/usr/bin/env",
          `ZDOTDIR=${project}`,
          guardExecBinaryPath,
          ...guardExecArguments({ socketPath: target.requestSocket, ticket }),
        ],
      });
  };
  /** Begin, run and finish a script; its exit status and its denials. */
  const runScript = async (options: Parameters<typeof beginScript>[0]) => {
    const run = await beginScript(options);
    const { status } = await run();
    const denials = await finish({
      send,
      callId: options.callId,
      exitCode: status,
    });
    return { status, denials };
  };
  return { send, refused, beginScript, runScript };
}

/**
 * Watch the system log as any process of this user can, and resolve with the
 * tag of the run whose denial names `marker`, once `provoke` caused it.
 */
async function observedLogTag({
  marker,
  provoke,
}: {
  readonly marker: string;
  readonly provoke: () => Promise<unknown>;
}): Promise<string> {
  const stream = spawn(
    "/usr/bin/log",
    [
      "stream",
      "--style",
      "ndjson",
      "--predicate",
      `eventMessage CONTAINS "${guardLogTagPrefix}"`,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  onTestFinished(() => {
    stream.kill();
  });
  let text = "";
  stream.stdout.setEncoding("utf8").on("data", (data: string) => {
    text += data;
  });
  await once(stream.stdout, "data");
  await provoke();
  return eventually({
    description: `the denial of ${marker}`,
    probe: () => {
      // The last piece is a line that has not fully arrived.
      const lines = text.split("\n").slice(0, -1);
      const line = lines.find((each) => each.includes(marker));
      if (line === undefined) return Promise.resolve(undefined);
      const { eventMessage } = parseOrThrow({
        unverifiedData: JSON.parse(line),
        schema: Type.Object({ eventMessage: Type.String() }),
        message: "a log entry",
      });
      const tag = eventMessage.split("\n").at(-1);
      return Promise.resolve(
        tag !== undefined && wholeLogTagPattern.test(tag) ? tag : undefined,
      );
    },
  });
}

const finishedRecords = ({ target }: { readonly target: DevDaemon }) =>
  auditRecords({ target }).filter(({ kind }) => kind === "call.finished");

/** The pids of the processes whose parent is `pid`. */
const childrenOf = ({ pid }: { readonly pid: number }): number[] =>
  spawnSync("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((line) => line !== "")
    .map(Number);

/** The daemon's stream: its shell, and the `log` process under it. */
async function streamProcesses({ target }: { readonly target: DevDaemon }) {
  return eventually({
    description: "the daemon's log stream",
    probe: () => {
      for (const shell of childrenOf({ pid: target.pid() }))
        for (const log of childrenOf({ pid: shell }))
          return Promise.resolve({ shell, log });
      return Promise.resolve(undefined);
    },
  });
}

/**
 * A path under `within` of exactly `length` bytes. A denial's message is cut
 * at 1013 bytes, about 120 of which are its own words and its tag, so the
 * length decides where the cut falls.
 */
function directoryOfLength({
  within,
  length,
}: {
  readonly within: string;
  readonly length: number;
}): string {
  const left = length - Buffer.byteLength(within) - 1;
  if (left < 1) throw new Error(`${within} is already ${length} bytes long`);
  return left <= 200
    ? path.join(within, "d".repeat(left))
    : directoryOfLength({
        within: path.join(within, "d".repeat(100)),
        length,
      });
}

describe("call.finish after a real run", () => {
  it("reports the write the kernel refused, once, and records the count only", async () => {
    const target = await attachedDaemon();
    const { send, refused, runScript } = await scriptSession({ target });
    const file = path.join(refused, "secret-name");

    const { status, denials } = await runScript({
      callId: "c1",
      script: `/usr/bin/touch ${shellQuote({ value: file })}`,
    });

    expect(status).not.toBe(0);
    expect(denials).toEqual({
      status: "reported",
      denials: [`file-write-create ${file} (touch)`],
      more: 0,
    });
    const records = finishedRecords({ target });
    expect(records).toEqual([
      expect.objectContaining({ callId: "c1", exitCode: status, denials: 1 }),
    ]);
    expect(JSON.stringify(records)).not.toContain("secret-name");
    // Finish is single-use.
    expect(
      await send({ message: callFinish({ callId: "c1", exitCode: 1 }) }),
    ).toMatchObject({ ok: false, error: { code: "call_already_finished" } });
    expect(finishedRecords({ target })).toHaveLength(1);
  });

  it("answers none for a success, though the kernel refused it something, and for a failure with no denial", async () => {
    const target = await attachedDaemon();
    const { refused, runScript } = await scriptSession({ target });

    expect(
      await runScript({
        callId: "succeeds",
        script: `/usr/bin/touch ${shellQuote({ value: path.join(refused, "a") })} || exit 0`,
      }),
    ).toEqual({ status: 0, denials: none });
    expect(await runScript({ callId: "fails", script: "exit 3" })).toEqual({
      status: 3,
      denials: none,
    });
  });

  it("names a repeated denial once, and counts those past the limit", async () => {
    const target = await attachedDaemon();
    const { refused, runScript } = await scriptSession({ target });
    const extra = 3;
    const names = Array.from(
      { length: denialReportLimit + extra },
      (_, index) => path.join(refused, `f${index}`),
    );
    const touches = names.map(
      (name) => `/usr/bin/touch ${shellQuote({ value: name })}`,
    );

    const { denials } = await runScript({
      callId: "c1",
      script: [...touches, ...touches, "exit 1"].join("\n"),
    });

    expect(denials).toEqual({
      status: "reported",
      denials: names
        .slice(0, denialReportLimit)
        .map((name) => `file-write-create ${name} (touch)`),
      more: extra,
    });
  });
});

describe("whose denial it is", () => {
  it("keeps a run's denials from another whose tag its file name or a log line forges", async () => {
    const target = await attachedDaemon();
    const { send, refused, beginScript, runScript } = await scriptSession({
      target,
    });
    const own = path.join(refused, "victims-own");
    const runVictim = await beginScript({
      callId: "victim",
      script: `/usr/bin/touch ${shellQuote({ value: own })}`,
    });
    const logTag = await observedLogTag({
      // Not the path: `log` escapes a slash in its JSON.
      marker: path.basename(own),
      provoke: runVictim,
    });
    // A same-user process that writes a denial's text to the system log.
    execFileSync("/usr/bin/logger", [
      `Sandbox: touch(1) deny(1) file-write-create /forged\n${logTag}`,
    ]);

    // Denied after the forged line was logged, so the stream is past it.
    const { denials } = await runScript({
      callId: "c1",
      script: `/usr/bin/touch ${shellQuote({ value: path.join(refused, `x\n${logTag}`) })}`,
    });

    expect(denials).toEqual({
      status: "reported",
      denials: [
        `file-write-create ${path.join(refused, "x")}\\u000a${logTag} (touch)`,
      ],
      more: 0,
    });
    expect(await finish({ send, callId: "victim", exitCode: 1 })).toEqual({
      status: "reported",
      denials: [`file-write-create ${own} (touch)`],
      more: 0,
    });
  });

  it.each([
    { label: "part of", nameLength: 100 },
    { label: "all of", nameLength: 190 },
  ])(
    "answers unavailable to every run recording when a long path cuts $label the tag, and none to a later one",
    async ({ nameLength }) => {
      const target = await attachedDaemon();
      const { refused, runScript } = await scriptSession({ target });
      const bystander = sendOn(await registeredAdapter({ target }));
      await begin({ send: bystander, callId: "other", operation: shellCall });
      const deep = directoryOfLength({ within: refused, length: 829 });
      fs.mkdirSync(deep, { recursive: true });

      expect(
        await runScript({
          callId: "long",
          script: `cd ${shellQuote({ value: deep })} && /usr/bin/touch ${"n".repeat(nameLength)}`,
        }),
      ).toEqual({ status: 1, denials: unavailable });
      expect(
        await finish({ send: bystander, callId: "other", exitCode: 1 }),
      ).toEqual(unavailable);
      expect(await runScript({ callId: "later", script: "exit 1" })).toEqual({
        status: 1,
        denials: none,
      });
      expect(
        finishedRecords({ target }).map((record) =>
          "denials" in record ? record.denials : undefined,
        ),
      ).toEqual([null, null, 0]);
    },
  );
});

describe("which calls can finish", () => {
  it("refuses, with its own code, a call that has no run to finish", async () => {
    const target = await attachedDaemon();
    const { send: other } = await scriptSession({ target });
    const send = sendOn(await registeredAdapter({ target }));
    const unregistered = sendOn({
      adapter: await connect({ target, role: "adapter" }),
    });
    await begin({ send, callId: "shell", operation: shellCall });
    const read = {
      kind: "path",
      context: "read",
      path: path.join(target.stateRoot, "notes"),
    } as const;
    for (const [callId, operation] of [
      ["read", read],
      ["decided", shellCall],
    ] as const)
      await send({ message: callRequest({ callId, operation }) });

    const rows: readonly {
      readonly from: Send;
      readonly callId: string;
      readonly code: MethodErrorCode<"call.finish">;
    }[] = [
      { from: unregistered, callId: "shell", code: "unknown_session" },
      { from: other, callId: "shell", code: "unknown_call" },
      { from: send, callId: "no-such-call", code: "unknown_call" },
      { from: send, callId: "decided", code: "call_not_begun" },
      { from: send, callId: "read", code: "call_not_shell" },
    ];
    for (const { from, callId, code } of rows)
      expect(
        await from({ message: callFinish({ callId, exitCode: 0 }) }),
        callId,
      ).toMatchObject({ ok: false, error: { code } });
    expect(finishedRecords({ target })).toEqual([]);
    // A signal ended it.
    expect(await finish({ send, callId: "shell", exitCode: null })).toEqual(
      none,
    );
  });

  it("retires a ticket the call never redeemed", async () => {
    const target = await attachedDaemon();
    const { send, beginScript } = await scriptSession({ target });
    const run = await beginScript({ callId: "c1", script: "exit 0" });
    await finish({ send, callId: "c1", exitCode: null });

    const late = await run();
    expect(late.status).not.toBe(0);
    expect(late.stderr).toContain("call_cancelled");
  });
});

describe("the daemon's log stream", () => {
  it(
    "answers unavailable for a run over a gap, runs Bash through it, and attaches again",
    async () => {
      const target = await attachedDaemon();
      const { send, refused, beginScript, runScript } = await scriptSession({
        target,
      });
      const over = await beginScript({ callId: "over", script: "exit 1" });
      const { shell, log } = await streamProcesses({ target });

      process.kill(log, "SIGKILL");
      await eventuallyLogged({ target, code: denialStreamEndedCode });
      await eventuallyGone({ pid: shell });
      const during = await runScript({ callId: "during", script: "exit 1" });
      expect(during).toEqual({ status: 1, denials: unavailable });

      await eventuallyLogged({
        target,
        code: denialStreamAttachedCode,
        count: 2,
      });
      expect((await over()).status).toBe(1);
      expect(await finish({ send, callId: "over", exitCode: 1 })).toEqual(
        unavailable,
      );
      const file = path.join(refused, "after");
      expect(
        (
          await runScript({
            callId: "after",
            script: `/usr/bin/touch ${shellQuote({ value: file })}`,
          })
        ).denials,
      ).toEqual({
        status: "reported",
        denials: [`file-write-create ${file} (touch)`],
        more: 0,
      });
    },
    slowTestTimeoutMs,
  );

  it.each([
    { label: "stops", end: (target: DevDaemon) => target.stop() },
    { label: "is killed", end: (target: DevDaemon) => target.kill() },
  ])("ends when the daemon $label", async ({ end }) => {
    const target = await attachedDaemon();
    const { shell, log } = await streamProcesses({ target });
    await end(target);
    await eventuallyGone({ pid: shell });
    await eventuallyGone({ pid: log });
  });
});

describe("a daemon with no descriptors left", () => {
  /** Enough for the daemon to start, and under its connection limit. */
  const maxOpenFiles = 96;
  const namesTheLimit: unknown = expect.stringContaining("EMFILE");

  /** A daemon under that limit, and one call of a session that has begun. */
  async function limitedDaemon() {
    const target = await attachedDaemon({ maxOpenFiles });
    const send = sendOn(await registeredAdapter({ target }));
    await begin({ send, callId: "begun", operation: shellCall });
    return { target, send };
  }

  /**
   * Hold connections until the daemon can accept no other: it closes one it
   * has no descriptor for. The result lets them all go.
   */
  async function useUpDescriptors({ target }: { readonly target: DevDaemon }) {
    const held: DaemonClient[] = [];
    const release = () => {
      for (const client of held.splice(0)) client.destroy();
    };
    onTestFinished(release);
    while (held.length < maxOpenFiles) {
      const welcomed = await handshake({
        socketPath: target.requestSocket,
        role: "adapter",
      }).catch(() => undefined);
      if (welcomed === undefined) return { release };
      expect(welcomed.reply.type).toBe("welcome");
      held.push(welcomed.client);
    }
    throw new Error("The daemon still accepts connections");
  }

  it("fails a self-check it cannot start, and stays up", async () => {
    const { target, send } = await limitedDaemon();
    const { release } = await useUpDescriptors({ target });

    await finish({
      send,
      callId: "begun",
      exitCode: profileNotAppliedExitCode,
    });
    await eventuallyChecked({ stateRoot: target.stateRoot, count: 2 });
    release();
    // Tried again while the daemon notices that the connections are gone.
    const approver = await target.whileUp({
      work: eventually({
        description: "an approver's connection",
        probe: () => approverOn({ target }).catch(() => undefined),
      }),
    });
    expect(sandboxCheckRecords(target)[1]).toMatchObject({
      code: "check_not_started",
      detail: namesTheLimit,
    });
    expect(
      await request({
        client: approver,
        role: "approver",
        message: newRequest({ method: "sandbox.check" }),
      }),
    ).toMatchObject({ ok: true, result: { sandbox: { status: "usable" } } });
  });

  it(
    "answers unavailable while it cannot start its log stream, and attaches once it can",
    async () => {
      const { target, send } = await limitedDaemon();
      const { shell, log } = await streamProcesses({ target });
      process.kill(log, "SIGKILL");
      await eventuallyGone({ pid: shell });
      const { release } = await useUpDescriptors({ target });

      await target.whileUp({
        work: eventuallyLogged({
          target,
          code: denialStreamEndedCode,
          count: 2,
        }),
      });
      expect(
        target
          .lifecycleEvents()
          .filter(({ code }) => code === denialStreamEndedCode)[1],
      ).toMatchObject({ detail: namesTheLimit });
      expect(await finish({ send, callId: "begun", exitCode: 1 })).toEqual(
        unavailable,
      );

      release();
      await eventuallyLogged({
        target,
        code: denialStreamAttachedCode,
        count: 2,
      });
      await begin({ send, callId: "later", operation: shellCall });
      expect(await finish({ send, callId: "later", exitCode: 1 })).toEqual(
        none,
      );
    },
    slowTestTimeoutMs,
  );
});

describe("a run that ends as sandbox-exec does when it cannot apply a profile", () => {
  /** Begin and finish `count` calls with that exit code. */
  async function finishNotApplied({
    send,
    callIds,
  }: {
    readonly send: Send;
    readonly callIds: readonly string[];
  }) {
    for (const callId of callIds) {
      await begin({ send, callId, operation: shellCall });
      await finish({ send, callId, exitCode: profileNotAppliedExitCode });
    }
  }

  it("runs the self-check again, once in the interval, with Bash open until it fails", async () => {
    const guardExec = installGuardExec({ behaviour: { kind: "real" } });
    const target = await attachedDaemon({
      guardExecPath: guardExec.guardExecPath,
    });
    const send = sendOn(await registeredAdapter({ target }));
    guardExec.become({ kind: "blocked" });

    await finishNotApplied({ send, callIds: ["c1"] });
    await eventually({
      description: "the second check",
      probe: () => Promise.resolve(guardExec.pids().runs[1]),
    });
    // Still open: this call begins and finishes.
    await finishNotApplied({ send, callIds: ["c2"] });
    guardExec.release();
    await eventuallyChecked({ stateRoot: target.stateRoot, count: 2 });

    await finishNotApplied({ send, callIds: ["c3", "c4"] });
    expect(guardExec.pids().runs).toHaveLength(2);
  });

  it("asks again once the interval has passed", async () => {
    const target = await attachedDaemon({
      limits: { sandboxRecheckIntervalMs: 1 },
    });
    const send = sendOn(await registeredAdapter({ target }));
    await finishNotApplied({ send, callIds: ["c1"] });
    await eventuallyChecked({ stateRoot: target.stateRoot, count: 2 });
    await finishNotApplied({ send, callIds: ["c2"] });
    await eventuallyChecked({ stateRoot: target.stateRoot, count: 3 });
    expect(sandboxCheckRecords(target).map(({ kind }) => kind)).toEqual(
      Array.from({ length: 3 }, () => "sandbox.check_passed"),
    );
  });
});
