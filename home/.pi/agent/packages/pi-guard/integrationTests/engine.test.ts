import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  denialReasons,
  injectRipgrepProtectedPathGlobs,
  parseRuntimeInputs,
  profileSourceRevision,
  searchToolBlockedReason,
  type RuntimeInputs,
} from "../modules/core.lib";
import {
  createSessionEngine,
  gateBlockReasons,
  guardPromptLines,
  PERMISSION_BLOCK_PREFIX,
  profileActivationErrors,
  profileEntryType,
  sandboxUnavailableReason,
  startupProfileErrors,
  type Approval,
  type Approver,
  type AskRequest,
  type OperationApprover,
  type PromptFileFailurePolicy,
  type SandboxPort,
  type SessionEngine,
  type SessionHost,
  type SessionSurface,
  type SourceChangePolicy,
} from "../modules/engine.lib";
import {
  builtinProfileNames,
  type ProfileConfigFile,
  type ProfileConfigProfile,
} from "../modules/policyHelpers";
import { piToolOperation } from "../modules/piToolOperations";
import {
  credentialGuidance,
  guardPathGuidance,
} from "../modules/shell/pathPolicy";
import {
  clearSandboxCaches,
  resolveSandbox,
  setSandboxBackendForTesting,
  type PreparedSandbox,
} from "../modules/sandbox.lib";
import { shippedPromptFile } from "./support/promptFiles";
import { recordingSandboxBackend } from "./support/profileUpdateTestSupport";

// The session engine driven without Pi: a real runtime, a real profile store
// on a temp directory, and tool calls through engine.evaluateCall. What is
// substituted: the answer to an ASK, because the TUI that would give it is the
// boundary being replaced (modules/permissionUi.ts is Pi-only); the kernel
// sandbox backend, because its availability is the machine's; the holding
// sandbox port, which holds a resolve open on demand; and the adapter
// callbacks for Pi's search and shell rewriters and executed input.

const profileName = "asks";
const command = "echo engine-probe";
const toolName = "bash";
const callId = "call";
/** Why the substituted backend says it cannot sandbox. */
const kernelUnavailableReason = "no kernel sandbox";

/** These tests read verdicts; decisionLog.test.ts covers what is recorded. */
const discardDecision = () => undefined;

let root: string;
let configPath: string;
let runtime: RuntimeInputs;

beforeEach(() => {
  setSandboxBackendForTesting(recordingSandboxBackend({ prepared: [] }));
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-engine-")),
  );
  const home = path.join(root, "home");
  const agentDir = path.join(root, "agent");
  const sessionRoot = path.join(root, "workspace");
  for (const directory of [home, agentDir, sessionRoot])
    fs.mkdirSync(directory);
  configPath = path.join(agentDir, "profiles.json");
  writeProfileConfig({ sandbox: false });
  runtime = parseRuntimeInputs({
    unverifiedInputs: {
      home,
      agentDir,
      sessionRoot,
      guardPaths: [path.join(root, "guard-state")],
    },
  });
});

afterEach(async () => {
  // Clear through the recording backend before restoring the real one.
  await clearSandboxCaches();
  setSandboxBackendForTesting(undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * The sandbox port guard.ts builds, so the engine runs through sandbox.lib's
 * real lifecycle lock and cache. Only the kernel backend is substituted (in
 * beforeEach), so no test touches the process-wide one. The default backend
 * records preparations; tests that need an unavailable sandbox install a
 * backend whose probe fails (installUnavailableBackend).
 */
const sandboxPort = {
  resolve: resolveSandbox,
  clearCaches: clearSandboxCaches,
} satisfies SandboxPort<PreparedSandbox>;

/** A real engine; the host's process-level publishes have no process here. */
function startEngine({
  shellExecutorOwned = true,
  readStartupProfileRequest = () => undefined,
  sandbox = sandboxPort,
  subagentProfile,
  hostOverrides = {},
  sessionRuntime = runtime,
  onSourceChange = "keep-active",
  onPromptFileFailure = { kind: "fail" },
  readPromptFile,
}: {
  readonly shellExecutorOwned?: boolean;
  /** The session's runtime inputs; this file's fixture runtime by default. */
  readonly sessionRuntime?: RuntimeInputs;
  readonly subagentProfile?: string;
  readonly onSourceChange?: SourceChangePolicy;
  readonly onPromptFileFailure?: PromptFileFailurePolicy;
  readonly readPromptFile?: Parameters<
    typeof createSessionEngine<PreparedSandbox>
  >[0]["readPromptFile"];
  /** Replaces the no-op host members, e.g. to record publishes. */
  readonly hostOverrides?: Partial<SessionHost>;
  readonly readStartupProfileRequest?: Parameters<
    typeof createSessionEngine<PreparedSandbox>
  >[0]["readStartupProfileRequest"];
  readonly sandbox?: SandboxPort<PreparedSandbox>;
} = {}): {
  engine: SessionEngine<PreparedSandbox>;
} {
  const host: SessionHost = {
    publishActiveProfile: () => undefined,
    publishPosture: () => undefined,
    isShellExecutorOwned: () => shellExecutorOwned,
    ...hostOverrides,
  };
  const engine = createSessionEngine({
    runtime: sessionRuntime,
    profileConfigPath: configPath,
    subagentProfile,
    onSourceChange,
    workerBinding: undefined,
    subagentPermissibleRules: undefined,
    initialPosture: undefined,
    readStartupProfileRequest,
    packageRoot: root,
    onPromptFileFailure,
    readPromptFile,
    host,
    sandbox,
  });
  return { engine };
}

function surface(): SessionSurface {
  return {
    cwd: runtime.sessionRoot,
    interactive: true,
    signal: undefined,
    notify: () => undefined,
    setStatus: () => undefined,
    history: { entries: () => [], append: () => undefined },
  };
}

/** A surface whose history keeps its appends as custom entries, as Pi's does. */
function persistingSurface(): SessionSurface {
  const entries: ReturnType<SessionSurface["history"]["entries"]>[number][] =
    [];
  return {
    ...surface(),
    history: {
      entries: () => entries,
      append: ({ type, data }) => {
        entries.push({ type: "custom", customType: type, data });
      },
    },
  };
}

/** A surface that records its notices, statuses and history appends. */
function recordingSurface({ interactive }: { readonly interactive: boolean }) {
  const notices: Parameters<SessionSurface["notify"]>[0][] = [];
  const statuses: Parameters<SessionSurface["setStatus"]>[0][] = [];
  const appended: Parameters<SessionSurface["history"]["append"]>[0][] = [];
  const recording: SessionSurface = {
    ...surface(),
    interactive,
    notify: (notice) => {
      notices.push(notice);
    },
    setStatus: (status) => {
      statuses.push(status);
    },
    history: {
      entries: () => [],
      append: (entry) => {
        appended.push(entry);
      },
    },
  };
  return { surface: recording, notices, statuses, appended };
}

/** The fixture profile, where the probe command asks; read by the next engine started. */
function writeProfileConfig({
  sandbox,
  extraProfiles = {},
}: {
  readonly sandbox: NonNullable<ProfileConfigProfile["sandbox"]>;
  readonly extraProfiles?: Readonly<Record<string, ProfileConfigProfile>>;
}) {
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      defaultProfile: profileName,
      profiles: {
        [profileName]: {
          description: "The probe command asks.",
          extends: ["builtin:default"],
          sandbox,
          tools: { bash: [{ pattern: command, decision: "ask" }] },
        },
        ...extraProfiles,
      },
    } satisfies ProfileConfigFile),
  );
}

/** A kernel backend that reports it cannot sandbox on this machine. */
function installUnavailableBackend() {
  setSandboxBackendForTesting({
    ...recordingSandboxBackend({ prepared: [] }),
    probe: () =>
      Promise.resolve({ supported: false, reason: kernelUnavailableReason }),
  });
}

/** Why the engine's sandbox is unavailable, read through its own resolution. */
async function unavailableReason({
  engine,
}: {
  readonly engine: SessionEngine<PreparedSandbox>;
}) {
  const resolution = await engine.resolveActiveSandbox({
    cwd: runtime.sessionRoot,
  });
  if (resolution.kind !== "unavailable")
    throw new Error(`Expected an unavailable sandbox, got ${resolution.kind}`);
  // The full wording is sandbox.lib's; the backend's reason must reach it.
  expect(resolution.reason).toContain(kernelUnavailableReason);
  return resolution.reason;
}

type CallAdapter = Parameters<
  SessionEngine<PreparedSandbox>["evaluateCall"]
>[0]["adapter"];

/**
 * A call adapter whose operation is Pi's real piToolOperation. Every other
 * callback throws unless the test supplies it, so a call kind that must not
 * reach one fails loudly.
 */
