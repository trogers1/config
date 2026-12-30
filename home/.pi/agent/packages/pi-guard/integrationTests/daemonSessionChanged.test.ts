import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog, type AuditLog } from "../daemon/auditLog";
import { handleCallRequest } from "../daemon/calls";
import { type HandlerConnection } from "../daemon/handler";
import { ownSession } from "../daemon/ownSession";
import { registerSession } from "../daemon/registerSession";
import { currentRevisions, revisionsInForce } from "../daemon/sessions";
import { type EventMessage } from "../modules/protocol.lib";
import { storeChanged, usableStatus } from "./support/auditedStore";
import {
  importSource,
  teamPolicySource,
  teamProfile,
} from "./support/devDaemon";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { requestMessage } from "./support/protocolSamples";
import { recordingApprover } from "./support/recordingApprover";

// A session's change reported while a send fails or the session has ended:
// the real call.request and session.register handlers over the daemon's real
// store, registry, engine, approver hub and audit log, in this process. A
// real socket send does not throw on demand, and a session cannot end between
// its engine's adoption and the report over the wire; only here can either
// be arranged. Test doubles: an approver sink, and an owner's event send,
// that throw.

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

class SendFailedError extends Error {
  constructor() {
    super("The send failed");
    this.name = "SendFailedError";
  }
}

/**
 * A session registered at a new project directory on `connection` (as
 * `withConnection` makes it from the in-process one), with the store
 * imported so its next call adopts the team profile.
 */
async function sessionAboutToChange({
  withConnection = (connection) => connection,
}: {
  readonly withConnection?: (
    connection: HandlerConnection,
  ) => HandlerConnection;
} = {}) {
  const adapter = await inProcessAdapterConnection({ directories });
  audits.push(adapter.audit);
  const connection = withConnection(adapter.connection);
  const project = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  directories.push(project);
  const sample = requestMessage({ method: "session.register", requestId: 0 });
  const registered = registerSession({
    request: { ...sample, params: { ...sample.params, startupCwd: project } },
    connection,
  });
  if (!registered.ok) throw new Error(JSON.stringify(registered));
  const source = teamPolicySource({ directory: project });
  importSource({ stateRoot: adapter.stateRoot, source });
  const call = requestMessage({ method: "call.request", requestId: 1 });
  const requestListing = () =>
    handleCallRequest({
      request: {
        ...call,
        params: {
          callId: "c1",
          operation: { kind: "shell", command: "ls -la" },
          owner: "guard",
        },
      },
      connection,
    });
  const decisions = () =>
    readAuditLog({ directory: adapter.layout.auditDirectory }).records.filter(
      ({ kind }) => kind === "call.decided",
    );
  /** What approvers are told of the import, once the call finds it. */
  const storeUpdated = storeChanged({ store: usableStatus({ source }) });
  return { ...adapter, connection, requestListing, decisions, storeUpdated };
}

const decidedAllow = {
  ok: true,
  result: { state: "decided", decision: "allow" },
};
const changedToTeam = {
  event: "session.changed",
  data: { profile: teamProfile },
};
const updatedToTeam = {
  event: "session.updated",
  data: { session: { profile: teamProfile } },
};

describe("a session's change whose send fails", () => {
  it("leaves the call's decision, the owner's event and the other approvers' events as they would be", async () => {
    const { connection, events, requestListing, decisions, storeUpdated } =
      await sessionAboutToChange();
    const failures: unknown[] = [];
    connection.services.approvers.connect({
      send: () => {
        throw new SendFailedError();
      },
      fail: ({ error }) => failures.push(error),
    });
    const heard: EventMessage[] = [];
    connection.services.approvers.connect(recordingApprover({ events: heard }));

    expect(await requestListing()).toMatchObject(decidedAllow);

    // One for each event: the store's change, then the session's.
    expect(failures).toStrictEqual([
      new SendFailedError(),
      new SendFailedError(),
    ]);
    expect(heard).toMatchObject([storeUpdated, updatedToTeam]);
    expect(events).toMatchObject([changedToTeam]);
    expect(decisions()).toMatchObject([{ callId: "c1", decision: "allow" }]);
  });

  it("to the owner, leaves the call's decision and the approvers' events as they would be", async () => {
    const { connection, requestListing, decisions, storeUpdated } =
      await sessionAboutToChange({
        withConnection: (connection) => ({
          ...connection,
          sendEvent: () => {
            throw new SendFailedError();
          },
        }),
      });
    const heard: EventMessage[] = [];
    connection.services.approvers.connect(recordingApprover({ events: heard }));

    expect(await requestListing()).toMatchObject(decidedAllow);

    expect(heard).toMatchObject([storeUpdated, updatedToTeam]);
    expect(decisions()).toMatchObject([{ callId: "c1", decision: "allow" }]);
  });
});

describe("a session that ends while its engine adopts a change", () => {
  it("reports nothing of the session", async () => {
    const { connection, registry, events, requestListing, storeUpdated } =
      await sessionAboutToChange();
    const heard: EventMessage[] = [];
    connection.services.approvers.connect(recordingApprover({ events: heard }));
    const session = ownSession({ connection });
    if (session === undefined) throw new Error("The adapter has no session");
    const adopted = revisionsInForce({
      session,
      store: connection.services.store,
    }).policy;

    // Reserved in this tick; the engine adopts the store's change after it.
    const call = requestListing();
    expect(registry.end({ owner: connection })).toBe(session);
    await call;

    expect(currentRevisions({ session }).policy).toBe(adopted);
    expect(events).toStrictEqual([]);
    expect(heard).toStrictEqual([storeUpdated]);
  });
});
