import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { minAuditSegmentBytes, readAuditLog } from "../daemon/auditLog";
import { loadDaemonConfig } from "../daemon/config";
import { privateDirectoryMode } from "../daemon/runDirectory";
import { startDaemon } from "../daemon/server";
import { initialPostureRevision } from "../daemon/sessions";
import { guardLayoutFor } from "../modules/guardLayout";
import { guardExecBinaryPath } from "../modules/nativeArtifacts";
import {
  parseMessage,
  protocolMethods,
  type MethodParams,
  type ProtocolErrorCode,
  type RequestMessage,
} from "../modules/protocol.lib";
import { parseOrThrow } from "../modules/policyHelpers";
import { request, type DaemonClient } from "./support/daemonClient";
import {
  connect,
  startApprovingDaemon as start,
  makeStateRoot,
  startTestDaemon,
  writeDaemonConfig,
  type DevDaemon,
} from "./support/devDaemon";
import { readOnlyDirectoryMode } from "./support/fileModes";
import { failureCode, guardExecArguments } from "./support/guardExec";
import { requestMessage } from "./support/protocolSamples";
import {
  spawnVias,
  startSessionProcessTree,
  type ProcessPath,
  type SessionProcessTree,
} from "./support/sessionProcess";

// `posture.set` through the real daemon process and real sockets. This test
// process is the adapter (it registers its own session) and the scripted
// approver the daemon is configured to accept; a parent and child session are
// real processes (support/sessionProcess.ts), so the daemon reads real
// ancestry. What the daemon holds is read back over the wire: the answer, a
// new approver's snapshot, and the status line the session's engine renders.
// Test doubles: none.

type Requested = MethodParams<"posture.set">["posture"];
type RegisteredPosture = MethodParams<"session.register">["posture"];

const { attestation } = requestMessage({
  method: "ask.decide",
  requestId: 0,
}).params;

/** Any string: the ASK id, which the daemon chooses. */
const anyString: unknown = expect.any(String);

const trees: SessionProcessTree[] = [];

afterEach(() => {
  for (const tree of trees.splice(0)) tree.dispose();
});

/** An adapter connection on which this process registered its session. */
async function registered({ target }: { readonly target: DevDaemon }) {
  const adapter = await connect({ target, role: "adapter" });
  const registration = requestMessage({
    method: "session.register",
    requestId: 0,
  });
  const response = await request({
    client: adapter,
    role: "adapter",
    message: {
      ...registration,
      params: { ...registration.params, startupCwd: target.stateRoot },
    },
  });
  if (response.type !== "response" || !response.ok)
    throw new Error(`Registration failed: ${JSON.stringify(response)}`);
  return {
    adapter,
    registration: parseOrThrow({
      unverifiedData: response.result,
      schema: protocolMethods["session.register"].result,
      message: "a session.register result",
    }),
  };
}

/** An approver that has read its snapshot, and this process's session. */
async function registeredWithApprover({
  target,
}: {
  readonly target: DevDaemon;
}) {
  const approver = await connect({ target, role: "approver" });
  expect(await approver.nextFrame()).toMatchObject({
    event: "approver.snapshot",
  });
  const session = await registered({ target });
  expect(await approver.nextFrame()).toMatchObject({
    event: "session.added",
  });
  return { approver, ...session };
}

function setPosture({
  adapter,
  requestId,
  posture,
}: {
  readonly adapter: DaemonClient;
  readonly requestId: number;
  readonly posture: Requested;
}) {
  return request({
    client: adapter,
    role: "adapter",
    message: {
      ...requestMessage({ method: "posture.set", requestId }),
      params: { posture },
    },
  });
}

/** The sessions and ASKs the daemon holds, as a new approver's snapshot shows them. */
async function held({ target }: { readonly target: DevDaemon }) {
  const approver = await connect({ target, role: "approver" });
  const snapshot = parseMessage({
    direction: "fromDaemon",
    role: "approver",
    unverifiedMessage: await approver.nextFrame(),
    outstandingRequests: new Map(),
  });
  if (snapshot.type !== "event" || snapshot.event !== "approver.snapshot")
    throw new Error(`Not a snapshot: ${JSON.stringify(snapshot)}`);
  approver.destroy();
  return snapshot.data;
}