function callAdapter({
  toolName: adapterToolName,
  input,
  owner,
  rewriteShell = () => {
    throw new Error(`A ${adapterToolName} call must not rewrite a command`);
  },
  executedCommand = () => {
    throw new Error(`A ${adapterToolName} call has no command`);
  },
}: {
  readonly toolName: string;
  readonly input: unknown;
  readonly owner: Parameters<typeof piToolOperation>[0]["owner"];
  readonly rewriteShell?: CallAdapter["rewriteShell"];
  readonly executedCommand?: CallAdapter["executedCommand"];
}): CallAdapter {
  return {
    operation: () =>
      piToolOperation({ toolName: adapterToolName, input, owner }),
    rewriteShell,
    executedCommand,
  };
}

/**
 * The shell rewriter extensions/guard.ts gives the engine: Core's real
 * ripgrep injection, written into the live input. Unverified here: that Pi
 * then executes that input; integrationTests/guard.test.ts drives Pi.
 */
function piRipgrepRewriter({
  input,
}: {
  readonly input: { command: string };
}): CallAdapter["rewriteShell"] {
  return ({ pathState, command: shellCommand, cwd, protectedPathRules }) => {
    const injected = injectRipgrepProtectedPathGlobs({
      pathState,
      command: shellCommand,
      cwd,
      startupCwd: cwd,
      protectedPathRules,
    });
    if ("reason" in injected) return injected.reason;
    input.command = injected.command;
    return undefined;
  };
}

/**
 * One Bash tool call through engine.evaluateCall. Unverified here: Pi's
 * search and shell rewriters (a no-op unless the test supplies one), its
 * tool-ownership check, and the live input it executes;
 * integrationTests/guard.test.ts drives those through Pi.
 */
function evaluateBash({
  engine,
  approver,
  callSurface,
  rewriteShell = () => undefined,
}: {
  readonly engine: SessionEngine<PreparedSandbox>;
  readonly approver: Approver;
  readonly callSurface: SessionSurface;
  readonly rewriteShell?: CallAdapter["rewriteShell"];
}) {
  const input = { command };
  return engine.evaluateCall({
    toolName,
    recordDecision: discardDecision,
    callId,
    surface: callSurface,
    approver,
    input,
    resetInput: () => undefined,
    adapter: callAdapter({
      toolName,
      input,
      owner: "guard",
      rewriteShell,
      executedCommand: () => command,
    }),
  });
}

/**
 * Test double for the TUI approver: it answers each ASK from a script and
 * records what was asked. Unverified: that Pi's real approver gives the same
 * answers; integrationTests/guard.test.ts drives that one.
 */
function scriptedApprover({
  answer,
}: {
  readonly answer: (request: AskRequest) => Promise<Approval>;
}) {
  const asked: AskRequest[] = [];
  const approver: Approver = {
    openOperation: () => ({
      interactive: true,
      ask: (request) => {
        asked.push(request);
        return answer(request);
      },
      close: () => undefined,
    }),
  };
  return { approver, asked };
}

describe("session engine without Pi", () => {
  it("allows an ASK approved once and asks again for the next call", async () => {
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    expect(
      await evaluateBash({ engine, approver, callSurface: surface() }),
    ).toEqual({ block: false });
    expect(asked).toHaveLength(1);
    expect(
      await evaluateBash({ engine, approver, callSurface: surface() }),
    ).toEqual({ block: false });
    expect(asked).toHaveLength(2);
  });

  it("blocks a declined ASK with the permission-block prefix and reason", async () => {
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: false }),
    });

    const result = await evaluateBash({
      engine,
      approver,
      callSurface: surface(),
    });

    expect(asked).toHaveLength(1);
    expect(result).toEqual({
      block: true,
      reason: `${PERMISSION_BLOCK_PREFIX}${gateBlockReasons.commandNotApproved({ command })}`,
    });
  });

  it("rejects the call and closes the operation once when an ASK is aborted", async () => {
    const { engine } = startEngine();
    const aborted = new Error("The user aborted the prompt");
    let closes = 0;
    const operationApprover: OperationApprover = {
      interactive: true,
      ask: () => Promise.reject(aborted),
      close: () => {
        closes += 1;
      },
    };
    const approver: Approver = { openOperation: () => operationApprover };

    await expect(
      evaluateBash({ engine, approver, callSurface: surface() }),
    ).rejects.toBe(aborted);
    expect(closes).toBe(1);
  });

  it("allows the same call without asking once its rule is saved to the profile", async () => {
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: async ({ save }) => {
        if (save?.kind !== "bash")
          throw new Error("Expected a Bash save offer");
        const saved = await engine.ruleSaving.saveDecisions({
          surface: surface(),
          drafts: save.commands.map(({ pattern }) => ({
            draft: { kind: "bash", pattern, replacePattern: pattern },
            decision: "allow",
          })),
        });
        return saved
          ? { approved: true, profileUpdated: true, savedDecision: "allow" }
          : { approved: false };
      },
    });

    expect(
      await evaluateBash({ engine, approver, callSurface: surface() }),
    ).toEqual({ block: false });
    expect(asked).toHaveLength(1);
    expect(
      await evaluateBash({ engine, approver, callSurface: surface() }),
    ).toEqual({ block: false });
    expect(asked).toHaveLength(1);

    // A new session reads the rule back from the profile store on disk.
    const next = startEngine();
    expect(
      await evaluateBash({
        engine: next.engine,
        approver,
        callSurface: surface(),
      }),
    ).toEqual({ block: false });
    expect(asked).toHaveLength(1);
  });

  it("refuses a tool input that carries an own __proto__ key without opening the approver", async () => {
    const { engine } = startEngine();
    // Opening would reject the call, so a resolved block proves it never opened.
    const approver: Approver = {
      openOperation: () => {
        throw new Error("The approver must not open for a refused input");
      },
    };
    const input: unknown = JSON.parse('{"command":"true","__proto__":{}}');
    const unreachable = () => {
      throw new Error("A refused input must not reach dispatch");
    };

    const result = await engine.evaluateCall({
      toolName,
      recordDecision: discardDecision,
      callId,
      surface: surface(),
      approver,
      input,
      resetInput: unreachable,
      adapter: {
        operation: unreachable,
        rewriteShell: unreachable,
        executedCommand: unreachable,
      },
    });

    expect(result).toEqual({
      block: true,
      reason: `${PERMISSION_BLOCK_PREFIX}${gateBlockReasons.protoKeyInInput}`,
    });
  });
});

describe("session engine shell calls and the sandbox", () => {
  it("warns an interactive user that the sandbox is unavailable, then asks as usual", async () => {
    writeProfileConfig({ sandbox: { network: "deny", onUnavailable: "warn" } });
    installUnavailableBackend();
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });
    const { surface: callSurface, notices } = recordingSurface({
      interactive: true,
    });

    const verdict = await evaluateBash({ engine, approver, callSurface });

    expect(notices).toEqual([
      { level: "warning", message: await unavailableReason({ engine }) },
    ]);
    expect(asked).toHaveLength(1);
    expect(verdict).toEqual({ block: false });
  });

  it("does not notify a non-interactive surface that the sandbox is unavailable", async () => {
    writeProfileConfig({ sandbox: { network: "deny", onUnavailable: "warn" } });
    installUnavailableBackend();
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });
    const { surface: callSurface, notices } = recordingSurface({
      interactive: false,
    });

    const verdict = await evaluateBash({ engine, approver, callSurface });

    expect(notices).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(verdict).toEqual({ block: false });
  });

  it("blocks without asking when the profile requires a sandbox that is unavailable", async () => {
    writeProfileConfig({
      sandbox: { network: "deny", onUnavailable: "block" },
    });
    installUnavailableBackend();
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });
    const { surface: callSurface } = recordingSurface({ interactive: true });

    const verdict = await evaluateBash({ engine, approver, callSurface });

    expect(asked).toEqual([]);
    expect(verdict).toEqual({
      block: true,
      reason: `${PERMISSION_BLOCK_PREFIX}${sandboxUnavailableReason({ reason: await unavailableReason({ engine }) })}`,
    });
  });

  it("blocks without asking when an active sandbox's shell executor is not the guard's", async () => {
    writeProfileConfig({
      sandbox: { network: "deny", onUnavailable: "block" },
    });
    const { engine } = startEngine({ shellExecutorOwned: false });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });
    const { surface: callSurface } = recordingSurface({ interactive: true });

    const verdict = await evaluateBash({ engine, approver, callSurface });

    expect(asked).toEqual([]);
    expect(verdict).toEqual({
      block: true,
      reason: `${PERMISSION_BLOCK_PREFIX}${gateBlockReasons.shellExecutorNotOwned}`,
    });
  });
});

