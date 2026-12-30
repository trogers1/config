import fs from "node:fs";
import { describe, expect, it, onTestFinished } from "vitest";
import { minAuditSegmentBytes } from "../daemon/auditLog";
import { privateDirectoryMode } from "../daemon/runDirectory";
import { type Operation } from "../modules/core.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { type StoreStatus } from "../modules/protocol.lib";
import { storeChanged, usableStatus } from "./support/auditedStore";
import {
  approverSnapshot,
  nextMessage,
  request,
  type DaemonClient,
} from "./support/daemonClient";
import {
  connect,
  importSource,
  registeredAdapter,
  registeredWithApprover,
  startApprovingDaemon as start,
  startTestDaemon,
  teamPolicySource,
  type DevDaemon,
} from "./support/devDaemon";
import { noAccessMode, readOnlyDirectoryMode } from "./support/fileModes";
import { requestMessage } from "./support/protocolSamples";

// The profile store's status, as approvers are told it: in their snapshot,
// and in `store.changed`. The real daemon process, sockets and store files;
// this process is the adapter and the approver. Frames are read in the order
// the daemon wrote them, so an event that should not have been sent shows up
// where the next expected frame should be. Test doubles: none.

/** A tool no rule names: the engine decides it as an ASK. */
const askedOperation = {
  kind: "customTool",
  toolName: "unruled_tool",
  input: { value: 1 },
} as const satisfies Operation;

/** More records than the smallest audit segment holds. */
const maxEditsToFillSegment = 20;

const sourceChanged = {
  status: "failed",
  code: "source_changed",
} as const satisfies StoreStatus;

/** The store's source file, and the source imported into it. */
function importTeam({ target }: { readonly target: DevDaemon }) {
  const source = teamPolicySource({ directory: target.stateRoot });
  importSource({ stateRoot: target.stateRoot, source });
  const { profilesFile } = guardLayoutFor({ stateRoot: target.stateRoot });
  return { source, profilesFile };
}

/** Connect an approver; the store status in its snapshot. */
async function approverWithStatus({ target }: { readonly target: DevDaemon }) {
  const approver = await connect({ target, role: "approver" });
  const { store } = await approverSnapshot({ approver });
  return { approver, store };
}

/** Request the asked call; the daemon inspects the store to decide it. */
function requestCall({
  adapter,
  requestId,
}: {
  readonly adapter: DaemonClient;
  readonly requestId: number;
}) {
  return request({
    client: adapter,
    role: "adapter",
    message: {
      ...requestMessage({ method: "call.request", requestId }),
      params: {
        callId: `c${requestId}`,
        operation: askedOperation,
        owner: "guard",
      },
    },
  });
}

/** The approver's next `count` frames, parsed. */
async function nextFrames({
  approver,
  count,
}: {
  readonly approver: DaemonClient;
  readonly count: number;
}) {
  const frames = [];
  for (let read = 0; read < count; read++)
    frames.push(await nextMessage({ client: approver, role: "approver" }));
  return frames;
}