/** The status line the session's engine renders. */
async function statusLine({ adapter }: { readonly adapter: DaemonClient }) {
  const response = await request({
    client: adapter,
    role: "adapter",
    message: requestMessage({ method: "session.status", requestId: 9 }),
  });
  if (response.type !== "response" || !response.ok)
    throw new Error(`session.status failed: ${JSON.stringify(response)}`);
  return parseOrThrow({
    unverifiedData: response.result,
    schema: protocolMethods["session.status"].result,
    message: "a session.status result",
  }).statusLine;
}

describe("posture.set deny and off", () => {
  it("applies each at once, bumping the posture revision, and the engine decides under it", async () => {
    const target = await start();
    const { adapter, registration } = await registered({ target });
    expect(registration).toMatchObject({
      posture: null,
      revisions: { posture: "0" },
    });
    const { profile, revisions } = registration;

    const denied = await setPosture({ adapter, requestId: 1, posture: "deny" });

    expect(denied).toStrictEqual({
      type: "response",
      method: "posture.set",
      requestId: 1,
      ok: true,
      result: {
        state: "applied",
        profile,
        posture: "deny",
        revisions: { policy: revisions.policy, posture: "1" },
      },
    });
    expect((await held({ target })).sessions).toMatchObject([
      { posture: "deny", revisions: { posture: "1" } },
    ]);
    expect(await statusLine({ adapter })).toContain("posture: deny");

    const cleared = await setPosture({ adapter, requestId: 2, posture: "off" });

    expect(cleared).toMatchObject({
      ok: true,
      result: { state: "applied", posture: null, revisions: { posture: "2" } },
    });
    expect((await held({ target })).sessions).toMatchObject([
      { posture: null, revisions: { posture: "2" } },
    ]);
    expect(await statusLine({ adapter })).not.toContain("posture:");
  });

  it("answers unknown_session on another connection of the session's process, changing nothing", async () => {
    const target = await start();
    await registered({ target });
    const other = await connect({ target, role: "adapter" });

    const response = await setPosture({
      adapter: other,
      requestId: 0,
      posture: "deny",
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: "unknown_session" },
    });
    expect((await held({ target })).sessions).toMatchObject([
      { posture: null, revisions: { posture: "0" } },
    ]);
  });
});