describe("session engine shutdown", () => {
  it("clears both status slots and the sandbox caches on shutdown", async () => {
    writeProfileConfig({
      sandbox: { network: "deny", onUnavailable: "block" },
    });
    const prepared: Parameters<typeof recordingSandboxBackend>[0]["prepared"] =
      [];
    setSandboxBackendForTesting(recordingSandboxBackend({ prepared }));
    const { engine } = startEngine();
    const { surface: shutdownSurface, statuses } = recordingSurface({
      interactive: true,
    });
    await engine.resolveActiveSandbox({ cwd: runtime.sessionRoot });
    await engine.resolveActiveSandbox({ cwd: runtime.sessionRoot });
    expect(prepared).toHaveLength(1);

    await engine.shutdown({ surface: shutdownSurface });

    expect(statuses).toEqual([
      { slot: "sandbox", text: undefined },
      { slot: "permissions", text: undefined },
    ]);
    // A cleared cache prepares the sandbox again on the next resolve.
    await engine.resolveActiveSandbox({ cwd: runtime.sessionRoot });
    expect(prepared).toHaveLength(2);
  });

  it("waits for the sandbox caches to clear", async () => {
    // Test double: the port's clear waits on a gate the test opens, then
    // runs the real clear. The real lifecycle lock makes the next resolve
    // wait anyway, so only gating the clear can show a missing await.
    const gate: { open?: () => void } = {};
    const opened = new Promise<void>((resolve) => {
      gate.open = resolve;
    });
    const { engine } = startEngine({
      sandbox: {
        ...sandboxPort,
        clearCaches: async () => {
          await opened;
          await clearSandboxCaches();
        },
      },
    });
    const { surface: shutdownSurface, statuses } = recordingSurface({
      interactive: true,
    });
    const progress = { settled: false };

    const shutdown = engine.shutdown({ surface: shutdownSurface }).then(() => {
      progress.settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));

    // The statuses clear first; the shutdown then waits for the caches.
    expect(statuses).toEqual([
      { slot: "sandbox", text: undefined },
      { slot: "permissions", text: undefined },
    ]);
    expect(progress.settled).toBe(false);
    gate.open?.();
    await shutdown;
    expect(progress.settled).toBe(true);
  });
});

/** A user profile besides the fixture's default one. */
const secondProfile = {
  description: "A second profile.",
  extends: ["builtin:default"],
  sandbox: false,
} satisfies ProfileConfigProfile;

describe("session engine start", () => {
  const startupProfileName = "requested";

  /** Two profiles, and a startup request Pi publishes only after load. */
  function startWithRequest({ requested }: { readonly requested: string }) {
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [startupProfileName]: secondProfile },
    });
    const request: { profile?: string } = {};
    const { engine } = startEngine({
      readStartupProfileRequest: () => request.profile,
    });
    request.profile = requested;
    return { engine, ...recordingSurface({ interactive: true }) };
  }

  it("adopts the startup-profile request on a startup session and records it in the history", async () => {
    const {
      engine,
      surface: startSurface,
      appended,
    } = startWithRequest({
      requested: startupProfileName,
    });
    expect(engine.view.activeProfile).toBe(profileName);
    // Only the clock is faked, so the history entry's timestamp is exact.
    const now = Date.UTC(2026, 0, 1);
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
      await engine.start({ surface: startSurface, reason: "startup" });
    } finally {
      vi.useRealTimers();
    }

    expect(engine.view.activeProfile).toBe(startupProfileName);
    expect(appended).toEqual([
      {
        type: profileEntryType,
        data: { profile: startupProfileName, timestamp: now },
      },
    ]);
  });

  it("leaves the active profile alone on a reload", async () => {
    const {
      engine,
      surface: startSurface,
      appended,
    } = startWithRequest({
      requested: startupProfileName,
    });

    await engine.start({ surface: startSurface, reason: "reload" });

    expect(engine.view.activeProfile).toBe(profileName);
    expect(appended).toEqual([]);
  });

  it("rejects and marks invalid-permissions on an unknown startup profile", async () => {
    const unknownProfile = "missing";
    const {
      engine,
      surface: startSurface,
      statuses,
      appended,
    } = startWithRequest({ requested: unknownProfile });

    await expect(
      engine.start({ surface: startSurface, reason: "startup" }),
    ).rejects.toThrow(
      startupProfileErrors.unknown({ profile: unknownProfile }),
    );

    expect(
      statuses.filter((status) => status.slot === "permissions").at(-1),
    ).toEqual({ slot: "permissions", text: "invalid-permissions" });
    // The refused request is not recorded as the session's profile.
    expect(appended).toEqual([]);
  });
});

describe("session engine view", () => {
  const otherProfileName = "other";

  beforeEach(() => {
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [otherProfileName]: secondProfile },
    });
  });

  it("view reflects the profile the engine activated", async () => {
    const { engine } = startEngine();
    const { view } = engine;
    expect(view.activeProfile).toBe(profileName);

    await engine.activateProfile({
      profile: otherProfileName,
      surface: surface(),
    });

    // The same object, read again: live, not a snapshot.
    expect(view.activeProfile).toBe(otherProfileName);
  });

  it("cannot be written through", () => {
    const { view } = startEngine().engine;
    expect(() => {
      // @ts-expect-error -- the view is read-only; only the engine writes.
      view.activeProfile = otherProfileName;
    }).toThrow(TypeError);
    expect(view.activeProfile).toBe(profileName);
  });
});

describe("session engine profile activation", () => {
  it("rejects a profile the configuration does not define and keeps the active one", async () => {
    const unknownProfile = "undefined-profile";
    const published: Parameters<SessionHost["publishActiveProfile"]>[0][] = [];
    const { engine } = startEngine({
      hostOverrides: {
        publishActiveProfile: (publish) => {
          published.push(publish);
        },
      },
    });
    // Loading the engine already published its first profile.
    const publishedBefore = [...published];
    const recording = recordingSurface({ interactive: true });

    await expect(
      engine.activateProfile({
        profile: unknownProfile,
        surface: recording.surface,
      }),
    ).rejects.toThrow(
      profileActivationErrors.undefinedProfile({ profile: unknownProfile }),
    );
    expect(engine.view.activeProfile).toBe(profileName);
    expect(published).toEqual(publishedBefore);
    expect(recording.statuses).toEqual([]);
    expect(recording.appended).toEqual([]);
    expect(recording.notices).toEqual([]);
  });

  // The host's choice: Pi keeps what the user picked; a daemon root follows
  // the store.
  const chosen = "chosen";
  it.each<{ policy: SourceChangePolicy; expected: string }>([
    { policy: "keep-active", expected: chosen },
    { policy: "re-select", expected: profileName },
  ])(
    "with $policy, an edited source that still defines the active profile leaves $expected active",
    async ({ policy, expected }) => {
      const chosenProfile = {
        description: "Chosen by hand; not the default.",
        extends: ["builtin:default"],
      } satisfies ProfileConfigProfile;
      writeProfileConfig({
        sandbox: false,
        extraProfiles: { [chosen]: chosenProfile },
      });
      const { engine } = startEngine({ onSourceChange: policy });
      await engine.activateProfile({ profile: chosen, surface: surface() });
      expect(engine.view.activeProfile).toBe(chosen);

      writeProfileConfig({
        sandbox: false,
        extraProfiles: {
          [chosen]: { ...chosenProfile, description: "Edited." },
        },
      });
      expect(
        await engine.refreshOrPreserveConfiguration({ surface: surface() }),
      ).toBe(true);

      expect(engine.view.activeProfile).toBe(expected);
    },
  );

  it("reports the configuration error for a worker's human selection while the configuration is broken", async () => {
    const published: Parameters<SessionHost["publishActiveProfile"]>[0][] = [];
    const { engine } = startEngine({
      subagentProfile: profileName,
      hostOverrides: {
        publishActiveProfile: (publish) => {
          published.push(publish);
        },
      },
    });
    fs.writeFileSync(configPath, "{ not json");
    expect(
      await engine.refreshOrPreserveConfiguration({ surface: surface() }),
    ).toBe(false);
    const errorReason = engine.configurationErrorReason();
    if (!errorReason) throw new Error("The broken configuration was adopted");
    const activeOnFailure = engine.view.activeProfile;
    const publishedBefore = [...published];
    const recording = recordingSurface({ interactive: true });

    // The fallback catalog does not define the user's profile, so a name
    // check ahead of the configuration check would report that instead.
    await expect(
      engine.activateProfile({
        profile: profileName,
        surface: recording.surface,
        humanSelection: true,
      }),
    ).rejects.toThrow(errorReason);
    expect(engine.view.activeProfile).toBe(activeOnFailure);
    expect(published).toEqual(publishedBefore);
    expect(recording.statuses).toEqual([]);
    expect(recording.appended).toEqual([]);
    expect(recording.notices).toEqual([]);
  });
});

/**
 * Test double: the real sandbox port, except that it can hold one resolve
 * open before running the real one. A real probe cannot be held open on
 * demand, and the hold is what lets the active profile change while a call
 * or the prompt flow waits on the resolve.
 */
