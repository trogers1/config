import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog } from "../daemon/auditLog";
import { maxCallRecords } from "../daemon/callTable";
import { loadDaemonConfig } from "../daemon/config";
import { startDaemon, type RunningDaemon } from "../daemon/server";
import { guardLayoutFor } from "../modules/guardLayout";
import { guardExecBinaryPath } from "../modules/nativeArtifacts";
import { parseOrThrow } from "../modules/policyHelpers";
import {
  parseMessage,
  protocolMethods,
  type MethodResult,
  type ProtocolErrorCode,
  type RequestMessage,
} from "../modules/protocol.lib";
import {
  importTeamPolicy,
  makeStateRoot,
  writeDaemonConfig,
} from "./support/devDaemon";
import { eventually } from "./support/eventually";
import {
  failureCode,
  guardExecArguments,
  runGuardExec,
} from "./support/guardExec";
import { requestMessage } from "./support/protocolSamples";
import {
  startSessionProcessTree,
  type ProcessPath,
  type SessionProcessTree,
} from "./support/sessionProcess";

// `exec.redeem` (D32) end to end: the daemon runs in this process
// (`startDaemon`) on real sockets, a real session process registers over
// them, and the installed guard-exec binary redeems as that process's child
// and runs the spec it is given. Who may redeem is the kernel's process
// ancestry (Q-3), read for real.
//
// Tickets come over the wire: the session process sends `call.request` and
// `call.begin` on the connection it registered on, and the daemon builds the
// spec from the engine's decision, and `posture.set` changes the session's
// revisions under a ticket already issued. Test doubles: none. Run outside
// any other Seatbelt sandbox: guard-exec's sandbox does not nest.

const registerMethod = "session.register";
const root: ProcessPath = [];
const callId = "call-1";
/** The one file in a session's project. */
const listedFile = "listed-by-the-call";
/** An allowed shell call whose output shows where it ran: the project. */
const listingCall = { kind: "shell", command: "ls" } as const;

const stateRoots: string[] = [];
const projects: string[] = [];
const daemons: RunningDaemon[] = [];
const trees: SessionProcessTree[] = [];

afterEach(async () => {
  for (const tree of trees.splice(0)) tree.dispose();
  for (const daemon of daemons.splice(0)) await daemon.close();
  for (const directory of [...stateRoots.splice(0), ...projects.splice(0)])
    fs.rmSync(directory, { recursive: true, force: true });
});

/** For the one test that fills a session's call table. */
const slowTestTimeoutMs = 180_000;

type Started = {
  readonly daemon: RunningDaemon;
  readonly stateRoot: string;
};

/** A daemon in this process, with `execTicketTtlMs` if the test needs its own. */
async function started({
  execTicketTtlMs,
}: { readonly execTicketTtlMs?: number } = {}): Promise<Started> {
  const stateRoot = makeStateRoot();
  stateRoots.push(stateRoot);
  const config = loadDaemonConfig({
    configPath: writeDaemonConfig({
      stateRoot,
      overrides:
        execTicketTtlMs === undefined ? {} : { limits: { execTicketTtlMs } },
    }),
  });
  const daemon = await startDaemon({ config });
  daemons.push(daemon);
  return { daemon, stateRoot };
}

type Registered = MethodResult<typeof registerMethod>;

/**
 * A real session process registered with `daemon`, and its session. Its
 * root is a project outside the daemon's own state, holding one file.
 */
async function sessionProcess({
  daemon,
}: {
  readonly daemon: RunningDaemon;
}): Promise<{
  readonly tree: SessionProcessTree;
  readonly session: Registered;
}> {
  const tree = startSessionProcessTree({ socketPath: daemon.requestSocket });
  trees.push(tree);
  const project = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  projects.push(project);
  fs.writeFileSync(path.join(project, listedFile), "");
  const response = parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await tree.register({
      path: root,
      startupCwd: project,
    }),
    outstandingRequests: new Map<number, typeof registerMethod>([
      [0, registerMethod],
    ]),
  });
  if (response.type !== "response" || !response.ok)
    throw new Error(`Registration failed: ${JSON.stringify(response)}`);
  const session = parseOrThrow({
    unverifiedData: response.result,
    schema: protocolMethods[registerMethod].result,
    message: "a session.register result",
  });
  return { tree, session };
}

type SessionRequest =
  | RequestMessage<"call.request">
  | RequestMessage<"call.begin">
  | RequestMessage<"call.cancel">
  | RequestMessage<"posture.set">;

/** Send `message` on the session's own connection; its successful result. */
async function sessionRequest({
  tree,
  message,
}: {
  readonly tree: SessionProcessTree;
  readonly message: SessionRequest;
}) {
  const response = parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await tree.request({ path: root, message }),
    outstandingRequests: new Map([[message.requestId, message.method]]),
  });
  if (response.type !== "response" || !response.ok)
    throw new Error(`${message.method} failed: ${JSON.stringify(response)}`);
  return response.result;
}