describe("posture.set allow", () => {
  it("answers pending and asks the approvers, leaving the posture unchanged until one decides", async () => {
    const target = await start();
    const { approver, adapter, registration } = await registeredWithApprover({
      target,
    });

    const response = await setPosture({
      adapter,
      requestId: 1,
      posture: "allow",
    });

    if (response.type !== "response" || !response.ok)
      throw new Error(`posture.set failed: ${JSON.stringify(response)}`);
    expect(response.result).toStrictEqual({
      state: "pending",
      askId: anyString,
    });
    expect(await approver.nextFrame()).toMatchObject({
      event: "ask.added",
      data: {
        ask: {
          sessionId: registration.sessionId,
          subject: { kind: "posture", posture: "allow" },
        },
      },
    });
    const { sessions, asks } = await held({ target });
    expect(sessions).toMatchObject([
      { posture: null, revisions: { posture: "0" } },
    ]);
    expect(asks).toHaveLength(1);
    expect(await statusLine({ adapter })).not.toContain("posture:");
  });

  it.each([
    { choice: { kind: "allowOnce" }, posture: "allow", revision: "1" },
    { choice: { kind: "deny" }, posture: null, revision: "0" },
  ] as const)(
    "an approver's $choice.kind leaves the session at posture $posture, revision $revision",
    async ({ choice, posture, revision }) => {
      const target = await start();
      const { approver, adapter } = await registeredWithApprover({ target });
      await setPosture({ adapter, requestId: 1, posture: "allow" });
      const [ask] = (await held({ target })).asks;
      if (ask === undefined) throw new Error("No ASK is pending");
      expect(await approver.nextFrame()).toMatchObject({ event: "ask.added" });

      approver.send({
        message: {
          ...requestMessage({ method: "ask.decide", requestId: 0 }),
          params: { askId: ask.askId, viewRevision: 0, choice, attestation },
        },
      });

      // The ask.resolved broadcast reaches the deciding approver first, then
      // the session's update if the posture changed, then the answer.
      expect(await approver.nextFrame()).toMatchObject({
        event: "ask.resolved",
      });
      if (posture !== null)
        expect(await approver.nextFrame()).toMatchObject({
          event: "session.updated",
          data: { session: { posture, revisions: { posture: revision } } },
        });
      expect(await approver.nextFrame()).toMatchObject({ ok: true });
      expect((await held({ target })).sessions).toMatchObject([
        { posture, revisions: { posture: revision } },
      ]);
      const line = await statusLine({ adapter });
      if (posture === null) expect(line).not.toContain("posture:");
      else expect(line).toContain(`posture: ${posture}`);
    },
  );

  it("withdraws a pending allow when the session's posture changes, and a later approval is refused", async () => {
    const target = await start();
    const { approver, adapter } = await registeredWithApprover({ target });
    const pending = await setPosture({
      adapter,
      requestId: 1,
      posture: "allow",
    });
    if (pending.type !== "response" || !pending.ok)
      throw new Error(`posture.set failed: ${JSON.stringify(pending)}`);
    const result = parseOrThrow({
      unverifiedData: pending.result,
      schema: protocolMethods["posture.set"].result,
      message: "a posture.set result",
    });
    if (result.state !== "pending")
      throw new Error(`Not pending: ${JSON.stringify(result)}`);
    const { askId } = result;
    expect(await approver.nextFrame()).toMatchObject({ event: "ask.added" });

    await setPosture({ adapter, requestId: 2, posture: "deny" });

    expect(await approver.nextFrame()).toMatchObject({
      event: "ask.resolved",
      data: { askId, decision: "deny" },
    });
    const { sessions, asks } = await held({ target });
    expect(asks).toStrictEqual([]);
    expect(sessions).toMatchObject([
      { posture: "deny", revisions: { posture: "1" } },
    ]);
    const late = await request({
      client: approver,
      role: "approver",
      message: {
        ...requestMessage({ method: "ask.decide", requestId: 0 }),
        params: {
          askId,
          viewRevision: 0,
          choice: { kind: "allowOnce" },
          attestation,
        },
      },
    });
    expect(late).toMatchObject({
      ok: false,
      error: { code: "already_resolved" },
    });
    expect(await statusLine({ adapter })).toContain("posture: deny");
  });

  it("answers too_many_pending past the session's pending-ASK limit", async () => {
    const target = await start({ pendingAsksPerSession: 1 });
    const { adapter } = await registered({ target });
    await setPosture({ adapter, requestId: 1, posture: "allow" });

    const response = await setPosture({
      adapter,
      requestId: 2,
      posture: "allow",
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: "too_many_pending" },
    });
    expect((await held({ target })).asks).toHaveLength(1);
  });
});

/**
 * Send `posture.set` on the connection the process at `path` registered on;
 * its answer, unparsed.
 */
function postureSetAt({
  tree,
  path,
  posture,
}: {
  readonly tree: SessionProcessTree;
  readonly path: readonly number[];
  readonly posture: Requested;
}) {
  const sample = requestMessage({ method: "posture.set", requestId: 1 });
  return tree.request({ path, message: { ...sample, params: { posture } } });
}

/** What session processes need of a daemon, in this process or another. */
type SessionTarget = Pick<DevDaemon, "stateRoot" | "requestSocket">;

/** Register the session of the process at `path`; its registration result. */
async function registerAt({
  target,
  tree,
  path,
  posture,
}: {
  readonly target: SessionTarget;
  readonly tree: SessionProcessTree;
  readonly path: ProcessPath;
  readonly posture?: RegisteredPosture;
}) {
  const response = parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await tree.register({
      path,
      startupCwd: target.stateRoot,
      posture,
    }),
    outstandingRequests: new Map([[0, "session.register" as const]]),
  });
  if (response.type !== "response" || !response.ok)
    throw new Error(`Registration failed: ${JSON.stringify(response)}`);
  return parseOrThrow({
    unverifiedData: response.result,
    schema: protocolMethods["session.register"].result,
    message: "a session.register result",
  });
}