function holdingSandboxPort() {
  let armed = false;
  // Replaced synchronously by holdNext before any armed resolve can run.
  let reach = () => undefined;
  const notHeld = (): void => {
    throw new Error("No sandbox resolve is being held");
  };
  let release = notHeld;
  return {
    port: {
      ...sandboxPort,
      resolve: async (inputs) => {
        if (armed) {
          armed = false;
          reach();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return await resolveSandbox(inputs);
      },
    } satisfies SandboxPort<PreparedSandbox>,
    /** Holds the next resolve open; settles once that resolve is held. */
    holdNext: () => {
      armed = true;
      return new Promise<void>((resolve) => {
        reach = () => {
          resolve();
          return undefined;
        };
      });
    },
    /** Releases the held resolve; a second release without a hold throws. */
    release: () => {
      const held = release;
      release = notHeld;
      held();
    },
  };
}

const customToolName = "fixture_tool";

/**
 * A custom-tool call no rule names, so implicit ASK decides it. The adapter
 * maps it with Pi's real piToolOperation, as a tool Guard does not own.
 */
function evaluateCustomTool({
  engine,
  approver,
}: {
  readonly engine: SessionEngine<PreparedSandbox>;
  readonly approver: Approver;
}) {
  const input = {};
  return engine.evaluateCall({
    toolName: customToolName,
    recordDecision: discardDecision,
    callId,
    surface: surface(),
    approver,
    input,
    resetInput: () => undefined,
    adapter: callAdapter({ toolName: customToolName, input, owner: "other" }),
  });
}

describe("session engine implicit ASK", () => {
  const denyingProfileName = "denying";
  /** A profile whose implicit ASKs resolve to deny. */
  const denyingProfile = {
    ...secondProfile,
    transforms: ["transform:deny-asks"],
  } satisfies ProfileConfigProfile;

  /**
   * A command the shell parser cannot classify completely. Its segment is
   * allowed by rule (allowedGitStatus), so only the parse error is left: a
   * synthesized ASK no rule can author, which implicit ASK decides.
   */
  const unparseableCommand = "git status 'unterminated";
  const allowedGitStatus = {
    bash: [{ pattern: "git status *", decision: "allow" }],
  } satisfies ProfileConfigProfile["tools"];

  function evaluateUnparseableShell({
    engine,
    approver,
  }: {
    readonly engine: SessionEngine<PreparedSandbox>;
    readonly approver: Approver;
  }) {
    return engine.evaluateCall({
      toolName,
      recordDecision: discardDecision,
      callId,
      surface: surface(),
      approver,
      input: { command: unparseableCommand },
      resetInput: () => undefined,
      adapter: {
        operation: () => ({ kind: "shell", command: unparseableCommand }),
        rewriteShell: () => undefined,
        executedCommand: () => unparseableCommand,
      },
    });
  }

  it("resolves a custom tool by the active profile's implicit-ASK decision", async () => {
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [denyingProfileName]: denyingProfile },
    });
    const { engine } = startEngine();
    await engine.activateProfile({
      profile: denyingProfileName,
      surface: surface(),
    });
    const { approver, asked } = scriptedApprover({
      answer: () =>
        Promise.reject(new Error("A denied implicit ASK must not ask")),
    });

    const verdict = await evaluateCustomTool({ engine, approver });

    expect(verdict).toEqual({
      block: true,
      reason: `${PERMISSION_BLOCK_PREFIX}${denialReasons.customToolImplicitAskDenied({ toolName: customToolName })}`,
    });
    expect(asked).toEqual([]);
  });

  it("decides a shell call by the implicit-ASK decision read before the sandbox resolved", async () => {
    const askingProfileName = "asking";
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [denyingProfileName]: { ...denyingProfile, tools: allowedGitStatus },
        [askingProfileName]: { ...secondProfile, tools: allowedGitStatus },
      },
    });
    const sandbox = holdingSandboxPort();
    const { engine } = startEngine({ sandbox: sandbox.port });
    await engine.activateProfile({
      profile: denyingProfileName,
      surface: surface(),
    });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: false }),
    });

    const held = sandbox.holdNext();
    const verdict = evaluateUnparseableShell({ engine, approver });
    await held;
    await engine.activateProfile({
      profile: askingProfileName,
      surface: surface(),
    });
    sandbox.release();

    expect(engine.view.activeProfile).toBe(askingProfileName);
    expect(await verdict).toEqual({
      block: true,
      reason: `${PERMISSION_BLOCK_PREFIX}${denialReasons.bashParseErrorImplicitAskDenied}`,
    });
    expect(asked).toEqual([]);

    // Control: under the asking profile the same command asks, so the deny
    // above came from implicit ASK and not from a rule the transform rewrote.
    await evaluateUnparseableShell({ engine, approver });
    expect(asked).toHaveLength(1);
  });
});

describe("session engine prompt section", () => {
  it("names the profile active before the sandbox resolved in the prompt header", async () => {
    const promptedProfileName = "prompted";
    const otherProfileName = "other";
    const promptText = "The prompted profile's own instructions.";
    const promptFile = path.join(root, "prompted.md");
    fs.writeFileSync(promptFile, promptText);
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [promptedProfileName]: { ...secondProfile, promptFile },
        [otherProfileName]: secondProfile,
      },
    });
    const sandbox = holdingSandboxPort();
    const { engine } = startEngine({ sandbox: sandbox.port });
    await engine.activateProfile({
      profile: promptedProfileName,
      surface: surface(),
    });

    const held = sandbox.holdNext();
    const section = engine.promptSection({ surface: surface() });
    await held;
    await engine.activateProfile({
      profile: otherProfileName,
      surface: surface(),
    });
    sandbox.release();

    expect(engine.view.activeProfile).toBe(otherProfileName);
    expect(await section).toBe(
      [
        guardPromptLines.activeProfile({ profile: promptedProfileName }),
        guardPromptLines.searchTool,
        guardPromptLines.sandboxDisabled,
        promptText,
      ].join("\n\n"),
    );
  });

  // D-a: the prompt-file error names the profile whose file it read.
  it("names the profile active before the sandbox resolved in a prompt-file error", async () => {
    const promptedProfileName = "prompted";
    const otherProfileName = "other";
    const promptFile = path.join(root, "prompted.md");
    fs.writeFileSync(promptFile, "The prompted profile's own instructions.");
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [promptedProfileName]: { ...secondProfile, promptFile },
        [otherProfileName]: secondProfile,
      },
    });
    const sandbox = holdingSandboxPort();
    const { engine } = startEngine({ sandbox: sandbox.port });
    await engine.activateProfile({
      profile: promptedProfileName,
      surface: surface(),
    });

    const held = sandbox.holdNext();
    const section = engine.promptSection({ surface: surface() });
    await held;
    await engine.activateProfile({
      profile: otherProfileName,
      surface: surface(),
    });
    // The section reads the file after the resolve; removing it makes that
    // read fail, so the error's label is what the section shows.
    fs.rmSync(promptFile);
    sandbox.release();

    expect(engine.view.activeProfile).toBe(otherProfileName);
    await expect(section).rejects.toThrow(
      `Profile '${promptedProfileName}' prompt file`,
    );
  });

  it("takes a user's prompt file from the host's reader, never from the declared path, when the host has one", async () => {
    const promptFile = path.join(root, "prompted.md");
    fs.writeFileSync(promptFile, "The text at the declared path.");
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { prompted: { ...secondProfile, promptFile } },
    });
    const asked: unknown[] = [];
    const { engine } = startEngine({
      readStartupProfileRequest: () => "prompted",
      readPromptFile: (input) => {
        asked.push(input);
        return "The host's reviewed text.\n";
      },
    });

    const section = await engine.promptSection({ surface: surface() });

    expect(asked).toEqual([
      {
        profile: "prompted",
        declaredPath: promptFile,
        sourceRevision: engine.view.profileConfigRevision,
      },
    ]);
    expect(section?.split("\n\n").at(-1)).toBe("The host's reviewed text.");
  });

  it.each<{
    readonly outcome: string;
    readonly rewrite: () => void;
    readonly refreshed: boolean;
  }>([
    {
      outcome: "changes",
      rewrite: () => fs.appendFileSync(configPath, "\n"),
      refreshed: true,
    },
    {
      outcome: "fails",
      rewrite: () => fs.writeFileSync(configPath, "{"),
      refreshed: false,
    },
  ])(
    "asks the host's reader for the prompt file of the source whose policy it composes, when a refresh $outcome during the sandbox resolve",
    async ({ rewrite, refreshed }) => {
      const promptFile = path.join(root, "prompted.md");
      writeProfileConfig({
        sandbox: false,
        extraProfiles: { prompted: { ...secondProfile, promptFile } },
      });
      const sourceRevision = profileSourceRevision({
        source: fs.readFileSync(configPath, "utf8"),
      });
      const asked: unknown[] = [];
      const sandbox = holdingSandboxPort();
      const { engine } = startEngine({
        sandbox: sandbox.port,
        readStartupProfileRequest: () => "prompted",
        readPromptFile: (input) => {
          asked.push(input);
          return "The host's reviewed text.";
        },
      });

      const held = sandbox.holdNext();
      const section = engine.promptSection({ surface: surface() });
      await held;
      rewrite();
      expect(
        await engine.refreshOrPreserveConfiguration({ surface: surface() }),
      ).toBe(refreshed);
      expect(engine.view.profileConfigRevision).not.toBe(sourceRevision);
      sandbox.release();
      await section;

      expect(asked).toEqual([
        { profile: "prompted", declaredPath: promptFile, sourceRevision },
      ]);
    },
  );

  it("still reads a prompt file shipped with the package itself when the host has a reader", async () => {
    const shipped = "The shipped instructions.";
    const { profile, shippedPath } = shippedPromptFile({ runtime });
    fs.mkdirSync(path.dirname(path.join(root, shippedPath)));
    fs.writeFileSync(path.join(root, shippedPath), shipped);
    const { engine } = startEngine({
      readStartupProfileRequest: () => profile,
      readPromptFile: () => {
        throw new Error("A shipped prompt file is not the host's to read");
      },
    });

    expect(await engine.promptSection({ surface: surface() })).toContain(
      shipped,
    );
  });

  it("fails, reporting nothing, on an error before the prompt file is read, even for a host told of unavailable prompt files", async () => {
    const failure = new Error("The sandbox port failed");
    const reported: unknown[] = [];
    const { engine } = startEngine({
      sandbox: { ...sandboxPort, resolve: () => Promise.reject(failure) },
      onPromptFileFailure: {
        kind: "say-unavailable",
        report: ({ error }) => {
          reported.push(error);
        },
      },
    });

    await expect(engine.promptSection({ surface: surface() })).rejects.toBe(
      failure,
    );
    expect(reported).toEqual([]);
  });
});

