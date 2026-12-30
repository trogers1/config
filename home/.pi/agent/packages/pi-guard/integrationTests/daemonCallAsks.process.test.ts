import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "jsonc-parser";
import { describe, expect, it, onTestFinished } from "vitest";
import { readAuditLog } from "../daemon/auditLog";
import { postureChangedMessage } from "../daemon/calls";
import { builtInProfileRefusal } from "../daemon/saveRules";
import { profileSourceRevision, type Operation } from "../modules/core.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import {
  parseOrThrow,
  profileConfigFileSchema,
  type Decision,
  type ProfileConfigFile,
  type ProfileRuleEdit,
} from "../modules/policyHelpers";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import {
  type MethodErrorCode,
  type MethodParams,
} from "../modules/protocol.lib";
import { storeChanged, usableStatus } from "./support/auditedStore";
import {
  nextMessage,
  request,
  type DaemonClient,
} from "./support/daemonClient";
import {
  importSource,
  importTeamPolicy,
  registeredWithApprover,
  startApprovingDaemon as start,
  teamPolicySource,
  teamProfile,
  type DevDaemon,
} from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";

// A call whose decision is an ASK (D28), through the real daemon process,
// real sockets and the real session engine: this test process is the adapter
// (it registers its own session) and the scripted approver the daemon is
// configured to accept. Real Touch ID is M6; the attestation is trusted
// because only a verified approver peer can send it (D3). Test doubles: none.

/** A tool no rule names: the engine decides it as an ASK. */
const askedOperation = {
  kind: "customTool",
  toolName: "unruled_tool",
  input: { value: 1 },
} as const satisfies Operation;
const callId = "c1";
const { attestation } = requestMessage({
  method: "ask.decide",
  requestId: 0,
}).params;
const anyString: unknown = expect.any(String);

/** Request the asked call as `id`; resolves with the daemon's answer. */
function requestCall({
  adapter,
  requestId,
  id = callId,
}: {
  readonly adapter: DaemonClient;
  readonly requestId: number;
  readonly id?: string;
}) {
  const sample = requestMessage({ method: "call.request", requestId });
  return request({
    client: adapter,
    role: "adapter",
    message: {
      ...sample,
      params: { callId: id, operation: askedOperation, owner: "guard" },
    },
  });
}

/** Send an approver's decision on `askId`; the frames follow. */
function decide({
  approver,
  askId,
  choice,
}: {
  readonly approver: DaemonClient;
  readonly askId: string;
  readonly choice: MethodParams<"ask.decide">["choice"];
}) {
  approver.send({
    message: {
      ...requestMessage({ method: "ask.decide", requestId: 0 }),
      params: { askId, viewRevision: 0, choice, attestation },
    },
  });
}

/** Every audit record so far. */
function auditRecords({ target }: { readonly target: DevDaemon }) {
  const read = readAuditLog({
    directory: guardLayoutFor({ stateRoot: target.stateRoot }).auditDirectory,
  });
  expect(read.problems).toEqual([]);
  return read.records;
}

/** The `call.*` audit records so far. */
function callRecords({ target }: { readonly target: DevDaemon }) {
  return auditRecords({ target }).filter((record) =>
    record.kind.startsWith("call."),
  );
}

/** The call's ASK, as the approver was just told about it. */
async function addedAsk({
  approver,
  sessionId,
}: {
  readonly approver: DaemonClient;
  readonly sessionId: string;
}) {
  const added = await nextMessage({ client: approver, role: "approver" });
  expect(added).toStrictEqual({
    type: "event",
    event: "ask.added",
    data: {
      ask: {
        askId: anyString,
        sessionId,
        viewRevision: 0,
        subject: {
          kind: "call",
          callId,
          operation: askedOperation,
          owner: "guard",
          message: anyString,
        },
      },
    },
  });
  if (added.type !== "event" || added.event !== "ask.added")
    throw new Error(`Not ask.added: ${JSON.stringify(added)}`);
  return added.data.ask.askId;
}

