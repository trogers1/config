import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAuditLog, type AuditLog } from "../daemon/auditLog";
import {
  handleCallRequest,
  policyChangedMessage,
  postureChangedMessage,
} from "../daemon/calls";
import { type Revisions } from "../daemon/callTable";
import { type HandlerConnection } from "../daemon/handler";
import { ownSession } from "../daemon/ownSession";
import { handlePostureSet } from "../daemon/posture";
import { registerSession } from "../daemon/registerSession";
import { currentRevisions, revisionsInForce } from "../daemon/sessions";
import { type Operation } from "../modules/core.lib";
import { importSource, teamPolicySource } from "./support/devDaemon";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { requestMessage } from "./support/protocolSamples";

// A posture change that lands while the engine is still deciding a call: the
// real call.request and posture.set handlers over the daemon's real store,
// registry, engine and audit log, in this process. Over a socket the daemon
// reads posture.set only after call.request's answer unless the call waits on
// an ASK, and an ASK answered after a `deny` is already denied by the engine
// (daemonCallAsks); only here can posture.set run between call.request's
// reserve and the engine's allow. Test doubles: none.

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

/**
 * An in-process adapter connection whose session is registered at a new
 * project directory.
 */
async function registeredAdapter() {
  const adapter = await inProcessAdapterConnection({ directories });
  audits.push(adapter.audit);
  const project = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  directories.push(project);
  const registration = requestMessage({
    method: "session.register",
    requestId: 0,
  });
  const registered = registerSession({
    request: {
      ...registration,
      params: { ...registration.params, startupCwd: project },
    },
    connection: adapter.connection,
  });
  if (!registered.ok) throw new Error(JSON.stringify(registered));
  return { ...adapter, project };
}

describe("a call decided across a posture change", () => {
  it("denies, and records denied, an allow decided under the posture before", async () => {
    const { connection, layout, project } = await registeredAdapter();
    const sample = requestMessage({ method: "call.request", requestId: 1 });
    const call = ({ callId }: { readonly callId: string }) =>
      handleCallRequest({
        request: {
          ...sample,
          params: {
            callId,
            operation: { kind: "path", context: "read", path: project },
            owner: "guard",
          },
        },
        connection,
      });

    // Reserved in this tick; the engine decides after it.
    const raced = call({ callId: "c1" });
    const posture = requestMessage({ method: "posture.set", requestId: 2 });
    expect(
      handlePostureSet({
        request: { ...posture, params: { posture: "deny" } },
        connection,
      }),
    ).toMatchObject({ ok: true, result: { state: "applied" } });

    expect(await raced).toMatchObject({
      ok: true,
      result: {
        state: "decided",
        decision: "deny",
        message: postureChangedMessage,
      },
    });
    // The same read, requested under `deny`, is allowed: the deny above is
    // the posture change's, not the posture's.
    expect(await call({ callId: "c2" })).toMatchObject({
      ok: true,
      result: { state: "decided", decision: "allow" },
    });
    expect(
      readAuditLog({ directory: layout.auditDirectory }).records.filter(
        ({ kind }) => kind === "call.decided",
      ),
    ).toMatchObject([
      { callId: "c1", decision: "deny" },
      { callId: "c2", decision: "allow" },
    ]);
  });
});

/** A listing the catalog's default allows. */
const listing = {
  kind: "shell",
  command: "ls -la",
} as const satisfies Operation;

/**
 * Wait, one microtask at a time, until the session's engine has adopted
 * `policy`: its refresh reads the store with no I/O await, so a microtask
 * hop is the only thing between the request and the adoption.
 */
async function engineAdopted({
  connection,
  policy,
}: {
  readonly connection: HandlerConnection;
  readonly policy: Revisions["policy"];
}): Promise<void> {
  const session = ownSession({ connection });
  if (session === undefined) throw new Error("The adapter has no session");
  for (let hop = 0; hop < 1000; hop++) {
    if (currentRevisions({ session }).policy === policy) return;
    await Promise.resolve();
  }
  throw new Error(`The session's engine never adopted policy ${policy}`);
}

// Two shell calls on one session, the store imported between them: the
// first adopts the policy before, and decides under it while the second's
// refresh adopts the policy after (during the first's sandbox resolve). The
// engine reads the revision only after that await, so without the daemon's
// own check the first's allow would carry the newer policy's revision.
describe("a shell call decided across a policy change", () => {
  it("denies, and records denied, an allow decided under the policy before", async () => {
    const { connection, layout, project, stateRoot } =
      await registeredAdapter();
    const sample = requestMessage({ method: "call.request", requestId: 1 });
    const call = ({ callId }: { readonly callId: string }) =>
      handleCallRequest({
        request: {
          ...sample,
          params: { callId, operation: listing, owner: "guard" },
        },
        connection,
      });
    const store = connection.services.store;
    importSource({ stateRoot, source: teamPolicySource() });
    const session = ownSession({ connection });
    if (session === undefined) throw new Error("The adapter has no session");
    const before = revisionsInForce({ session, store }).policy;

    const first = call({ callId: "c1" });
    await engineAdopted({ connection, policy: before });
    importSource({
      stateRoot,
      source: teamPolicySource({ directory: project }),
    });
    const second = call({ callId: "c2" });

    expect(await first).toMatchObject({
      ok: true,
      result: {
        state: "decided",
        decision: "deny",
        message: policyChangedMessage,
      },
    });
    expect(await second).toMatchObject({
      ok: true,
      result: { state: "decided", decision: "allow" },
    });
    expect(
      // The two decisions settle in either order.
      readAuditLog({ directory: layout.auditDirectory })
        .records.flatMap((record) =>
          record.kind === "call.decided" ? [record] : [],
        )
        .sort((a, b) => a.callId.localeCompare(b.callId)),
    ).toMatchObject([
      { callId: "c1", decision: "deny" },
      { callId: "c2", decision: "allow" },
    ]);
  });
});