describe("session engine path and custom-tool verdicts", () => {
  const privateFile = "private.txt";

  /** One Pi-native file-tool call, mapped by Pi's real piToolOperation. */
  function evaluatePathTool({
    engine,
    approver,
    pathToolName,
    filePath,
  }: {
    readonly engine: SessionEngine<PreparedSandbox>;
    readonly approver: Approver;
    readonly pathToolName: "read" | "write";
    readonly filePath: string;
  }) {
    const input = { path: filePath, content: "" };
    return engine.evaluateCall({
      toolName: pathToolName,
      recordDecision: discardDecision,
      callId,
      surface: surface(),
      approver,
      input,
      resetInput: () => undefined,
      adapter: callAdapter({ toolName: pathToolName, input, owner: "guard" }),
    });
  }

  it("asks for a read the profile marks ASK and allows it once approved", async () => {
    const readingProfileName = "reading";
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [readingProfileName]: {
          ...secondProfile,
          readPaths: [
            { pattern: privateFile, decision: "ask", contexts: ["read"] },
          ],
        },
      },
    });
    const { engine } = startEngine();
    await engine.activateProfile({
      profile: readingProfileName,
      surface: surface(),
    });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    const verdict = await evaluatePathTool({
      engine,
      approver,
      pathToolName: "read",
      filePath: privateFile,
    });

    expect(asked.map(({ kind }) => kind)).toEqual(["read"]);
    expect(verdict).toEqual({ block: false });
  });

  it("blocks a write to a guard path regardless of approval", async () => {
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    const [guardPath] = runtime.guardPaths;
    if (guardPath === undefined)
      throw new Error("The fixture has a guard path");
    const filePath = path.join(guardPath, "state.json");

    const verdict = await evaluatePathTool({
      engine,
      approver,
      pathToolName: "write",
      filePath,
    });

    expect(asked).toEqual([]);
    if (!verdict.block) throw new Error("Expected the write to be blocked");
    // The policy guidance appended after the denial is messages.ts's wording.
    const denial = `${PERMISSION_BLOCK_PREFIX}${denialReasons.pathPolicy({ toolName: "write", displayedPath: filePath })}\n\n`;
    expect(verdict.reason.slice(0, denial.length)).toBe(denial);
  });

  it("denies a Guard path to a profile that allows it in every rule section", async () => {
    const allowingProfileName = "allowing";
    const [guardPath] = runtime.guardPaths;
    if (guardPath === undefined)
      throw new Error("The fixture has a guard path");
    const guardGlob = path.join(guardPath, "**");
    const filePath = path.join(guardPath, "state.json");
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [allowingProfileName]: {
          description: "Allows the Guard path everywhere; extends no built-in.",
          tools: { bash: [{ pattern: "*", decision: "allow" }] },
          readPaths: [{ pattern: guardGlob, decision: "allow" }],
          writePaths: [{ pattern: guardGlob, decision: "allow" }],
          // More specific than the floor's deny, so it would out-rank it.
          protectedPathRules: [{ pattern: filePath, decision: "allow" }],
        },
      },
    });
    const { engine } = startEngine();
    await engine.activateProfile({
      profile: allowingProfileName,
      surface: surface(),
    });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });
    const shellInput = { command: `cat '${filePath}'` };

    const verdicts = [
      await evaluatePathTool({
        engine,
        approver,
        pathToolName: "write",
        filePath,
      }),
      await evaluatePathTool({
        engine,
        approver,
        pathToolName: "read",
        filePath,
      }),
      await engine.evaluateCall({
        toolName,
        recordDecision: discardDecision,
        callId,
        surface: surface(),
        approver,
        input: shellInput,
        resetInput: () => undefined,
        adapter: callAdapter({
          toolName,
          input: shellInput,
          owner: "guard",
          rewriteShell: () => undefined,
          executedCommand: () => shellInput.command,
        }),
      }),
    ];

    expect(asked).toEqual([]);
    expect(verdicts.map(({ block }) => block)).toEqual([true, true, true]);
  });

  // D23 "never allow": a custom profile that extends no built-in has no
  // protected rules of its own, so the engine's adoption floor supplies the
  // deny. Decided through the engine, the public adoption path.
  const bareName = "bare";
  /** Allows everything, has no protected rules and extends no built-in. */
  const bareProfile = {
    description: "Allows everything; extends no built-in.",
    sandbox: false,
    tools: {},
    readPaths: [{ pattern: "**", decision: "allow" }],
    writePaths: [{ pattern: "**", decision: "allow" }],
  } satisfies ProfileConfigProfile;

  it("protects the state tree for a profile that extends no built-in", async () => {
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [bareName]: bareProfile },
    });
    const { engine } = startEngine();
    await engine.activateProfile({ profile: bareName, surface: surface() });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });
    const [guardPath] = runtime.guardPaths;
    if (guardPath === undefined)
      throw new Error("The fixture has a guard path");

    const verdict = await evaluatePathTool({
      engine,
      approver,
      pathToolName: "write",
      filePath: path.join(guardPath, "state", "x.json"),
    });

    expect(asked).toEqual([]);
    expect(verdict.block).toBe(true);
  });

  // The adoption floor's rules reach ripgrep too: Pi's rewriter excludes a
  // Guard root under a search path even when the profile names none.
  it("excludes a Guard root from a ripgrep search for a profile that extends no built-in", async () => {
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [bareName]: bareProfile },
    });
    const { engine } = startEngine();
    await engine.activateProfile({ profile: bareName, surface: surface() });
    const { approver } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });
    const [guardPath] = runtime.guardPaths;
    if (guardPath === undefined)
      throw new Error("The fixture has a guard path");
    const searchCommand = `rg x '${path.dirname(guardPath)}'`;
    const input = { command: searchCommand };

    const verdict = await engine.evaluateCall({
      toolName,
      recordDecision: discardDecision,
      callId,
      surface: surface(),
      approver,
      input,
      resetInput: () => undefined,
      adapter: callAdapter({
        toolName,
        input,
        owner: "guard",
        rewriteShell: piRipgrepRewriter({ input }),
        executedCommand: () => input.command,
      }),
    });

    expect(verdict.block).toBe(false);
    const [searched, ...exclusions] = input.command.split(" --iglob ");
    expect(searched).toBe(searchCommand);
    expect(exclusions).toContainEqual(
      expect.stringMatching(
        new RegExp(`^'!.*/${path.basename(guardPath)}/\\*\\*'$`),
      ),
    );
  });

  /**
   * A client's own agent directory (P-1), with credentials and a skill, and
   * the session's runtime inputs reporting it. Call before startEngine.
   */
  function reportAgentDir() {
    const reported = path.join(root, "reported-agent");
    fs.mkdirSync(path.join(reported, "skills", "demo"), { recursive: true });
    fs.writeFileSync(path.join(reported, "auth.json"), "{}");
    fs.writeFileSync(path.join(reported, "skills", "demo", "SKILL.md"), "");
    runtime = parseRuntimeInputs({
      unverifiedInputs: { ...runtime, reportedAgentDirs: [reported] },
    });
    return { reported };
  }

  it("denies a reported agent directory's credentials for a profile that extends no built-in", async () => {
    const { reported } = reportAgentDir();
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [bareName]: bareProfile },
    });
    const { engine } = startEngine();
    await engine.activateProfile({ profile: bareName, surface: surface() });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    const verdict = await evaluatePathTool({
      engine,
      approver,
      pathToolName: "read",
      filePath: path.join(reported, "auth.json"),
    });

    expect(asked).toEqual([]);
    expect(verdict.block).toBe(true);
  });

  /**
   * Protected allows that spell a credential file another way than the
   * floor's own deny, each of which out-ranks or ties with it (F11).
   */
  const credentialAllowPatterns = {
    "a wildcard after the file name": ({ file }) => `${file}*`,
    "a path relative to the session root": ({ file }) =>
      path.relative(runtime.sessionRoot, file),
    "an unanchored suffix": ({ file }) =>
      `**/${path.basename(path.dirname(file))}/auth.json`,
  } satisfies Record<string, (argument: { file: string }) => string>;

  // The credential floor is absolute: no allow, however spelled, opens a
  // reported agent directory's or the agent directory's credentials, and
  // the profile still loads.
  it.each(
    Object.entries(credentialAllowPatterns).flatMap(([label, pattern]) =>
      ["reported", "agent"].map((directory) => ({ label, pattern, directory })),
    ),
  )(
    "denies the $directory directory's credentials to $label",
    async ({ pattern, directory }) => {
      const { reported } = reportAgentDir();
      const file = path.join(
        directory === "reported" ? reported : runtime.agentDir,
        "auth.json",
      );
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{}");
      const credentials = pattern({ file });
      writeProfileConfig({
        sandbox: false,
        extraProfiles: {
          [bareName]: {
            ...bareProfile,
            protectedPathRules: [{ pattern: credentials, decision: "allow" }],
          },
        },
      });
      const { engine } = startEngine();
      await engine.activateProfile({ profile: bareName, surface: surface() });
      const { approver, asked } = scriptedApprover({
        answer: () => Promise.resolve({ approved: false }),
      });

      const verdict = await evaluatePathTool({
        engine,
        approver,
        pathToolName: "read",
        filePath: file,
      });

      expect(asked).toEqual([]);
      expect(verdict.block && verdict.reason).toContain(credentialGuidance);
    },
  );

  // Deny-only: reporting a directory must not trust its resources the way
  // the catalog trusts the agent directory's skills, and the agent
  // directory's own credentials stay denied.
  it("grants no reads under a reported agent directory and keeps the agent directory's denies", async () => {
    const { reported } = reportAgentDir();
    const agentSkill = path.join(runtime.agentDir, "skills", "demo");
    fs.mkdirSync(agentSkill, { recursive: true });
    fs.writeFileSync(path.join(agentSkill, "SKILL.md"), "");
    fs.writeFileSync(path.join(runtime.agentDir, "auth.json"), "{}");
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: false }),
    });
    const read = ({ filePath }: { readonly filePath: string }) =>
      evaluatePathTool({ engine, approver, pathToolName: "read", filePath });

    const agentSkillRead = await read({
      filePath: path.join(agentSkill, "SKILL.md"),
    });
    const credentialsRead = await read({
      filePath: path.join(runtime.agentDir, "auth.json"),
    });
    expect(asked).toEqual([]);
    const reportedSkillRead = await read({
      filePath: path.join(reported, "skills", "demo", "SKILL.md"),
    });

    expect(agentSkillRead).toEqual({ block: false });
    expect(credentialsRead.block).toBe(true);
    expect(asked).toHaveLength(1);
    expect(reportedSkillRead.block).toBe(true);
  });

  /**
   * Protected allows that spell a Guard path another way than the floor's
   * own `<root>/**`. The floor decides before any rule is ranked, so none of
   * them can out-rank, tie with or shadow it.
   */
  const reachingAllowPatterns = {
    "a tie with the floor": ({ guardPath }) => `${guardPath}*/**`,
    "a wildcard in the last segment, then literals": ({ guardPath }) =>
      `${guardPath}*/state/x.json`,
    "a path relative to the session root": ({ guardPath }) =>
      `${path.relative(runtime.sessionRoot, guardPath)}/**`,
    "an unanchored suffix": ({ guardPath }) =>
      `**/${guardPath.split(path.sep).slice(-3).join(path.sep)}/state/**`,
  } satisfies Record<string, (argument: { guardPath: string }) => string>;

  /** Each way the gate meets a path: write, read, and a Bash operand. */
  async function guardFileVerdicts({
    engine,
    approver,
    filePath,
  }: {
    readonly engine: SessionEngine<PreparedSandbox>;
    readonly approver: Approver;
    readonly filePath: string;
  }) {
    const shellInput = { command: `cat '${filePath}'` };
    return [
      await evaluatePathTool({
        engine,
        approver,
        pathToolName: "write",
        filePath,
      }),
      await evaluatePathTool({
        engine,
        approver,
        pathToolName: "read",
        filePath,
      }),
      await engine.evaluateCall({
        toolName,
        recordDecision: discardDecision,
        callId,
        surface: surface(),
        approver,
        input: shellInput,
        resetInput: () => undefined,
        adapter: callAdapter({
          toolName,
          input: shellInput,
          owner: "guard",
          rewriteShell: () => undefined,
          executedCommand: () => shellInput.command,
        }),
      }),
    ];
  }

  /** An engine on a profile that allows `allowPattern` as a protected rule. */
  async function engineAllowing({
    allowPattern,
  }: {
    readonly allowPattern: string;
  }) {
    const allowingProfileName = "allowing";
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [allowingProfileName]: {
          description: "Allows a Guard path by pattern; extends no built-in.",
          tools: { bash: [{ pattern: "*", decision: "allow" }] },
          readPaths: [{ pattern: "**", decision: "allow" }],
          writePaths: [{ pattern: "**", decision: "allow" }],
          protectedPathRules: [{ pattern: allowPattern, decision: "allow" }],
        },
      },
    });
    const { engine } = startEngine();
    await engine.activateProfile({
      profile: allowingProfileName,
      surface: surface(),
    });
    return engine;
  }

  it.each(Object.entries(reachingAllowPatterns))(
    "blocks write, read and a Bash operand under a Guard path whatever protected allow reaches it: %s",
    async (_label, allowPatternFor) => {
      const [guardPath] = runtime.guardPaths;
      if (guardPath === undefined)
        throw new Error("The fixture has a guard path");
      const allowPattern = allowPatternFor({ guardPath });
      const engine = await engineAllowing({ allowPattern });
      const { approver, asked } = scriptedApprover({
        answer: () => Promise.resolve({ approved: true }),
      });

      const verdicts = await guardFileVerdicts({
        engine,
        approver,
        filePath: path.join(guardPath, "state", "x.json"),
      });

      expect(asked).toEqual([]);
      expect(verdicts.map(({ block }) => block)).toEqual([true, true, true]);
    },
  );

  it("blocks a link into a Guard path that a protected allow reaches", async () => {
    const [guardPath] = runtime.guardPaths;
    if (guardPath === undefined)
      throw new Error("The fixture has a guard path");
    const stateDirectory = path.join(guardPath, "state");
    fs.mkdirSync(stateDirectory, { recursive: true });
    const link = path.join(runtime.sessionRoot, "link");
    fs.symlinkSync(stateDirectory, link);
    const engine = await engineAllowing({
      allowPattern: reachingAllowPatterns["a tie with the floor"]({
        guardPath,
      }),
    });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    const verdicts = await guardFileVerdicts({
      engine,
      approver,
      filePath: path.join(link, "x.json"),
    });

    expect(asked).toEqual([]);
    expect(verdicts.map(({ block }) => block)).toEqual([true, true, true]);
  });

  // The floor clamps the spelled path as well as the reached one: a link
  // under a Guard root that leads out of it is still that root's path.
  it("blocks a path spelled under a Guard root through a link that leads out of it", async () => {
    const [guardPath] = runtime.guardPaths;
    if (guardPath === undefined)
      throw new Error("The fixture has a guard path");
    const target = path.join(runtime.sessionRoot, "target");
    fs.mkdirSync(target);
    fs.mkdirSync(path.join(guardPath, "state"), { recursive: true });
    const link = path.join(guardPath, "state", "out");
    fs.symlinkSync(target, link);
    const engine = await engineAllowing({
      allowPattern: reachingAllowPatterns["a tie with the floor"]({
        guardPath,
      }),
    });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    const verdicts = await guardFileVerdicts({
      engine,
      approver,
      filePath: path.join(link, "x.json"),
    });

    expect(asked).toEqual([]);
    // The floor's own rule decided: its guidance is in each block reason.
    expect(verdicts.map(({ block }) => block)).toEqual([true, true, true]);
    for (const verdict of verdicts)
      expect(verdict.block && verdict.reason).toContain(guardPathGuidance);
  });

  // A volume that folds case names the Guard path by any casing; elsewhere an
  // upper-cased path is a different file, so the clamp is darwin's.
  it.skipIf(process.platform !== "darwin")(
    "blocks a case-altered spelling of a Guard path that a protected allow reaches",
    async () => {
      const [guardPath] = runtime.guardPaths;
      if (guardPath === undefined)
        throw new Error("The fixture has a guard path");
      const altered = guardPath.toUpperCase();
      const engine = await engineAllowing({
        allowPattern: `**/${path.basename(altered)}/**`,
      });
      const { approver, asked } = scriptedApprover({
        answer: () => Promise.resolve({ approved: true }),
      });

      const verdicts = await guardFileVerdicts({
        engine,
        approver,
        filePath: path.join(altered, "state", "x.json"),
      });

      expect(asked).toEqual([]);
      expect(verdicts.map(({ block }) => block)).toEqual([true, true, true]);
    },
  );

  // APFS folds `ſ` to `s`, so `Application ſupport` is the same directory.
  it.skipIf(process.platform !== "darwin")(
    "blocks a Guard path spelled with a character APFS folds to ASCII",
    async () => {
      const [guardPath] = runtime.guardPaths;
      if (guardPath === undefined)
        throw new Error("The fixture has a guard path");
      const altered = guardPath.replace(/s/gi, "ſ");
      expect(path.basename(altered)).not.toBe(path.basename(guardPath));
      const engine = await engineAllowing({
        allowPattern: `**/${path.basename(altered)}/**`,
      });
      const { approver, asked } = scriptedApprover({
        answer: () => Promise.resolve({ approved: true }),
      });

      const verdicts = await guardFileVerdicts({
        engine,
        approver,
        filePath: path.join(altered, "state", "x.json"),
      });

      expect(asked).toEqual([]);
      expect(verdicts.map(({ block }) => block)).toEqual([true, true, true]);
    },
  );

  /** A permissive profile that, with `waive`, also waives a Guard path. */
  function permissiveProfile({
    waive,
  }: {
    readonly waive: boolean;
  }): ProfileConfigProfile {
    const [guardPath] = runtime.guardPaths;
    if (guardPath === undefined)
      throw new Error("The fixture has a guard path");
    return {
      description: "Allows every read and write; extends no built-in.",
      tools: { bash: [{ pattern: "*", decision: "allow" }] },
      readPaths: [{ pattern: "**", decision: "allow" }],
      writePaths: [{ pattern: "**", decision: "allow" }],
      ...(waive
        ? {
            protectedPathRules: [{ pattern: guardPath, decision: "deny" }],
            sandbox: {
              network: "deny",
              kernelUnenforcedProtectedPaths: [guardPath],
            },
          }
        : {}),
    };
  }

  it("blocks everything when the configuration waives a Guard path at load", async () => {
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { waiving: permissiveProfile({ waive: true }) },
    });
    const { engine } = startEngine();
    const { approver } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    const verdicts = await guardFileVerdicts({
      engine,
      approver,
      filePath: path.join(runtime.sessionRoot, "x.json"),
    });

    expect(engine.configurationErrorReason()).toContain("names a Guard path");
    expect(verdicts.map(({ block }) => block)).toEqual([true, true, true]);
  });

  it("fails a refresh that adds a Guard-path waiver and blocks every write", async () => {
    const permissive = "permissive";
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [permissive]: permissiveProfile({ waive: false }) },
    });
    const { engine } = startEngine();
    await engine.activateProfile({ profile: permissive, surface: surface() });
    const { approver } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });
    const outside = path.join(runtime.sessionRoot, "x.json");
    const before = await guardFileVerdicts({
      engine,
      approver,
      filePath: outside,
    });
    expect(before.map(({ block }) => block)).toEqual([false, false, false]);
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [permissive]: permissiveProfile({ waive: true }) },
    });
    const { surface: session, notices } = recordingSurface({
      interactive: true,
    });

    expect(
      await engine.refreshOrPreserveConfiguration({ surface: session }),
    ).toBe(false);

    expect(notices.map(({ message }) => message)).toEqual([
      expect.stringContaining("names a Guard path"),
    ]);
    const [guardPath] = runtime.guardPaths;
    if (guardPath === undefined)
      throw new Error("The fixture has a guard path");
    for (const filePath of [outside, path.join(guardPath, "state", "x.json")]) {
      const after = await guardFileVerdicts({ engine, approver, filePath });
      expect(after.map(({ block }) => block)).toEqual([true, true, true]);
    }
  });

  it("keeps the adopted policy when a refresh finds the configuration unchanged", async () => {
    const { engine } = startEngine();
    const adopted = engine.view.policyConfig;

    await engine.refreshOrPreserveConfiguration({ surface: surface() });

    expect(engine.view.policyConfig).toBe(adopted);
  });

  it("asks before a custom tool with no rules, without a save offer for a built-in profile", async () => {
    const { engine } = startEngine();
    await engine.activateProfile({
      profile: "builtin:default",
      surface: surface(),
    });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    const verdict = await evaluateCustomTool({ engine, approver });

    expect(asked.map(({ kind, save }) => ({ kind, save }))).toEqual([
      { kind: "custom", save: undefined },
    ]);
    expect(verdict).toEqual({ block: false });
  });

  it("offers to save a custom-tool rule for a user-owned profile", async () => {
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    await evaluateCustomTool({ engine, approver });

    expect(asked.map(({ save }) => save)).toEqual([
      { kind: "custom", toolName: customToolName, input: {} },
    ]);
  });

  // Phase 4 step 4: each session expands `~` under its own home, so two
  // sessions in one process cannot share a home through module state.
  it("expands a ~ rule under each session's own home, not the last one loaded", async () => {
    const homeWriterName = "home-writer";
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [homeWriterName]: {
          ...secondProfile,
          writePaths: [{ pattern: "~/x/**", decision: "allow" }],
        },
      },
    });
    const otherHome = path.join(root, "other-home");
    fs.mkdirSync(otherHome);
    const sessions = [
      { home: runtime.home, sessionRuntime: runtime },
      { home: otherHome, sessionRuntime: { ...runtime, home: otherHome } },
    ].map(({ home, sessionRuntime }) => ({
      home,
      engine: startEngine({ sessionRuntime }).engine,
    }));
    for (const { engine } of sessions)
      await engine.activateProfile({
        profile: homeWriterName,
        surface: surface(),
      });
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: false }),
    });

    const verdicts = [];
    for (const session of sessions)
      for (const { home } of sessions)
        verdicts.push({
          session: session.home,
          target: home,
          blocked: (
            await evaluatePathTool({
              engine: session.engine,
              approver,
              pathToolName: "write",
              filePath: path.join(home, "x", "notes.txt"),
            })
          ).block,
        });

    expect(verdicts).toEqual(
      sessions.flatMap((session) =>
        sessions.map(({ home }) => ({
          session: session.home,
          target: home,
          blocked: home !== session.home,
        })),
      ),
    );
    expect(asked).toHaveLength(2);
  });
});