/** A parent session at `parentPosture` and its direct child's session. */
async function parentAndChild({
  target,
  parentPosture,
}: {
  readonly target: DevDaemon;
  readonly parentPosture: RegisteredPosture;
}) {
  const tree = startSessionProcessTree({ socketPath: target.requestSocket });
  trees.push(tree);
  const parent = await registerAt({
    target,
    tree,
    path: [],
    posture: parentPosture,
  });
  const childPath = [
    await tree.spawnChild({ path: [], via: spawnVias.direct }),
  ];
  const child = await registerAt({ target, tree, path: childPath });
  expect(child.parentSessionId).toBe(parent.sessionId);
  return { tree, childPath, child };
}

describe("posture.set in a child session", () => {
  it.each([
    { parentPosture: "deny", requested: "off" },
    { parentPosture: "deny", requested: "allow" },
    { parentPosture: "off", requested: "allow" },
  ] as const)(
    "answers $requested posture_exceeds_parent under a $parentPosture parent, changing nothing",
    async ({ parentPosture, requested }) => {
      const target = await start();
      const { tree, childPath, child } = await parentAndChild({
        target,
        parentPosture,
      });

      const response = await postureSetAt({
        tree,
        path: childPath,
        posture: requested,
      });

      expect(response).toMatchObject({
        ok: false,
        error: { code: "posture_exceeds_parent" },
      });
      const { sessions, asks } = await held({ target });
      expect(
        sessions.find((session) => session.sessionId === child.sessionId),
      ).toMatchObject({ posture: child.posture, revisions: { posture: "0" } });
      expect(asks).toStrictEqual([]);
    },
  );

  it("applies a posture stricter than the parent's at once", async () => {
    const target = await start();
    const { tree, childPath } = await parentAndChild({
      target,
      parentPosture: "off",
    });

    const response = await postureSetAt({
      tree,
      path: childPath,
      posture: "deny",
    });

    expect(response).toMatchObject({
      ok: true,
      result: {
        state: "applied",
        posture: "deny",
        revisions: { posture: "1" },
      },
    });
  });
});

type Registered = Awaited<ReturnType<typeof registerAt>>;
type Link = { readonly path: ProcessPath; readonly session: Registered };

/**
 * A line of sessions, each in a direct child process of the one before, the
 * first top-level; each registers with its entry in `postures`.
 */
async function sessionLine({
  target,
  postures,
}: {
  readonly target: SessionTarget;
  readonly postures: readonly (RegisteredPosture | undefined)[];
}) {
  const tree = startSessionProcessTree({ socketPath: target.requestSocket });
  trees.push(tree);
  const links: Link[] = [];
  for (const posture of postures) {
    const above = links.at(-1);
    const path =
      above === undefined
        ? []
        : [
            ...above.path,
            await tree.spawnChild({ path: above.path, via: spawnVias.direct }),
          ];
    const session = await registerAt({ target, tree, path, posture });
    expect(session.parentSessionId).toBe(above?.session.sessionId ?? null);
    links.push({ path, session });
  }
  /** The `index`th session of the line, from the top. */
  const at = ({ index }: { readonly index: number }): Link => {
    const link = links[index];
    if (link === undefined) throw new Error(`No session ${index} in the line`);
    return link;
  };
  return { tree, at };
}

/** `posture.set` on the link's connection: its answer and the events before it. */
function postureExchange({
  tree,
  link,
  posture,
}: {
  readonly tree: SessionProcessTree;
  readonly link: Link;
  readonly posture: Requested;
}) {
  const sample = requestMessage({ method: "posture.set", requestId: 1 });
  return tree.exchange({
    path: link.path,
    message: { ...sample, params: { posture } },
  });
}

/**
 * The link's status line, and the events its connection received since its
 * last answer.
 */
async function statusAt({
  tree,
  link,
}: {
  readonly tree: SessionProcessTree;
  readonly link: Link;
}) {
  const { response, events } = await tree.exchange({
    path: link.path,
    message: requestMessage({ method: "session.status", requestId: 9 }),
  });
  const answer = parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: response,
    outstandingRequests: new Map([[9, "session.status" as const]]),
  });
  if (answer.type !== "response" || !answer.ok)
    throw new Error(`session.status failed: ${JSON.stringify(answer)}`);
  const { statusLine: line } = parseOrThrow({
    unverifiedData: answer.result,
    schema: protocolMethods["session.status"].result,
    message: "a session.status result",
  });
  return { statusLine: line, events };
}