/** Request the printing call, which the daemon allows, and begin it. */
async function begunTicket({
  tree,
}: {
  readonly tree: SessionProcessTree;
}): Promise<string> {
  const asked = requestMessage({ method: "call.request", requestId: 1 });
  expect(
    await sessionRequest({
      tree,
      message: {
        ...asked,
        params: { callId, operation: listingCall, owner: "guard" },
      },
    }),
  ).toMatchObject({ state: "decided", decision: "allow" });
  const begin = requestMessage({ method: "call.begin", requestId: 2 });
  const begun = parseOrThrow({
    unverifiedData: await sessionRequest({
      tree,
      message: { ...begin, params: { callId, operation: listingCall } },
    }),
    schema: protocolMethods["call.begin"].result,
    message: "a call.begin result",
  });
  if (begun.execTicket === undefined)
    throw new Error("The daemon issued the shell call no ticket");
  return begun.execTicket;
}

/** Run guard-exec with `ticket` as a child of the session process. */
function redeemAsChild({
  tree,
  daemon,
  ticket,
}: {
  readonly tree: SessionProcessTree;
  readonly daemon: RunningDaemon;
  readonly ticket: string;
}) {
  return tree.run({
    path: root,
    argv: [
      guardExecBinaryPath,
      ...guardExecArguments({ socketPath: daemon.requestSocket, ticket }),
    ],
  });
}

/** The `exec.*` audit records so far. */
function execRecords({ stateRoot }: { readonly stateRoot: string }) {
  const { auditDirectory } = guardLayoutFor({ stateRoot });
  return readAuditLog({ directory: auditDirectory }).records.filter(
    ({ kind }) => kind.startsWith("exec."),
  );
}

/** A process identity, whichever process the kernel reported. */
const anyNumber: unknown = expect.any(Number);
const anything: unknown = expect.anything();
const anyPeer: unknown = expect.objectContaining({
  pid: anyNumber,
  startTime: anything,
});