describe("session engine sandbox approvals", () => {
  const activeSandbox = {
    network: "deny",
    onUnavailable: "block",
  } satisfies ProfileConfigProfile["sandbox"];

  /** The active sandbox's spec, as the engine resolves it for the session root. */
  async function activeSpec({
    engine,
  }: {
    readonly engine: SessionEngine<PreparedSandbox>;
  }) {
    const resolution = await engine.resolveActiveSandbox({
      cwd: runtime.sessionRoot,
    });
    if (resolution.kind !== "active")
      throw new Error(`Expected an active sandbox, got ${resolution.kind}`);
    return resolution.spec;
  }

  it("returns a sandbox approval for an active sandbox", async () => {
    writeProfileConfig({ sandbox: activeSandbox });
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => Promise.resolve({ approved: true }),
    });

    const verdict = await evaluateBash({
      engine,
      approver,
      callSurface: surface(),
    });

    expect(asked).toHaveLength(1);
    // The spec comes from the resolver the approval copies, so this proves it
    // passes through, not what the spec contains.
    expect(verdict).toEqual({
      block: false,
      sandboxApproval: {
        command,
        cwd: runtime.sessionRoot,
        revision: engine.view.profileConfigRevision,
        profile: engine.view.activeProfile,
        sandbox: "on",
        spec: await activeSpec({ engine }),
      },
    });
  });

  it("denies reads and writes of a Guard path in the sandbox of a profile that extends no built-in", async () => {
    const bareProfileName = "bare-sandboxed";
    writeProfileConfig({
      sandbox: activeSandbox,
      extraProfiles: {
        [bareProfileName]: {
          description: "Opens everything; extends no built-in.",
          sandbox: activeSandbox,
          tools: {},
          readPaths: [{ pattern: "**", decision: "allow" }],
          writePaths: [{ pattern: `${runtime.home}/**`, decision: "allow" }],
        },
      },
    });
    const { engine } = startEngine();
    await engine.activateProfile({
      profile: bareProfileName,
      surface: surface(),
    });

    const { filesystem } = await activeSpec({ engine });

    for (const guardPath of runtime.guardPaths) {
      expect(filesystem.readDenyRoots).toContain(guardPath);
      expect(filesystem.writeDenyRoots).toContain(guardPath);
    }
  });

  it("returns an off approval when a rule decides the command runs unsandboxed", async () => {
    const unsandboxedProfileName = "unsandboxed";
    writeProfileConfig({
      sandbox: activeSandbox,
      extraProfiles: {
        [unsandboxedProfileName]: {
          ...secondProfile,
          sandbox: activeSandbox,
          tools: {
            bash: [
              {
                pattern: command,
                cwd: runtime.sessionRoot,
                decision: "allow",
                sandbox: "off",
              },
            ],
          },
        },
      },
    });
    const { engine } = startEngine();
    await engine.activateProfile({
      profile: unsandboxedProfileName,
      surface: surface(),
    });
    const { approver, asked } = scriptedApprover({
      answer: () =>
        Promise.reject(new Error("An allowed command must not ask")),
    });

    const verdict = await evaluateBash({
      engine,
      approver,
      callSurface: surface(),
    });

    expect(asked).toEqual([]);
    expect(verdict).toEqual({
      block: false,
      sandboxApproval: {
        command,
        cwd: runtime.sessionRoot,
        revision: engine.view.profileConfigRevision,
        profile: unsandboxedProfileName,
        sandbox: "off",
      },
    });
  });

  it("re-reads the config revision after the sandbox resolve", async () => {
    const allowingProfileName = "allowing";
    const allowingProfile = {
      ...secondProfile,
      sandbox: activeSandbox,
      tools: { bash: [{ pattern: command, decision: "allow" }] },
    } satisfies ProfileConfigProfile;
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [allowingProfileName]: allowingProfile },
    });
    const sandbox = holdingSandboxPort();
    const { engine } = startEngine({ sandbox: sandbox.port });
    // The refresh below re-selects the profile from this history, so the
    // activation has to land in it.
    const session = persistingSurface();
    await engine.activateProfile({
      profile: allowingProfileName,
      surface: session,
    });
    const { approver } = scriptedApprover({
      answer: () =>
        Promise.reject(new Error("An allowed command must not ask")),
    });
    const revisionAtCall = engine.view.profileConfigRevision;
    const specAtCall = await activeSpec({ engine });

    const held = sandbox.holdNext();
    const verdict = evaluateBash({ engine, approver, callSurface: session });
    await held;
    // An edit that leaves the allowing profile's policy as it was.
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [allowingProfileName]: {
          ...allowingProfile,
          description: "The same policy, edited while the call was held.",
        },
      },
    });
    await engine.refreshOrPreserveConfiguration({ surface: session });
    expect(engine.view.activeProfile).toBe(allowingProfileName);
    sandbox.release();

    const revisionAfterEdit = engine.view.profileConfigRevision;
    expect(revisionAfterEdit).not.toBe(revisionAtCall);
    const settled = await verdict;
    // Read after the held resolve is released; the edit left the spec as it was.
    expect(await activeSpec({ engine })).toEqual(specAtCall);
    expect(settled).toEqual({
      block: false,
      sandboxApproval: {
        command,
        cwd: runtime.sessionRoot,
        revision: revisionAfterEdit,
        profile: allowingProfileName,
        sandbox: "on",
        spec: specAtCall,
      },
    });
  });

  // D-4: an edit during the resolve that removes the active profile moves
  // the session to another one; the approval carries the new revision, so
  // it names the profile whose policy decided, for the executor to compare.
  it("records the profile whose policy decided, not the one active after the sandbox resolve", async () => {
    const allowingProfileName = "allowing";
    const otherProfileName = "other";
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [allowingProfileName]: {
          ...secondProfile,
          tools: {
            bash: [
              {
                pattern: command,
                cwd: runtime.sessionRoot,
                decision: "allow",
                sandbox: "off",
              },
            ],
          },
        },
        [otherProfileName]: secondProfile,
      },
    });
    const sandbox = holdingSandboxPort();
    const { engine } = startEngine({ sandbox: sandbox.port });
    const session = persistingSurface();
    await engine.activateProfile({
      profile: allowingProfileName,
      surface: session,
    });
    const { approver } = scriptedApprover({
      answer: () =>
        Promise.reject(new Error("An allowed command must not ask")),
    });

    const held = sandbox.holdNext();
    const verdict = evaluateBash({ engine, approver, callSurface: session });
    await held;
    writeProfileConfig({
      sandbox: false,
      extraProfiles: { [otherProfileName]: secondProfile },
    });
    await engine.refreshOrPreserveConfiguration({ surface: session });
    expect(engine.view.activeProfile).not.toBe(allowingProfileName);
    sandbox.release();
    const settled = await verdict;

    expect(settled).toMatchObject({
      block: false,
      sandboxApproval: { sandbox: "off", profile: allowingProfileName },
    });
  });
});