/** An approver that has read its snapshot: it hears only what comes next. */
async function watchingApprover({ target }: { readonly target: DevDaemon }) {
  const approver = await connect({ target, role: "approver" });
  expect(await approver.nextFrame()).toMatchObject({
    event: "approver.snapshot",
  });
  return approver;
}

/** Request `allow` for the link's session; the ASK's id. */
async function pendingAllow({
  tree,
  link,
}: {
  readonly tree: SessionProcessTree;
  readonly link: Link;
}) {
  const { response } = await postureExchange({
    tree,
    link,
    posture: "allow",
  });
  const answer = parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: response,
    outstandingRequests: new Map([[1, "posture.set" as const]]),
  });
  if (answer.type !== "response" || !answer.ok)
    throw new Error(`posture.set failed: ${JSON.stringify(answer)}`);
  const result = parseOrThrow({
    unverifiedData: answer.result,
    schema: protocolMethods["posture.set"].result,
    message: "a posture.set result",
  });
  if (result.state !== "pending")
    throw new Error(`Not pending: ${JSON.stringify(result)}`);
  return result.askId;
}

/** Decide `askId` allow, as an approver of `target`. */
async function approve({
  target,
  askId,
}: {
  readonly target: DevDaemon;
  readonly askId: string;
}) {
  const approver = await watchingApprover({ target });
  const decided = await request({
    client: approver,
    role: "approver",
    message: {
      ...requestMessage({ method: "ask.decide", requestId: 0 }),
      params: {
        askId,
        viewRevision: 0,
        choice: { kind: "allowOnce" },
        attestation,
      },
    },
  });
  approver.destroy();
  return decided;
}

/** The view the daemon holds of the link's session, as a snapshot shows it. */
async function heldView({
  target,
  sessionId,
}: {
  readonly target: DevDaemon;
  readonly sessionId: string;
}) {
  const { sessions } = await held({ target });
  const view = sessions.find((session) => session.sessionId === sessionId);
  if (view === undefined) throw new Error(`Session ${sessionId} is not held`);
  return view;
}

/** The `posture.changed` records in the daemon's audit log. */
function postureRecords({ target }: { readonly target: DevDaemon }) {
  const { auditDirectory } = guardLayoutFor({ stateRoot: target.stateRoot });
  return readAuditLog({ directory: auditDirectory }).records.filter(
    ({ kind }) => kind === "posture.changed",
  );
}

/** The audit segments' file names, oldest first. */
function auditSegments({ target }: { readonly target: DevDaemon }) {
  const { auditDirectory } = guardLayoutFor({ stateRoot: target.stateRoot });
  return fs
    .readdirSync(auditDirectory)
    .map((name) => {
      const firstSeq = /^audit-([0-9]+)\.jsonl$/.exec(name)?.[1];
      if (firstSeq === undefined)
        throw new Error(`Not an audit segment: ${name}`);
      return {
        file: path.join(auditDirectory, name),
        firstSeq: Number(firstSeq),
      };
    })
    .sort((a, b) => a.firstSeq - b.firstSeq)
    .map(({ file }) => file);
}

/** The bytes the newest audit segment holds. */
function newestSegmentBytes({ target }: { readonly target: DevDaemon }) {
  const newest = auditSegments({ target }).at(-1);
  if (newest === undefined) throw new Error("The audit log has no segment");
  return fs.statSync(newest).size;
}

/** Each `posture.changed` line's bytes as written, its newline included. */
function postureLineBytes({ target }: { readonly target: DevDaemon }) {
  return auditSegments({ target })
    .flatMap((file) => fs.readFileSync(file, "utf8").split("\n"))
    .filter((line) => line.includes('"kind":"posture.changed"'))
    .map((line) => ({
      cascaded: !line.includes('"cascadedFrom":null'),
      bytes: Buffer.byteLength(line) + 1,
    }));
}

/** What a session left as it registered (no posture, revision "0") holds. */
const unchanged = {
  posture: null,
  revisions: { posture: initialPostureRevision },
} as const;
/** What a session `deny` tightened from no posture holds. */
const deniedOnce = { posture: "deny", revisions: { posture: "1" } } as const;

