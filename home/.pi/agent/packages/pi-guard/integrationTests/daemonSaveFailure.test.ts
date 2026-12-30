import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createAskBroker } from "../daemon/askBroker";
import { readAuditLog, type AuditLog } from "../daemon/auditLog";
import { type AuditEvent } from "../daemon/auditRecords";
import { handleCallRequest } from "../daemon/calls";
import { CallStateError } from "../daemon/callTable";
import { handleAskDecide, saveWrittenMessages } from "../daemon/decideAsk";
import { openGuardStore } from "../daemon/guardStore";
import { type HandlerConnection } from "../daemon/handler";
import { defaultLimits } from "../daemon/limits";
import { registerSession } from "../daemon/registerSession";
import { type Operation } from "../modules/core.lib";
import { type guardLayoutFor } from "../modules/guardLayout";
import { type EventMessage } from "../modules/protocol.lib";
import { importSource, teamPolicySource } from "./support/devDaemon";
import { eventually } from "./support/eventually";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { requestMessage } from "./support/protocolSamples";
import { recordingApprover } from "./support/recordingApprover";
import { thrownBy } from "./support/thrownBy";

// A save that fails part way, through the real call.request and ask.decide
// handlers, session engine, store, ASK broker and audit log in this process.
// Test double: `beforeAppend` runs ahead of the real audit log's `append`,
// to fail one record or to break the store's files between two of its steps.
// Neither can be timed from outside a daemon process.

/** A tool no rule names: the engine decides it as an ASK. */
const askedOperation = {
  kind: "customTool",
  toolName: "unruled_tool",
  input: { value: 1 },
} as const satisfies Operation;
const callId = "c1";
const sampleDecision = requestMessage({ method: "ask.decide", requestId: 2 });

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