describe("session engine shell rewrite", () => {
  it("blocks with the adapter's rewrite refusal before any ASK", async () => {
    const { engine } = startEngine();
    const { approver, asked } = scriptedApprover({
      answer: () => {
        throw new Error("A refused rewrite must not ask");
      },
    });
    const refusal = "The adapter cannot rewrite this command.";
    const rewriteRequests: Parameters<CallAdapter["rewriteShell"]>[0][] = [];

    const verdict = await evaluateBash({
      engine,
      approver,
      callSurface: surface(),
      rewriteShell: (request) => {
        rewriteRequests.push(request);
        return refusal;
      },
    });

    expect(verdict).toEqual({
      block: true,
      reason: `${PERMISSION_BLOCK_PREFIX}${refusal}`,
    });
    expect(asked).toEqual([]);
    // The session's path policies, loaded under its own home.
    expect(rewriteRequests.map(({ pathState }) => pathState.home)).toEqual([
      runtime.home,
    ]);
    expect(
      rewriteRequests.map(({ command, cwd, protectedPathRules }) => ({
        command,
        cwd,
        protectedPathRules,
      })),
    ).toEqual([
      {
        command,
        cwd: runtime.sessionRoot,
        protectedPathRules:
          engine.activePolicy({ profile: engine.view.activeProfile })
            .protectedPathRules ?? [],
      },
    ]);
  });
});