describe("exec.redeem from real peers", () => {
  it("gives the session's child the spec once, which it runs, and records it", async () => {
    const { daemon, stateRoot } = await started();
    const { tree, session } = await sessionProcess({ daemon });
    const { sessionId } = session;
    const ticket = await begunTicket({ tree });

    const first = await redeemAsChild({ tree, daemon, ticket });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toBe(`${listedFile}\n`);

    const second = await redeemAsChild({ tree, daemon, ticket });
    expect(failureCode({ result: second })).toBe(
      "ticket_used" satisfies ProtocolErrorCode,
    );
    expect(execRecords({ stateRoot })).toMatchObject([
      { kind: "exec.redeemed", sessionId, callId, peer: anyPeer },
      {
        kind: "exec.refused",
        code: "ticket_used",
        sessionId,
        callId,
        peer: anyPeer,
      },
    ]);
  });

  it("refuses a process outside the session, and leaves the ticket for the session's child", async () => {
    const { daemon, stateRoot } = await started();
    const { tree, session } = await sessionProcess({ daemon });
    const { sessionId } = session;
    const ticket = await begunTicket({ tree });

    // guard-exec as a child of this test process, which runs the daemon but
    // registered no session.
    const outsider = await runGuardExec({
      socketPath: daemon.requestSocket,
      ticket,
    });
    expect(failureCode({ result: outsider })).toBe(
      "peer_not_authorized" satisfies ProtocolErrorCode,
    );
    const child = await redeemAsChild({ tree, daemon, ticket });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe(`${listedFile}\n`);
    expect(execRecords({ stateRoot })).toMatchObject([
      {
        kind: "exec.refused",
        code: "peer_not_authorized",
        sessionId,
        callId,
        peer: anyPeer,
      },
      { kind: "exec.redeemed", sessionId, callId, peer: anyPeer },
    ]);
  });

  it("refuses another session's child", async () => {
    const { daemon } = await started();
    const { tree } = await sessionProcess({ daemon });
    const other = await sessionProcess({ daemon });
    const ticket = await begunTicket({ tree });

    const result = await redeemAsChild({ tree: other.tree, daemon, ticket });
    expect(failureCode({ result })).toBe(
      "peer_not_authorized" satisfies ProtocolErrorCode,
    );
  });

  it("answers stale_revision to a ticket whose session changed posture after the call began", async () => {
    const { daemon, stateRoot } = await started();
    const { tree, session } = await sessionProcess({ daemon });
    const { sessionId } = session;
    const ticket = await begunTicket({ tree });
    // From the registered default, `deny` applies at once.
    const posture = requestMessage({ method: "posture.set", requestId: 3 });
    expect(
      await sessionRequest({
        tree,
        message: { ...posture, params: { posture: "deny" } },
      }),
    ).toMatchObject({ state: "applied" });

    const result = await redeemAsChild({ tree, daemon, ticket });
    expect(failureCode({ result })).toBe(
      "stale_revision" satisfies ProtocolErrorCode,
    );
    expect(execRecords({ stateRoot })).toMatchObject([
      { kind: "exec.refused", code: "stale_revision", sessionId, callId },
    ]);
  });

  it("answers stale_revision to a ticket whose session adopted a new policy after the call began", async () => {
    const { daemon, stateRoot } = await started();
    const { tree, session } = await sessionProcess({ daemon });
    const { sessionId } = session;
    const ticket = await begunTicket({ tree });
    // A new policy, then a call the engine decides under it.
    importTeamPolicy({ stateRoot });
    const asked = requestMessage({ method: "call.request", requestId: 3 });
    expect(
      await sessionRequest({
        tree,
        message: {
          ...asked,
          params: { callId: "call-2", operation: listingCall, owner: "guard" },
        },
      }),
    ).toMatchObject({ state: "decided", decision: "allow" });

    const result = await redeemAsChild({ tree, daemon, ticket });
    expect(failureCode({ result })).toBe(
      "stale_revision" satisfies ProtocolErrorCode,
    );
    expect(execRecords({ stateRoot })).toMatchObject([
      { kind: "exec.refused", code: "stale_revision", sessionId, callId },
    ]);
  });

  it("answers stale_revision to a ticket issued before the store changed, with no call since", async () => {
    const { daemon, stateRoot } = await started();
    const { tree, session } = await sessionProcess({ daemon });
    const { sessionId } = session;
    const ticket = await begunTicket({ tree });
    // No call.request follows, so the session's engine has not refreshed.
    importTeamPolicy({ stateRoot });

    const result = await redeemAsChild({ tree, daemon, ticket });
    expect(failureCode({ result })).toBe(
      "stale_revision" satisfies ProtocolErrorCode,
    );
    expect(execRecords({ stateRoot })).toMatchObject([
      { kind: "exec.refused", code: "stale_revision", sessionId, callId },
    ]);
  });

  it("answers unknown_session once the session has ended", async () => {
    const { daemon, stateRoot } = await started();
    const { tree, session } = await sessionProcess({ daemon });
    const { sessionId } = session;
    const ticket = await begunTicket({ tree });

    // The process lives on; its connection, and so its session, ends.
    tree.disconnect({ path: root });
    const { auditDirectory } = guardLayoutFor({ stateRoot });
    await eventually({
      description: "the daemon to record the session's end",
      probe: () =>
        Promise.resolve(
          readAuditLog({ directory: auditDirectory }).records.find(
            (record) =>
              record.kind === "session.ended" && record.sessionId === sessionId,
          ),
        ),
    });
    const result = await redeemAsChild({ tree, daemon, ticket });
    expect(failureCode({ result })).toBe(
      "unknown_session" satisfies ProtocolErrorCode,
    );
    expect(execRecords({ stateRoot })).toMatchObject([
      { kind: "exec.refused", code: "unknown_session", sessionId, callId },
    ]);
  });

  it("answers call_cancelled to a ticket whose call was cancelled after it began", async () => {
    const { daemon, stateRoot } = await started();
    const { tree, session } = await sessionProcess({ daemon });
    const { sessionId } = session;
    const ticket = await begunTicket({ tree });
    const cancel = requestMessage({ method: "call.cancel", requestId: 3 });

    // The call already has its outcome, so the cancel changes no decision.
    expect(
      await sessionRequest({
        tree,
        message: { ...cancel, params: { callId } },
      }),
    ).toStrictEqual({ outcome: "alreadyResolved" });

    const result = await redeemAsChild({ tree, daemon, ticket });
    expect(failureCode({ result })).toBe(
      "call_cancelled" satisfies ProtocolErrorCode,
    );
    expect(execRecords({ stateRoot })).toMatchObject([
      { kind: "exec.refused", code: "call_cancelled", sessionId, callId },
    ]);
  });

  it(
    "answers call_cancelled to a ticket whose begun call the session no longer holds, once cancelled",
    async () => {
      // Filling the table takes over ten seconds, and several times that when
      // the machine is busy: the ticket must outlive it, and so must the test.
      const { daemon, stateRoot } = await started({
        execTicketTtlMs: slowTestTimeoutMs,
      });
      const { tree, session } = await sessionProcess({ daemon });
      const { sessionId } = session;
      const ticket = await begunTicket({ tree });
      // Enough later calls that the session's table drops the begun one.
      for (let index = 0; index < maxCallRecords; index += 1) {
        const later = requestMessage({ method: "call.request", requestId: 3 });
        await sessionRequest({
          tree,
          message: {
            ...later,
            params: {
              callId: `later-${index}`,
              operation: listingCall,
              owner: "guard",
            },
          },
        });
      }
      const cancel = {
        ...requestMessage({ method: "call.cancel", requestId: 4 }),
        params: { callId },
      };

      expect(await tree.request({ path: root, message: cancel })).toMatchObject(
        {
          ok: false,
          error: { code: "unknown_call" },
        },
      );

      const result = await redeemAsChild({ tree, daemon, ticket });
      expect(failureCode({ result })).toBe(
        "call_cancelled" satisfies ProtocolErrorCode,
      );
      expect(execRecords({ stateRoot })).toMatchObject([
        { kind: "exec.refused", code: "call_cancelled", sessionId, callId },
      ]);
    },
    slowTestTimeoutMs,
  );
});