/** A call on the user's own profile, waiting on its ASK, and its save. */
async function askedCall({
  beforeAppend = () => undefined,
}: {
  readonly beforeAppend?: ({
    event,
    layout,
  }: {
    readonly event: AuditEvent;
    readonly layout: ReturnType<typeof guardLayoutFor>;
  }) => void;
} = {}) {
  const real = await inProcessAdapterConnection({ directories });
  audits.push(real.audit);
  const { layout, stateRoot, registry } = real;
  importSource({
    stateRoot,
    source: teamPolicySource({ directory: stateRoot }),
  });
  const audit: HandlerConnection["services"]["audit"] = {
    append: ({ event }) => {
      beforeAppend({ event, layout });
      return real.audit.append({ event });
    },
  };
  const { approvers } = real.connection.services;
  const store = openGuardStore({ stateRoot, limits: defaultLimits, audit });
  const asks = createAskBroker({
    approvers,
    audit,
    registry,
    limits: defaultLimits,
  });
  const connection: HandlerConnection = {
    ...real.connection,
    services: { ...real.connection.services, audit, store, asks },
  };
  const approverEvents: EventMessage[] = [];
  approvers.connect(recordingApprover({ events: approverEvents }));
  const registration = requestMessage({
    method: "session.register",
    requestId: 0,
  });
  const registered = registerSession({
    request: {
      ...registration,
      params: { ...registration.params, startupCwd: stateRoot },
    },
    connection,
  });
  if (!registered.ok) throw new Error(JSON.stringify(registered));
  const call = requestMessage({ method: "call.request", requestId: 1 });
  const answer = await handleCallRequest({
    request: {
      ...call,
      params: { callId, operation: askedOperation, owner: "guard" },
    },
    connection,
  });
  if (!answer.ok || answer.result.state !== "pending")
    throw new Error(`Not pending: ${JSON.stringify(answer)}`);
  const { askId } = answer.result;

  const save = ({ askId: savedAskId = askId }: { askId?: string } = {}) =>
    handleAskDecide({
      request: {
        ...sampleDecision,
        params: {
          ...sampleDecision.params,
          askId: savedAskId,
          viewRevision: 0,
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
      connection,
    });
  const source = () => fs.readFileSync(layout.profilesFile, "utf8");
  /** The decision the call was recorded with, once it has one. */
  const recordedDecision = () =>
    eventually({
      description: "the call.decided record",
      probe: () =>
        Promise.resolve(
          readAuditLog({ directory: layout.auditDirectory }).records.find(
            (record) => record.kind === "call.decided",
          )?.decision,
        ),
    });
  return {
    askId,
    sessionId: registered.result.sessionId,
    asks,
    store,
    save,
    source,
    approverEvents,
    recordedDecision,
  };
}

describe("a save that fails after its rules were written", () => {
  it("withdraws the ASK, denies the call and says the rules were saved when its resolution cannot be recorded", async () => {
    const asked = await askedCall({
      beforeAppend: ({ event }) => {
        if (event.kind === "ask.resolved")
          throw new Error("The audit log is full");
      },
    });

    const response = asked.save();

    const state = asked.store.state();
    if (state.status !== "usable") throw new Error(JSON.stringify(state));
    const savedAt: unknown = expect.stringContaining(
      saveWrittenMessages.saved({ revision: state.revision }),
    );
    expect(response).toMatchObject({
      ok: false,
      error: { code: "internal_error", message: savedAt },
    });
    expect(asked.source()).toContain(askedOperation.toolName);
    expect(asked.asks.pending()).toStrictEqual([]);
    expect(asked.approverEvents.at(-1)).toMatchObject({
      event: "ask.resolved",
      data: { askId: asked.askId, decision: "deny" },
    });
    expect(await asked.recordedDecision()).toBe("deny");
  });

  it("withdraws the ASK, denies the call and says the rules may be saved when the store cannot record the new source", async () => {
    const asked = await askedCall({
      beforeAppend: ({ event, layout }) => {
        if (event.kind !== "store.committed") return;
        // A directory in the manifest's place: the source is replaced, then
        // the manifest's own write fails, for real.
        fs.rmSync(layout.storeManifest);
        fs.mkdirSync(layout.storeManifest);
      },
    });

    const response = asked.save();

    const maybeSaved: unknown = expect.stringContaining(
      saveWrittenMessages.maybeSaved,
    );
    expect(response).toMatchObject({
      ok: false,
      error: { code: "internal_error", message: maybeSaved },
    });
    expect(asked.source()).toContain(askedOperation.toolName);
    expect(asked.asks.pending()).toStrictEqual([]);
    expect(asked.approverEvents.at(-1)).toMatchObject({
      event: "ask.resolved",
      data: { askId: asked.askId, decision: "deny" },
    });
    expect(await asked.recordedDecision()).toBe("deny");
  });
});

describe("a save that fails before its rules are written", () => {
  it("writes nothing and keeps the ASK pending when the commit cannot be recorded", async () => {
    const failure = new Error("The audit log is full");
    const asked = await askedCall({
      beforeAppend: ({ event }) => {
        if (event.kind === "store.committed") throw failure;
      },
    });
    const before = asked.source();

    expect(thrownBy({ run: () => asked.save() })).toBe(failure);

    expect(asked.source()).toBe(before);
    expect(asked.asks.pending()).toMatchObject([{ askId: asked.askId }]);
  });

  it("writes nothing for an ASK the call is not pending on", async () => {
    const asked = await askedCall();
    const before = asked.source();
    const [own] = asked.asks.pending();
    if (own === undefined) throw new Error("The call's ASK is not pending");
    const other = asked.asks.open({
      sessionId: asked.sessionId,
      subject: own.subject,
      onResolved: () => undefined,
    });

    const error = thrownBy({ run: () => asked.save({ askId: other.askId }) });

    expect(error).toBeInstanceOf(CallStateError);
    expect(String(error)).toContain(other.askId);

    expect(asked.source()).toBe(before);
    expect(asked.asks.pending()).toStrictEqual([own, other]);
  });
});