describe("a call decided by an ASK", () => {
  it.each([
    { choice: { kind: "allowOnce" }, decision: "allow" },
    { choice: { kind: "deny" }, decision: "deny" },
  ] as const)(
    "answers pending, and resolves the call $decision when an approver decides $choice.kind",
    async ({ choice, decision }) => {
      const target = await start();
      const { approver, adapter, sessionId } = await registeredWithApprover({
        target,
      });

      const answer = await requestCall({ adapter, requestId: 1 });
      const askId = await addedAsk({ approver, sessionId });
      expect(answer).toMatchObject({
        requestId: 1,
        ok: true,
        result: { state: "pending", askId },
      });
      expect(callRecords({ target })).toStrictEqual([]);

      decide({ approver, askId, choice });

      expect(
        await nextMessage({ client: adapter, role: "adapter" }),
      ).toStrictEqual({
        type: "event",
        event: "call.resolved",
        data: { callId, askId, decision, message: anyString },
      });
      expect(callRecords({ target })).toMatchObject([
        { kind: "call.decided", callId, decision },
      ]);
    },
  );

  it("denies, and records denied, a call an approver allows after the session's posture changed", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    const askId = await addedAsk({ approver, sessionId });
    // While the call waits on its ASK: `deny` applies at once.
    const posture = requestMessage({ method: "posture.set", requestId: 2 });
    expect(
      await request({
        client: adapter,
        role: "adapter",
        message: { ...posture, params: { posture: "deny" } },
      }),
    ).toMatchObject({ ok: true, result: { state: "applied" } });

    decide({ approver, askId, choice: { kind: "allowOnce" } });

    // The posture change was told to the adapter before its answer.
    expect(
      await nextMessage({ client: adapter, role: "adapter" }),
    ).toMatchObject({ event: "session.changed", data: { posture: "deny" } });
    expect(
      await nextMessage({ client: adapter, role: "adapter" }),
    ).toStrictEqual({
      type: "event",
      event: "call.resolved",
      data: {
        callId,
        askId,
        decision: "deny",
        message: postureChangedMessage,
      },
    });
    expect(callRecords({ target })).toMatchObject([
      { kind: "call.decided", callId, decision: "deny" },
    ]);
  });

  it("denies, and records denied, a call an approver allows after the policy changed", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    const askId = await addedAsk({ approver, sessionId });
    // While the call waits on its ASK: the store changes, and another call
    // on the session makes its engine adopt the new policy.
    importTeamPolicy({ stateRoot: target.stateRoot });
    const sample = requestMessage({ method: "call.request", requestId: 2 });
    const read = {
      kind: "path",
      context: "read",
      path: target.stateRoot,
    } as const satisfies Operation;
    expect(
      await request({
        client: adapter,
        role: "adapter",
        message: {
          ...sample,
          params: { callId: "c2", operation: read, owner: "guard" },
        },
      }),
    ).toMatchObject({ ok: true, result: { state: "decided" } });

    decide({ approver, askId, choice: { kind: "allowOnce" } });

    // The allow is stale, so the engine restarts and, its one ASK spent,
    // does not approve the tool. The daemon's own check would deny an allow
    // here too, as "policy changed": the engine's reason is what shows the
    // allow was found stale before it reached the engine.
    const engineRefusal: unknown = expect.stringContaining(
      `${askedOperation.toolName} was not approved`,
    );
    // The adoption by c2 was told to the adapter before c2's answer.
    expect(
      await nextMessage({ client: adapter, role: "adapter" }),
    ).toMatchObject({ event: "session.changed" });
    expect(
      await nextMessage({ client: adapter, role: "adapter" }),
    ).toStrictEqual({
      type: "event",
      event: "call.resolved",
      data: { callId, askId, decision: "deny", message: engineRefusal },
    });
    expect(callRecords({ target })).toMatchObject([
      { kind: "call.decided", callId: "c2" },
      { kind: "call.decided", callId, decision: "deny" },
    ]);
  });

  it("withdraws the ASK when the call is cancelled, and records no decision", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    const askId = await addedAsk({ approver, sessionId });
    const cancel = requestMessage({ method: "call.cancel", requestId: 2 });

    const cancelled = await request({
      client: adapter,
      role: "adapter",
      message: { ...cancel, params: { callId } },
    });

    expect(cancelled).toMatchObject({
      ok: true,
      result: { outcome: "cancelled" },
    });
    expect(await approver.nextFrame()).toStrictEqual({
      type: "event",
      event: "ask.resolved",
      data: { askId, decision: "deny" },
    });
    decide({ approver, askId, choice: { kind: "allowOnce" } });
    expect(await approver.nextFrame()).toMatchObject({
      ok: false,
      error: { code: "already_resolved" },
    });
    expect(callRecords({ target })).toMatchObject([
      { kind: "call.cancelled", callId, cause: "request" },
    ]);
  });

  it("withdraws the ASK when the adapter disconnects, and records the call cancelled by the session's end", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    const askId = await addedAsk({ approver, sessionId });

    adapter.destroy();

    expect(await approver.nextFrame()).toStrictEqual({
      type: "event",
      event: "ask.resolved",
      data: { askId, decision: "deny" },
    });
    expect(await approver.nextFrame()).toMatchObject({
      event: "session.ended",
    });
    expect(callRecords({ target })).toMatchObject([
      {
        kind: "call.cancelled",
        sessionId,
        callId,
        cause: "sessionEnded",
      },
    ]);
  });

  it("answers too_many_pending past the session's pending-ASK limit, and denies that call", async () => {
    const target = await start({ pendingAsksPerSession: 1 });
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    await requestCall({ adapter, requestId: 1 });
    await addedAsk({ approver, sessionId });

    const second = await requestCall({ adapter, requestId: 2, id: "c2" });

    expect(second).toMatchObject({
      requestId: 2,
      ok: false,
      error: { code: "too_many_pending" },
    });
    expect(callRecords({ target })).toMatchObject([
      { kind: "call.decided", callId: "c2", decision: "deny" },
    ]);
  });
});