describe("a posture change that tightens a session with live descendants", () => {
  it("tightens its child and grandchild, records each as its cascade, and tells their owners and the approvers; an unrelated session is untouched", async () => {
    const target = await start();
    const line = await sessionLine({ target, postures: ["off", "off", "off"] });
    // This test process, the tree's ancestor, registers after the tree did,
    // so it is no session's parent.
    const unrelated = await registered({ target });
    const top = line.at({ index: 0 });
    const child = line.at({ index: 1 });
    const grandchild = line.at({ index: 2 });
    const approver = await watchingApprover({ target });

    const denied = await postureExchange({
      tree: line.tree,
      link: top,
      posture: "deny",
    });

    expect(denied.response).toMatchObject({ ok: true, result: deniedOnce });
    expect(denied.events).toMatchObject([
      { event: "session.changed", data: deniedOnce },
    ]);
    for (const link of [top, child, grandchild])
      expect(await approver.nextFrame()).toMatchObject({
        event: "session.updated",
        data: {
          session: { sessionId: link.session.sessionId, ...deniedOnce },
        },
      });
    for (const link of [child, grandchild]) {
      const status = await statusAt({ tree: line.tree, link });
      expect(status.events).toMatchObject([
        { event: "session.changed", data: deniedOnce },
      ]);
      expect(status.statusLine).toContain("posture: deny");
    }
    const cascadedFrom = top.session.sessionId;
    expect(postureRecords({ target })).toMatchObject([
      { sessionId: cascadedFrom, previous: null, cascadedFrom: null },
      { sessionId: child.session.sessionId, previous: null, cascadedFrom },
      { sessionId: grandchild.session.sessionId, previous: null, cascadedFrom },
    ]);
    const { sessionId } = unrelated.registration;
    expect(await heldView({ target, sessionId })).toMatchObject(unchanged);
    expect(await statusLine({ adapter: unrelated.adapter })).not.toContain(
      "posture:",
    );
  });

  it("leaves a child already as strict untouched: no revision, record or event", async () => {
    const target = await start();
    const line = await sessionLine({ target, postures: ["off", "deny"] });
    const top = line.at({ index: 0 });
    const child = line.at({ index: 1 });

    await postureExchange({ tree: line.tree, link: top, posture: "deny" });

    const { sessionId } = child.session;
    expect(await heldView({ target, sessionId })).toMatchObject({
      posture: "deny",
      revisions: { posture: initialPostureRevision },
    });
    expect(await statusAt({ tree: line.tree, link: child })).toMatchObject({
      events: [],
    });
    expect(postureRecords({ target })).toMatchObject([
      { sessionId: top.session.sessionId },
    ]);
  });

  it("is inherited by a session registering afterwards under a descendant it tightened", async () => {
    const target = await start();
    const line = await sessionLine({ target, postures: ["off", "off"] });
    const child = line.at({ index: 1 });
    await postureExchange({
      tree: line.tree,
      link: line.at({ index: 0 }),
      posture: "deny",
    });
    const grandchildPath = [
      ...child.path,
      await line.tree.spawnChild({ path: child.path, via: spawnVias.direct }),
    ];

    const grandchild = await registerAt({
      target,
      tree: line.tree,
      path: grandchildPath,
    });

    expect(grandchild).toMatchObject({
      parentSessionId: child.session.sessionId,
      posture: "deny",
    });
  });

  it("tightens a grandchild whose parent session has ended", async () => {
    const target = await start();
    const line = await sessionLine({ target, postures: ["off", "off", "off"] });
    const top = line.at({ index: 0 });
    const middle = line.at({ index: 1 });
    const grandchild = line.at({ index: 2 });
    const approver = await watchingApprover({ target });
    line.tree.disconnect({ path: middle.path });
    expect(await approver.nextFrame()).toMatchObject({
      event: "session.ended",
      data: { sessionId: middle.session.sessionId },
    });

    await postureExchange({ tree: line.tree, link: top, posture: "deny" });

    const { sessionId } = grandchild.session;
    expect(await heldView({ target, sessionId })).toMatchObject(deniedOnce);
    expect(await statusAt({ tree: line.tree, link: grandchild })).toMatchObject(
      { events: [{ event: "session.changed", data: deniedOnce }] },
    );
  });

  it("never loosens a descendant: a parent clearing its deny leaves its child's", async () => {
    const target = await start();
    const line = await sessionLine({ target, postures: ["deny", undefined] });
    const top = line.at({ index: 0 });
    const child = line.at({ index: 1 });
    expect(child.session.posture).toBe("deny");

    const cleared = await postureExchange({
      tree: line.tree,
      link: top,
      posture: "off",
    });

    expect(cleared.response).toMatchObject({
      ok: true,
      result: { posture: null },
    });
    const { sessionId } = child.session;
    expect(await heldView({ target, sessionId })).toMatchObject({
      posture: "deny",
      revisions: { posture: initialPostureRevision },
    });
    expect(await statusAt({ tree: line.tree, link: child })).toMatchObject({
      events: [],
    });
  });
});