describe("the store status in an approver's snapshot", () => {
  it("is usable on first run and after an import, and the code alone once the source is edited", async () => {
    const target = await start();
    expect((await approverWithStatus({ target })).store).toStrictEqual(
      usableStatus({ source: undefined }),
    );

    const { source, profilesFile } = importTeam({ target });
    expect((await approverWithStatus({ target })).store).toStrictEqual(
      usableStatus({ source }),
    );

    fs.writeFileSync(profilesFile, `${source}\n`);
    expect((await approverWithStatus({ target })).store).toStrictEqual(
      sourceChanged,
    );
  });

  it("carries a change its own connection finds, which only the approvers before it are sent", async () => {
    const target = await start();
    const { source, profilesFile } = importTeam({ target });
    const first = await approverWithStatus({ target });
    fs.writeFileSync(profilesFile, `${source}\n`);

    const second = await approverWithStatus({ target });

    expect(second.store).toStrictEqual(sourceChanged);
    expect(await first.approver.nextFrame()).toStrictEqual(
      storeChanged({ store: sourceChanged }),
    );
    // Put back, and found by a registration: the second approver's first
    // event is the recovery, not the failure its snapshot already has.
    fs.writeFileSync(profilesFile, source);
    await registeredAdapter({ target });
    for (const { approver } of [first, second])
      expect(await approver.nextFrame()).toStrictEqual(
        storeChanged({ store: usableStatus({ source }) }),
      );
  });

  it("is a failure, not a closed connection, when the source cannot be read", async () => {
    const target = await start();
    const { profilesFile } = importTeam({ target });
    fs.chmodSync(profilesFile, noAccessMode);

    expect((await approverWithStatus({ target })).store).toStrictEqual({
      status: "failed",
      code: "source_unreadable",
    });
  });

  it("is not sent when the change it finds cannot be recorded: the connection fails", async () => {
    const target = await startTestDaemon({
      overrides: {
        approvers: [{ executablePath: fs.realpathSync(process.execPath) }],
        limits: { auditSegmentBytes: minAuditSegmentBytes },
      },
    });
    const { source, profilesFile } = importTeam({ target });
    const { auditDirectory } = guardLayoutFor({ stateRoot: target.stateRoot });
    // Hooks run as a stack: this runs before the daemon's dispose removes it.
    onTestFinished(() => fs.chmodSync(auditDirectory, privateDirectoryMode));
    // The log cannot start a new segment, for real. Each connection finds a
    // change and records it, until the segment is full.
    fs.chmodSync(auditDirectory, readOnlyDirectoryMode);
    const connectAfterEdit = async ({ edit }: { readonly edit: number }) => {
      fs.writeFileSync(profilesFile, edit % 2 === 0 ? `${source}\n` : source);
      const approver = await connect({ target, role: "approver" });
      const frame = await nextMessage({ client: approver, role: "approver" });
      approver.destroy();
      return frame;
    };
    let frame = await connectAfterEdit({ edit: 0 });
    for (let edit = 1; frame.type === "event"; edit += 1) {
      expect(frame).toMatchObject({ event: "approver.snapshot" });
      if (edit > maxEditsToFillSegment)
        throw new Error("The audit segment never filled");
      frame = await connectAfterEdit({ edit });
    }

    expect(frame).toMatchObject({
      type: "error",
      error: { code: "internal_error" },
    });
  });
});

describe("store.changed", () => {
  it("is sent once when a call finds the source edited, and once when it is put back, to approvers only", async () => {
    const target = await start();
    const { source, profilesFile } = importTeam({ target });
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });

    fs.writeFileSync(profilesFile, `${source}\n`);
    await requestCall({ adapter, requestId: 1 });
    await requestCall({ adapter, requestId: 2 });
    fs.writeFileSync(profilesFile, source);
    await requestCall({ adapter, requestId: 3 });

    expect(await nextFrames({ approver, count: 5 })).toMatchObject([
      storeChanged({ store: sourceChanged }),
      { event: "session.updated", data: { session: { sessionId } } },
      storeChanged({ store: usableStatus({ source }) }),
      { event: "session.updated", data: { session: { sessionId } } },
      { event: "ask.added", data: { ask: { sessionId } } },
    ]);
    // The adapter heard of its own session only.
    expect(adapter.takeQueued()).toMatchObject([
      { event: "session.changed" },
      { event: "session.changed" },
    ]);
  });

  it("is sent with the new revision when an ASK's rules are saved, before the ASK is resolved", async () => {
    const target = await start();
    const { profilesFile } = importTeam({ target });
    const { approver, adapter } = await registeredWithApprover({ target });
    await requestCall({ adapter, requestId: 1 });
    const [added] = await nextFrames({ approver, count: 1 });
    if (added?.type !== "event" || added.event !== "ask.added")
      throw new Error(`Not ask.added: ${JSON.stringify(added)}`);
    const sample = requestMessage({ method: "ask.decide", requestId: 0 });

    approver.send({
      message: {
        ...sample,
        params: {
          ...sample.params,
          askId: added.data.ask.askId,
          viewRevision: added.data.ask.viewRevision,
          choice: {
            kind: "save",
            ruleEdits: [
              {
                kind: "customTool",
                toolName: askedOperation.toolName,
                rule: { decision: "allow" },
              },
            ],
          },
        },
      },
    });

    const changed = await approver.nextFrame();
    expect(changed).toStrictEqual(
      storeChanged({
        store: usableStatus({ source: fs.readFileSync(profilesFile, "utf8") }),
      }),
    );
    expect(await approver.nextFrame()).toMatchObject({ event: "ask.resolved" });
  });
});