/** The rule that answers `askedOperation` with `decision`. */
function askedToolRule({ decision }: { readonly decision: Decision }) {
  return {
    kind: "customTool",
    toolName: askedOperation.toolName,
    rule: { decision },
  } as const satisfies ProfileRuleEdit;
}

/** The profile file of the store under `target`'s state root. */
function profilesSource({ target }: { readonly target: DevDaemon }): string {
  return fs.readFileSync(
    guardLayoutFor({ stateRoot: target.stateRoot }).profilesFile,
    "utf8",
  );
}

/** That file's document, not yet checked. */
function savedDocument({ target }: { readonly target: DevDaemon }): unknown {
  const document: unknown = parse(profilesSource({ target }));
  return document;
}

/** A profile file, checked. */
function profileFile({
  unverifiedData,
}: {
  readonly unverifiedData: unknown;
}): ProfileConfigFile {
  return parseOrThrow({
    unverifiedData,
    schema: profileConfigFileSchema,
    message: "a profile file",
  });
}

/** A project directory outside the daemon's state root and home. */
function projectDirectory(): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-project-")),
  );
  onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/**
 * The answer to a save is a refusal with `error`, no approver was told the
 * ASK is resolved, and it still is not: another decision is accepted.
 */
async function expectRefusedAndPending({
  approver,
  askId,
  error,
}: {
  readonly approver: DaemonClient;
  readonly askId: string;
  readonly error: {
    readonly code: MethodErrorCode<"ask.decide">;
    readonly message?: string;
  };
}) {
  expect(await approver.nextResponse()).toMatchObject({ ok: false, error });
  expect(approver.takeQueued()).not.toContainEqual(
    expect.objectContaining({ event: "ask.resolved" }),
  );
  decide({ approver, askId, choice: { kind: "allowOnce" } });
  expect(await approver.nextResponse()).toMatchObject({ ok: true });
}

/**
 * A session on the user's own `team` profile, waiting on the call's ASK;
 * the profile file holds `otherProfiles` too.
 */
async function askedUnderTeamProfile({
  otherProfiles = {},
}: {
  readonly otherProfiles?: ProfileConfigFile["profiles"];
} = {}) {
  const target = await start();
  const team = profileFile({
    unverifiedData: JSON.parse(
      teamPolicySource({ directory: target.stateRoot }),
    ),
  });
  importSource({
    stateRoot: target.stateRoot,
    source: JSON.stringify({
      ...team,
      profiles: { ...team.profiles, ...otherProfiles },
    }),
  });
  const { approver, adapter, sessionId } = await registeredWithApprover({
    target,
  });
  await requestCall({ adapter, requestId: 1 });
  const askId = await addedAsk({ approver, sessionId });
  return { target, approver, adapter, askId };
}

/** The adapter's next `call.resolved`, past any `session.changed`. */
async function resolvedCall({ adapter }: { readonly adapter: DaemonClient }) {
  for (;;) {
    const message = await nextMessage({ client: adapter, role: "adapter" });
    if (message.type === "event" && message.event === "call.resolved")
      return message.data;
    expect(message).toMatchObject({ event: "session.changed" });
  }
}

/**
 * Each save test resolves a user's policy three times in the daemon: at
 * registration, at the save and when the engine adopts it. That takes about
 * 5 s on an idle machine, and exceeded the default timeout in a full run.
 */