/**
 * A daemon in this process (`startDaemon`) on real sockets, as
 * daemonRedeem.process.test.ts runs one: what it decides, it decides here.
 */
async function inProcessDaemon(): Promise<SessionTarget> {
  const stateRoot = makeStateRoot();
  onTestFinished(() => fs.rmSync(stateRoot, { recursive: true, force: true }));
  const daemon = await startDaemon({
    config: loadDaemonConfig({ configPath: writeDaemonConfig({ stateRoot }) }),
  });
  // Hooks run as a stack: the daemon closes before its state root goes.
  onTestFinished(() => daemon.close());
  return { stateRoot, requestSocket: daemon.requestSocket };
}

/** A shell call the daemon allows: `call.begin` issues it a ticket. */
const shellCall = { kind: "shell", command: "ls -la" } as const;

/** Send `message` on the link's connection; the parsed answer. */
async function linkRequest({
  tree,
  link,
  message,
}: {
  readonly tree: SessionProcessTree;
  readonly link: Link;
  readonly message:
    RequestMessage<"call.request"> | RequestMessage<"call.begin">;
}) {
  return parseMessage({
    direction: "fromDaemon",
    role: "adapter",
    unverifiedMessage: await tree.request({ path: link.path, message }),
    outstandingRequests: new Map([[message.requestId, message.method]]),
  });
}

describe("a descendant's calls decided before an ancestor tightened it", () => {
  it("are refused as stale: a call not yet begun, and a ticket not yet redeemed", async () => {
    const target = await inProcessDaemon();
    const line = await sessionLine({ target, postures: ["off", "off"] });
    const top = line.at({ index: 0 });
    const child = line.at({ index: 1 });
    const call = requestMessage({ method: "call.request", requestId: 2 });
    const begin = requestMessage({ method: "call.begin", requestId: 3 });
    for (const callId of ["begun", "decided"])
      expect(
        await linkRequest({
          tree: line.tree,
          link: child,
          message: {
            ...call,
            params: { callId, operation: shellCall, owner: "guard" },
          },
        }),
      ).toMatchObject({ ok: true, result: { decision: "allow" } });
    const begun = await linkRequest({
      tree: line.tree,
      link: child,
      message: { ...begin, params: { callId: "begun", operation: shellCall } },
    });
    const ticket =
      begun.type === "response" && begun.ok && "execTicket" in begun.result
        ? begun.result.execTicket
        : undefined;
    if (ticket === undefined)
      throw new Error(`No ticket: ${JSON.stringify(begun)}`);

    await postureExchange({ tree: line.tree, link: top, posture: "deny" });

    expect(
      await linkRequest({
        tree: line.tree,
        link: child,
        message: {
          ...begin,
          params: { callId: "decided", operation: shellCall },
        },
      }),
    ).toMatchObject({ ok: false, error: { code: "stale_revision" } });
    const redeemed = await line.tree.run({
      path: child.path,
      argv: [
        guardExecBinaryPath,
        ...guardExecArguments({ socketPath: target.requestSocket, ticket }),
      ],
    });
    expect(failureCode({ result: redeemed })).toBe(
      "stale_revision" satisfies ProtocolErrorCode,
    );
  });
});