describe("session engine Pi's grep tool", () => {
  const allowEverythingProfileName = "allow-everything";
  const subagentProfileName = "subagent-allow-everything";
  const allowEverything = {
    ...secondProfile,
    readPaths: [{ pattern: "**", decision: "allow" }],
    writePaths: [{ pattern: "**", decision: "allow" }],
  } satisfies ProfileConfigProfile;
  const profiles = [
    ...builtinProfileNames,
    allowEverythingProfileName,
  ] as const;
  const grepInputs = [
    { name: "no path", input: { pattern: "needle" } },
    {
      name: "the project root",
      input: { pattern: "needle", path: "." },
    },
    {
      name: "a path with a glob",
      input: { pattern: "needle", path: "src/**/*.ts" },
    },
  ];

  /** One Pi grep call, mapped by Pi's real piToolOperation. */
  function evaluateGrep({
    engine,
    approver,
    input,
  }: {
    readonly engine: SessionEngine<PreparedSandbox>;
    readonly approver: Approver;
    readonly input: unknown;
  }) {
    return engine.evaluateCall({
      toolName: "grep",
      recordDecision: discardDecision,
      callId,
      surface: surface(),
      approver,
      input,
      resetInput: () => undefined,
      adapter: callAdapter({ toolName: "grep", input, owner: "guard" }),
    });
  }

  beforeEach(() => {
    writeProfileConfig({
      sandbox: false,
      extraProfiles: {
        [allowEverythingProfileName]: allowEverything,
        [subagentProfileName]: allowEverything,
      },
    });
  });

  it.each(
    profiles.flatMap((profile) =>
      grepInputs.map((grep) => ({ profile, ...grep })),
    ),
  )(
    "blocks grep under $profile with $name without asking",
    async ({ profile, input }) => {
      const { engine } = startEngine();
      await engine.activateProfile({ profile, surface: surface() });
      const { approver, asked } = scriptedApprover({
        answer: () => Promise.resolve({ approved: true }),
      });

      const verdict = await evaluateGrep({ engine, approver, input });

      expect(verdict).toEqual({
        block: true,
        reason: `${PERMISSION_BLOCK_PREFIX}${searchToolBlockedReason}`,
      });
      expect(asked).toEqual([]);
    },
  );

  it.each(grepInputs)(
    "blocks grep in a subagent session with $name without asking",
    async ({ input }) => {
      const { engine } = startEngine({ subagentProfile: subagentProfileName });
      const { approver, asked } = scriptedApprover({
        answer: () => Promise.resolve({ approved: true }),
      });

      const verdict = await evaluateGrep({ engine, approver, input });

      expect(verdict).toEqual({
        block: true,
        reason: `${PERMISSION_BLOCK_PREFIX}${searchToolBlockedReason}`,
      });
      expect(asked).toEqual([]);
    },
  );
});