const saveTestTimeoutMs = 90_000;

describe(
  "saving rules from a call's ASK",
  { timeout: saveTestTimeoutMs },
  () => {
    it.each(["allow", "deny"] as const)(
      "saves a rule to the session's profile and decides the call again: %s",
      async (decision) => {
        const { target, approver, adapter, askId } =
          await askedUnderTeamProfile();

        decide({
          approver,
          askId,
          choice: { kind: "save", ruleEdits: [askedToolRule({ decision })] },
        });

        expect(await approver.nextResponse()).toMatchObject({ ok: true });
        expect(await approver.nextFrame()).toStrictEqual(
          storeChanged({
            store: usableStatus({ source: profilesSource({ target }) }),
          }),
        );
        expect(await approver.nextFrame()).toStrictEqual({
          type: "event",
          event: "ask.resolved",
          data: { askId, decision },
        });
        expect(await resolvedCall({ adapter })).toMatchObject({
          callId,
          askId,
          decision,
        });
        expect(callRecords({ target })).toMatchObject([
          { kind: "call.decided", callId, decision },
        ]);
        expect(savedDocument({ target })).toMatchObject({
          profiles: {
            [teamProfile]: {
              tools: { [askedOperation.toolName]: [{ decision }] },
            },
          },
        });
        // Durable: the next such call is decided without an ASK.
        expect(
          await requestCall({ adapter, requestId: 2, id: "c2" }),
        ).toMatchObject({
          ok: true,
          result: { state: "decided", decision },
        });
      },
    );

    it("saves rules of several kinds together, a sandbox-off Bash rule among them under a user-presence attestation", async () => {
      const { target, approver, adapter, askId } =
        await askedUnderTeamProfile();
      const project = projectDirectory();
      const bash = {
        pattern: "make deploy",
        cwd: project,
        sandbox: "off",
        decision: "allow",
      } as const satisfies Extract<ProfileRuleEdit, { kind: "bash" }>["rule"];
      const read = {
        pattern: `${project}/notes/**`,
        decision: "deny",
        contexts: ["read"],
      } satisfies Extract<ProfileRuleEdit, { kind: "read" }>["rule"];

      decide({
        approver,
        askId,
        choice: {
          kind: "save",
          ruleEdits: [
            { kind: "bash", rule: bash },
            { kind: "read", rule: read },
            askedToolRule({ decision: "allow" }),
          ],
        },
      });

      expect(await approver.nextResponse()).toMatchObject({ ok: true });
      expect(await approver.nextFrame()).toStrictEqual(
        storeChanged({
          store: usableStatus({ source: profilesSource({ target }) }),
        }),
      );
      // The ASK reports what the rules say; the call is decided by the rule
      // that matches it, not by the deny saved beside it.
      expect(await approver.nextFrame()).toStrictEqual({
        type: "event",
        event: "ask.resolved",
        data: { askId, decision: "deny" },
      });
      expect(await resolvedCall({ adapter })).toMatchObject({
        decision: "allow",
      });
      expect(savedDocument({ target })).toMatchObject({
        profiles: {
          [teamProfile]: {
            tools: {
              bash: [bash],
              [askedOperation.toolName]: [{ decision: "allow" }],
            },
            readPaths: [read],
          },
        },
      });
    });

    it("keeps the saved rule but denies a call the rule does not cover", async () => {
      const { target, approver, adapter, askId } =
        await askedUnderTeamProfile();
      const otherTool = "another_tool";
      const other = {
        ...askedToolRule({ decision: "allow" }),
        toolName: otherTool,
      };

      decide({ approver, askId, choice: { kind: "save", ruleEdits: [other] } });

      expect(await approver.nextResponse()).toMatchObject({ ok: true });
      expect(await resolvedCall({ adapter })).toMatchObject({
        decision: "deny",
      });
      expect(savedDocument({ target })).toMatchObject({
        profiles: {
          [teamProfile]: { tools: { [otherTool]: [{ decision: "allow" }] } },
        },
      });
    });

    it("records the revision the save committed with the ASK's resolution", async () => {
      const { target, approver, adapter, askId } =
        await askedUnderTeamProfile();

      decide({
        approver,
        askId,
        choice: {
          kind: "save",
          ruleEdits: [askedToolRule({ decision: "allow" })],
        },
      });
      expect(await approver.nextResponse()).toMatchObject({ ok: true });
      await resolvedCall({ adapter });

      const revision = profileSourceRevision({
        source: profilesSource({ target }),
      });
      expect(
        auditRecords({ target }).filter(
          ({ kind }) => kind === "store.committed" || kind === "ask.resolved",
        ),
      ).toMatchObject([
        { kind: "store.committed", revision },
        {
          kind: "ask.resolved",
          askId,
          resolution: "save",
          savedRevision: revision,
        },
      ]);
    });

    it("leaves the user's other profiles as they were", async () => {
      const otherProfile = "other";
      const { target, approver, askId } = await askedUnderTeamProfile({
        otherProfiles: {
          [otherProfile]: {
            description: "Another of the user's profiles",
            extends: [teamProfile],
            tools: { [askedOperation.toolName]: [{ decision: "deny" }] },
          },
        },
      });
      const before = profileFile({
        unverifiedData: savedDocument({ target }),
      });

      decide({
        approver,
        askId,
        choice: {
          kind: "save",
          ruleEdits: [askedToolRule({ decision: "allow" })],
        },
      });

      expect(await approver.nextResponse()).toMatchObject({ ok: true });
      const after = profileFile({ unverifiedData: savedDocument({ target }) });
      expect(after.profiles[teamProfile]).not.toStrictEqual(
        before.profiles[teamProfile],
      );
      expect(after.profiles[otherProfile]).toStrictEqual(
        before.profiles[otherProfile],
      );
    });

    it("writes nothing and keeps the ASK pending when one of the edits cannot be saved", async () => {
      const { target, approver, adapter, askId } =
        await askedUnderTeamProfile();
      const before = profilesSource({ target });

      decide({
        approver,
        askId,
        choice: {
          kind: "save",
          ruleEdits: [
            { kind: "bash", rule: { pattern: "make", decision: "allow" } },
            askedToolRule({ decision: "ask" }),
          ],
        },
      });

      await expectRefusedAndPending({
        approver,
        askId,
        error: { code: "save_refused" },
      });
      expect(profilesSource({ target })).toBe(before);
      expect(await resolvedCall({ adapter })).toMatchObject({
        decision: "allow",
      });
    });

    it("refuses to save to a built-in profile, leaving the user's file as it is", async () => {
      const target = await start();
      // The user has a profile of their own, but this session is not on it.
      importTeamPolicy({ stateRoot: target.stateRoot });
      const before = profilesSource({ target });
      const { defaultProfile } = builtinPolicyConfig({
        runtime: piRuntimeInputs({}),
      });
      const { approver, adapter, sessionId } = await registeredWithApprover({
        target,
      });
      await requestCall({ adapter, requestId: 1 });
      const askId = await addedAsk({ approver, sessionId });

      decide({
        approver,
        askId,
        choice: {
          kind: "save",
          ruleEdits: [askedToolRule({ decision: "allow" })],
        },
      });

      // The commit refuses such a profile with the same code: the message is
      // what shows the save was refused before it.
      await expectRefusedAndPending({
        approver,
        askId,
        error: {
          code: "save_refused",
          message: builtInProfileRefusal({ profile: defaultProfile }),
        },
      });
      expect(profilesSource({ target })).toBe(before);
    });

    it("refuses a save reviewed against a policy the store no longer holds, leaving the new policy as it is", async () => {
      const { target, approver, askId } = await askedUnderTeamProfile();
      importTeamPolicy({ stateRoot: target.stateRoot });
      const imported = profilesSource({ target });

      decide({
        approver,
        askId,
        choice: {
          kind: "save",
          ruleEdits: [askedToolRule({ decision: "allow" })],
        },
      });

      await expectRefusedAndPending({
        approver,
        askId,
        error: { code: "stale_revision" },
      });
      expect(profilesSource({ target })).toBe(imported);
    });

    it("refuses a save after the session's posture changed, and writes nothing", async () => {
      const { target, approver, adapter, askId } =
        await askedUnderTeamProfile();
      const before = profilesSource({ target });
      const posture = requestMessage({ method: "posture.set", requestId: 2 });
      expect(
        await request({
          client: adapter,
          role: "adapter",
          message: { ...posture, params: { posture: "deny" } },
        }),
      ).toMatchObject({ ok: true, result: { state: "applied" } });

      decide({
        approver,
        askId,
        choice: {
          kind: "save",
          ruleEdits: [askedToolRule({ decision: "allow" })],
        },
      });

      await expectRefusedAndPending({
        approver,
        askId,
        error: { code: "stale_revision" },
      });
      expect(profilesSource({ target })).toBe(before);
    });
  },
);