describe("a descendant's allow approved after an ancestor tightened", () => {
  it("is not applied to a child the tightening left unchanged", async () => {
    const target = await start();
    const line = await sessionLine({ target, postures: ["off", "off"] });
    const top = line.at({ index: 0 });
    const child = line.at({ index: 1 });
    await approve({
      target,
      askId: await pendingAllow({ tree: line.tree, link: top }),
    });
    const askId = await pendingAllow({ tree: line.tree, link: child });
    // From `allow`, `off` tightens; the child, at no posture, is as strict.
    await postureExchange({ tree: line.tree, link: top, posture: "off" });

    expect(await approve({ target, askId })).toMatchObject({ ok: true });

    const { sessionId } = child.session;
    expect(await heldView({ target, sessionId })).toMatchObject(unchanged);
    expect(await statusAt({ tree: line.tree, link: child })).toMatchObject({
      events: [],
    });
  });

  it("is not applied to a grandchild whose parent session has ended", async () => {
    const target = await start();
    const line = await sessionLine({ target, postures: ["off", "off", "off"] });
    const top = line.at({ index: 0 });
    const middle = line.at({ index: 1 });
    const grandchild = line.at({ index: 2 });
    for (const link of [top, middle])
      await approve({
        target,
        askId: await pendingAllow({ tree: line.tree, link }),
      });
    const askId = await pendingAllow({ tree: line.tree, link: grandchild });
    const approver = await watchingApprover({ target });
    line.tree.disconnect({ path: middle.path });
    expect(await approver.nextFrame()).toMatchObject({
      event: "session.ended",
      data: { sessionId: middle.session.sessionId },
    });
    await postureExchange({ tree: line.tree, link: top, posture: "off" });

    expect(await approve({ target, askId })).toMatchObject({ ok: true });

    const { sessionId } = grandchild.session;
    expect(await heldView({ target, sessionId })).toMatchObject(unchanged);
  });
});

// The audit log fails for real: segments are as small as allowed, the
// directory is read-only, and the segment is filled until the requester's and
// the child's records fit and the grandchild's must start a new segment.
describe("a cascade whose record cannot be written", () => {
  it("applies nothing to any session and fails the request", async () => {
    const target = await startTestDaemon({
      overrides: { limits: { auditSegmentBytes: minAuditSegmentBytes } },
    });
    const { auditDirectory } = guardLayoutFor({ stateRoot: target.stateRoot });
    // Hooks run as a stack: this runs before the daemon's dispose removes it.
    onTestFinished(() => fs.chmodSync(auditDirectory, privateDirectoryMode));
    const line = await sessionLine({ target, postures: ["off", "off", "off"] });
    const top = line.at({ index: 0 });
    const descendants = [line.at({ index: 1 }), line.at({ index: 2 })];
    // Measure the records a cascade writes, then clear every posture again.
    await postureExchange({ tree: line.tree, link: top, posture: "deny" });
    const measured = postureLineBytes({ target });
    const own = measured.find(({ cascaded }) => !cascaded)?.bytes;
    const cascaded = measured.find((each) => each.cascaded)?.bytes;
    if (own === undefined || cascaded === undefined)
      throw new Error(`Unmeasured: ${JSON.stringify(measured)}`);
    for (const link of [top, ...descendants])
      await postureExchange({ tree: line.tree, link, posture: "off" });
    const padding = await registered({ target });
    const fits = () => {
      const after = newestSegmentBytes({ target }) + own + cascaded;
      return (
        after <= minAuditSegmentBytes && after + cascaded > minAuditSegmentBytes
      );
    };
    for (let requestId = 1; !fits(); requestId += 1) {
      if (requestId > 40) throw new Error("The segment never filled to fit");
      const posture = requestId % 2 === 0 ? "off" : "deny";
      await setPosture({ adapter: padding.adapter, requestId, posture });
    }
    fs.chmodSync(auditDirectory, readOnlyDirectoryMode);

    const failed = await postureExchange({
      tree: line.tree,
      link: top,
      posture: "deny",
    });

    expect(failed.response).toMatchObject({
      type: "error",
      error: { code: "internal_error" },
    });
    // A new approver's connection is recorded too, so it is refused now:
    // each descendant's own engine shows what it holds, and it was told
    // of no change.
    for (const link of descendants) {
      const status = await statusAt({ tree: line.tree, link });
      expect(status.events).toStrictEqual([]);
      expect(status.statusLine).not.toContain("posture:");
    }
  });
});
