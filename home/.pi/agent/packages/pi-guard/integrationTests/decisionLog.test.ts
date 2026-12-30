import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  decisionLogMessages,
  postureAuditActions,
  postureAuditMessages,
} from "../extensions/guard";
import {
  customToolSuggestionMaxBytes,
  decisionLogDefaultDirectory,
  decisionLogDirectoryName,
  decisionLogLabel,
  decisionLogMaxFileBytes,
  decisionLogRetentionDays,
  postureAuditDefaultDays,
  readDecisionLog,
  setDecisionLogDirectoryForTesting,
  unexpectedFileProblem,
} from "../modules/decisionLog";
import type { DecisionRecord } from "../modules/decisionLog";
import { policyConfig } from "../modules/policy";
import type { ProfileConfigFile } from "../modules/policyHelpers";
import { postureEnvironmentVariable, postureNames } from "../modules/posture";
import { unsafePrivateStatePathMessage } from "../modules/privateState";
import { defaultProtectedPathRules } from "../modules/protectedPaths";
import { parseRuntimeInputs } from "../modules/runtimeInputs";
import { terminalSafeText, translatePolicy } from "../modules/core.lib";
import { parentSessionEnvironmentVariable } from "../modules/sessionLineage";
import {
  createExtensionHarness,
  harnessSessionId,
  lastCallArgument,
} from "./support/extensionHarness";
import { plantFifo, refusedBeforeWriter } from "./support/fifo";
import { otherExtensionTools } from "./support/otherExtensionTools";
import {
  allowOnceChoice,
  customToolScenario,
  denyChoice,
  durableDecisions,
  installProfileUpdateFixture,
  saveBashDecision,
  trackTemporaryDirectory,
  writeConfig,
} from "./support/profileUpdateTestSupport";

installProfileUpdateFixture({});

const askedCommand = "echo audit-check";
const guidance = "Ask before echoing audit checks.";
const deploy = customToolScenario({});
const fixtureProfile = "current";
let logDirectory = "";

/** The fixture profile: asks for the echo command and staging deploys. */
function fixtureConfig({
  defaultProfile = fixtureProfile,
}: {
  readonly defaultProfile?: string;
} = {}): ProfileConfigFile {
  return {
    defaultProfile,
    profiles: {
      [fixtureProfile]: {
        description: "Decision log fixture",
        extends: ["builtin:default"],
        tools: {
          bash: [{ pattern: askedCommand, decision: "ask", guidance }],
          [deploy.toolName]: [
            {
              decision: "ask",
              match: { environment: deploy.input.environment },
            },
          ],
        },
      },
      other: { description: "Another profile", extends: ["builtin:default"] },
    },
  };
}

beforeEach(() => {
  vi.stubEnv(postureEnvironmentVariable, "");
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-audit-"));
  trackTemporaryDirectory({ directory: parent });
  logDirectory = path.join(parent, "decisions");
  setDecisionLogDirectoryForTesting({ directory: logDirectory });
  process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
    config: fixtureConfig(),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env[postureEnvironmentVariable];
});

function todayFile(): string {
  return path.join(
    logDirectory,
    `${new Date().toISOString().slice(0, 10)}-${harnessSessionId}.jsonl`,
  );
}

function loggedLines(): unknown[] {
  if (!fs.existsSync(todayFile())) return [];
  return fs
    .readFileSync(todayFile(), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line): unknown => JSON.parse(line));
}

async function startHarness({
  posture = "",
  hasUI = true,
}: {
  readonly posture?: string;
  readonly hasUI?: boolean;
} = {}) {
  vi.stubEnv(postureEnvironmentVariable, posture);
  const harness = createExtensionHarness({
    extensionTools: otherExtensionTools,
    interactiveUi: hasUI,
    hasUI,
  });
  await harness.start();
  return harness;
}

describe("decision log", () => {
  it("records a posture decision with its session, rule suggestion, and guidance in private files", async () => {
    const harness = await startHarness({ posture: "deny" });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
    expect(result?.block).toBe(true);

    expect(loggedLines()).toEqual([
      expect.objectContaining({
        type: "decision",
        sessionId: harnessSessionId,
        parentSessionId: null,
        profile: fixtureProfile,
        posture: "deny",
        source: "posture",
        outcome: "deny",
        kind: "bash",
        toolName: "bash",
        request: askedCommand,
        askRuleGuidance: [guidance],
        suggestion: {
          kind: "rules",
          candidates: [
            expect.objectContaining({
              kind: "bash",
              initialPattern: askedCommand,
            }),
          ],
        },
      }),
    ]);
    for (const field of ["toolCallId", "cwd", "startupCwd", "entryId"])
      expect(loggedLines()[0]).toHaveProperty(field);
    expect(fs.statSync(logDirectory).mode & 0o777).toBe(0o700);
    expect(fs.statSync(todayFile()).mode & 0o777).toBe(0o600);
  });

  it("records the user's answers but not one made stale by a posture change", async () => {
    const harness = await startHarness();
    const allowed = harness.callTool({
      toolName: "bash",
      input: { command: askedCommand },
    });
    (await harness.ui.waitForPermissionChoice()).choose(allowOnceChoice);
    await allowed;
    const denied = harness.callTool({
      toolName: "bash",
      input: { command: askedCommand },
    });
    (await harness.ui.waitForPermissionChoice()).choose(denyChoice);
    await denied;

    const stale = harness.callTool({
      toolName: "bash",
      input: { command: askedCommand },
    });
    const prompt = await harness.ui.waitForPermissionChoice();
    await harness.runCommand({ name: "posture", args: "deny" });
    prompt.choose(allowOnceChoice);
    expect((await stale)?.block).toBe(true);

    expect(loggedLines()).toEqual([
      expect.objectContaining({ source: "user", outcome: "allow-once" }),
      expect.objectContaining({ source: "user", outcome: "deny" }),
      expect.objectContaining({ source: "posture", outcome: "deny" }),
    ]);
  });

  it.each(durableDecisions)(
    "records a %s rule saved at the prompt as that saved decision",
    async (decision) => {
      const harness = await startHarness();
      await saveBashDecision({ harness, command: askedCommand, decision });
      expect(loggedLines()).toEqual([
        expect.objectContaining({
          source: "user",
          outcome: `saved-${decision}`,
        }),
      ]);
    },
  );

  it("records a request no one could answer as decided without a UI", async () => {
    const harness = await startHarness({ hasUI: false });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
    expect(result?.block).toBe(true);
    expect(loggedLines()).toEqual([
      expect.objectContaining({ source: "no-ui", outcome: "deny" }),
    ]);
  });

  it("records a custom-tool request as its raw input with a replayable suggestion", async () => {
    const harness = await startHarness({ posture: "allow" });
    await harness.callToolDecisivelyWithoutPrompt(deploy);
    expect(loggedLines()).toEqual([
      expect.objectContaining({
        kind: "custom",
        toolName: deploy.toolName,
        request: JSON.stringify(deploy.input),
        suggestion: {
          kind: "custom",
          toolName: deploy.toolName,
          input: deploy.input,
        },
      }),
    ]);
  });

  it("keeps no suggestion for a custom-tool input over 16 KiB", async () => {
    const harness = await startHarness({ posture: "allow" });
    await harness.callToolDecisivelyWithoutPrompt({
      toolName: deploy.toolName,
      input: {
        ...deploy.input,
        notes: "n".repeat(customToolSuggestionMaxBytes),
      },
    });
    const lines = loggedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ suggestion: { kind: "none" } });
  });

  it("names the launching session in a subagent child's records", async () => {
    const parentSessionId = "parent-session";
    vi.stubEnv(parentSessionEnvironmentVariable, parentSessionId);
    const harness = await startHarness({ posture: "deny" });
    await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
    expect(loggedLines()).toEqual([
      expect.objectContaining({ parentSessionId }),
    ]);
  });

  it("skips recording a malformed launching session id with a warning", async () => {
    const malformed = "../parent";
    vi.stubEnv(parentSessionEnvironmentVariable, malformed);
    const harness = await startHarness({ posture: "deny" });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
    expect(result?.block).toBe(true);
    expect(loggedLines()).toEqual([]);
    const skipped = decisionLogMessages.skipped({ action: "record" });
    const parentSessionField: keyof DecisionRecord = "parentSessionId";
    expect(
      harness.ui.notify.mock.calls.filter(
        ([message]) =>
          String(message).startsWith(skipped) &&
          String(message).includes(parentSessionField),
      ),
    ).toHaveLength(1);
  });

  it.each(postureNames)(
    "under a %s posture, an unsafe log directory skips recording with one warning and keeps the decision",
    async (posture) => {
      fs.mkdirSync(logDirectory, { mode: 0o700 });
      fs.chmodSync(logDirectory, 0o770);
      const unsafe = unsafePrivateStatePathMessage({
        label: decisionLogLabel,
        file: logDirectory,
      });
      const unsafeWarnings = (
        harness: Awaited<ReturnType<typeof startHarness>>,
      ) =>
        harness.ui.notify.mock.calls.filter(([message]) =>
          String(message).includes(unsafe),
        );
      // Session start prunes the same directory; it warns instead of failing.
      const harness = await startHarness({ posture });
      expect(unsafeWarnings(harness)).toHaveLength(1);

      for (const command of [askedCommand, askedCommand]) {
        const result = await harness.callToolDecisivelyWithoutPrompt({
          toolName: "bash",
          input: { command },
        });
        expect(result?.block ?? false).toBe(posture === "deny");
      }
      // Prune and record report distinct problems; repeats stay silent.
      expect(unsafeWarnings(harness)).toHaveLength(2);
      expect(fs.readdirSync(logDirectory)).toEqual([]);

      // The audit refuses to read a log that could have been planted.
      await expect(
        harness.runCommand({ name: "posture-audit" }),
      ).rejects.toThrow(unsafe);
    },
  );

  it("never appends to or reads a log file linked to another file", async () => {
    const elsewhere = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-guard-linked-"),
    );
    trackTemporaryDirectory({ directory: elsewhere });
    const victim = path.join(elsewhere, "private-config");
    const contents = "Host example\n";
    fs.writeFileSync(victim, contents, { mode: 0o600 });
    fs.mkdirSync(logDirectory, { mode: 0o700 });
    fs.linkSync(victim, todayFile());
    const unsafe = unsafePrivateStatePathMessage({
      label: decisionLogLabel,
      file: todayFile(),
    });

    const harness = await startHarness({ posture: "deny" });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
    expect(result?.block).toBe(true);
    expect(fs.readFileSync(victim, "utf8")).toBe(contents);
    expect(
      harness.ui.notify.mock.calls.filter(([message]) =>
        String(message).includes(unsafe),
      ),
    ).toHaveLength(1);
    await expect(harness.runCommand({ name: "posture-audit" })).rejects.toThrow(
      unsafe,
    );
  });

  it("records under the home directory, whatever the environment says", async () => {
    const home = path.join(path.dirname(logDirectory), "home");
    const elsewhere = path.join(path.dirname(logDirectory), "elsewhere");
    fs.mkdirSync(path.join(home, ".pi", "agent"), {
      recursive: true,
      mode: 0o700,
    });
    vi.stubEnv("HOME", home);
    // The variable that once moved the log.
    vi.stubEnv("PI_GUARD_DECISION_LOG_DIR", elsewhere);
    const testDirectory = logDirectory;
    onTestFinished(() =>
      setDecisionLogDirectoryForTesting({ directory: testDirectory }),
    );
    setDecisionLogDirectoryForTesting({ directory: undefined });
    logDirectory = decisionLogDefaultDirectory({ home });

    const harness = await startHarness({ posture: "deny" });
    await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });

    expect(loggedLines()).toEqual([
      expect.objectContaining({ request: askedCommand }),
    ]);
    expect(fs.existsSync(elsewhere)).toBe(false);
  });

  it("refuses a FIFO planted as a log file without waiting for its writer", () => {
    fs.mkdirSync(logDirectory, { mode: 0o700 });
    plantFifo({ filePath: todayFile() });
    // Read directly: a blocked read would stop the harness's event loop.
    const { beforeWriter, result } = refusedBeforeWriter({
      filePath: todayFile(),
      run: () => {
        try {
          return readDecisionLog({ now: new Date(), days: 1 });
        } catch (error) {
          return error;
        }
      },
    });
    expect(result).toEqual(
      expect.objectContaining({
        message: unsafePrivateStatePathMessage({
          label: decisionLogLabel,
          file: todayFile(),
        }),
      }),
    );
    expect(beforeWriter).toBe(true);
  });

  it("ends a full session file with one truncation marker", async () => {
    fs.mkdirSync(logDirectory, { mode: 0o700 });
    // Blank lines carry no records, so the reader ignores the padding.
    fs.writeFileSync(todayFile(), "\n".repeat(decisionLogMaxFileBytes - 64), {
      mode: 0o600,
    });
    const harness = await startHarness({ posture: "deny" });
    for (const command of [askedCommand, askedCommand])
      await harness.callToolDecisivelyWithoutPrompt({
        toolName: "bash",
        input: { command },
      });
    expect(loggedLines()).toEqual([
      expect.objectContaining({ type: "truncated" }),
    ]);

    await harness.runCommand({ name: "posture-audit" });
    expect(harness.ui.notify).toHaveBeenCalledWith(
      postureAuditMessages.truncated({ files: 1 }),
      "warning",
    );
  });

  it("deletes record files older than the retention period at session start", async () => {
    fs.mkdirSync(logDirectory, { mode: 0o700 });
    const oldDay = new Date(
      Date.now() - (decisionLogRetentionDays + 2) * 24 * 60 * 60 * 1000,
    )
      .toISOString()
      .slice(0, 10);
    const oldFile = path.join(logDirectory, `${oldDay}-old-session.jsonl`);
    fs.writeFileSync(oldFile, "", { mode: 0o600 });
    await startHarness();
    expect(fs.existsSync(oldFile)).toBe(false);
  });

  // Linux cannot enforce glob protected-path rules, so sandboxed built-in
  // profiles are unavailable there whatever this rule says.
  it.runIf(process.platform === "darwin")(
    "gives the kernel sandbox the home log directory to deny, as given and through links",
    () => {
      // The temporary directory sits behind a link on macOS (/var is
      // /private/var), and the log directory does not exist yet.
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-home-"));
      trackTemporaryDirectory({ directory: home });
      const runtime = parseRuntimeInputs({
        unverifiedInputs: {
          home,
          agentDir: path.join(home, ".pi", "agent"),
          sessionRoot: process.cwd(),
          guardPaths: [path.join(home, "guard")],
        },
      });
      const directory = decisionLogDefaultDirectory({ home });
      const canonical = decisionLogDefaultDirectory({
        home: fs.realpathSync(home),
      });
      expect(canonical).not.toBe(directory);

      const result = translatePolicy({
        policy: {
          ...policyConfig.profiles["builtin:default"].policy,
          protectedPathRules: defaultProtectedPathRules({ runtime }),
          // A writable home, so only the protected rules keep writes out.
          sandbox: { network: "deny", extraWritePaths: [home] },
        },
        profileName: "sandboxed",
        workingDirectory: process.cwd(),
        home: runtime.home,
        guardPaths: runtime.guardPaths,
      });
      if (result.kind !== "active") throw new Error(result.reason);
      for (const root of [directory, canonical]) {
        expect(result.spec.filesystem.readDenyRoots).toContain(root);
        expect(result.spec.filesystem.writeDenyRoots).toContain(root);
      }
    },
  );

  it("is a protected path that agents cannot read", async () => {
    const harness = await startHarness({ posture: "allow" });
    const logFile = path.join(
      os.homedir(),
      ".pi",
      "agent",
      decisionLogDirectoryName,
      "2026-01-01-session.jsonl",
    );
    for (const request of [
      { toolName: "read", input: { path: logFile } },
      { toolName: "write", input: { path: logFile, content: "{}" } },
      { toolName: "bash", input: { command: `cat ${logFile}` } },
    ]) {
      const result = await harness.callToolDecisivelyWithoutPrompt(request);
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain(decisionLogLabel);
    }
  });
});

describe("/posture-audit", () => {
  async function recordDecisions({
    postures,
  }: {
    readonly postures: readonly string[];
  }): Promise<void> {
    for (const posture of postures) {
      const harness = await startHarness({ posture });
      await harness.callToolDecisivelyWithoutPrompt({
        toolName: "bash",
        input: { command: askedCommand },
      });
      await harness.dispose();
    }
  }

  it("labels a group allowed and denied as conflicting and reports corrupt lines", async () => {
    await recordDecisions({ postures: ["allow", "deny"] });
    // Line 3, after the two records.
    fs.appendFileSync(todayFile(), "not json\n");
    const harness = await startHarness();
    const audit = harness.runCommand({ name: "posture-audit" });
    const picker = await harness.ui.waitForCustomModal();
    const rendered = picker.render().join("\n");
    expect(rendered).toContain(`bash ${askedCommand}`);
    expect(rendered).toContain("conflicting");
    expect(rendered).toContain("2×");
    picker.press("Escape");
    await audit;
    expect(
      harness.ui.notify.mock.calls.some(([message]) =>
        String(message).includes(`${todayFile()}:3:`),
      ),
    ).toBe(true);
  });

  it("lists each unreadable entry on its own line, escaped", async () => {
    fs.mkdirSync(logDirectory, { mode: 0o700 });
    const names = ["planted-1\u001b[2J", "planted-2"];
    for (const name of names)
      fs.writeFileSync(path.join(logDirectory, name), "", { mode: 0o600 });
    const harness = await startHarness();
    await harness.runCommand({ name: "posture-audit" });
    const lines = harness.ui.notify.mock.calls.flatMap(([message]) =>
      String(message).split("\n"),
    );
    for (const name of names)
      expect(lines).toContain(
        terminalSafeText({
          text: unexpectedFileProblem({ file: path.join(logDirectory, name) }),
        }),
      );
    expect(lines.join("")).not.toContain("\u001b");
  });

  /**
   * Open the only group and save the rule editor as it opens; returns the
   * group list as it rendered.
   */
  async function saveOnlyGroup({
    harness,
  }: {
    readonly harness: Awaited<ReturnType<typeof startHarness>>;
  }): Promise<string> {
    const audit = harness.runCommand({ name: "posture-audit" });
    const groups = await harness.ui.waitForCustomModal();
    const rendered = groups.render().join("\n");
    groups.press("Enter");
    const actions = await harness.ui.waitForCustomModal();
    actions.type(postureAuditActions.save);
    actions.press("Enter");
    (await harness.ui.waitForRuleForm()).press("Enter");
    await audit;
    return rendered;
  }

  const nothingLeft = postureAuditMessages.nothingToReview({
    days: postureAuditDefaultDays,
    footer: postureAuditMessages.footer({
      unsuggestable: 0,
      resolved: 1,
      dismissed: 0,
    }),
  });

  it("opens a group the user approved on allow, and the saved rule resolves it", async () => {
    const recorder = await startHarness();
    const allowed = recorder.callTool({
      toolName: "bash",
      input: { command: askedCommand },
    });
    (await recorder.ui.waitForPermissionChoice()).choose(allowOnceChoice);
    await allowed;
    await recorder.dispose();

    const harness = await startHarness();
    await saveOnlyGroup({ harness });
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toBe(
      nothingLeft,
    );
    await harness.callToolWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
  });

  it.each([
    {
      name: "bash",
      record: { toolName: "bash", input: { command: askedCommand } },
    },
    { name: "custom-tool", record: deploy },
  ])(
    "opens a $name group only a posture decided on deny",
    async ({ record }) => {
      for (const posture of ["allow", "allow"]) {
        const recorder = await startHarness({ posture });
        await recorder.callToolDecisivelyWithoutPrompt(record);
        await recorder.dispose();
      }
      const harness = await startHarness();
      expect(await saveOnlyGroup({ harness })).toContain("unreviewed");
      expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toBe(
        nothingLeft,
      );
      const result = await harness.callToolDecisivelyWithoutPrompt(record);
      expect(result?.block).toBe(true);
    },
  );

  it("never removes a rule changed since the request was recorded", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-guard-audit-paths-"),
    );
    trackTemporaryDirectory({ directory });
    const recorded = path.join(directory, "recorded.txt");
    const sibling = path.join(directory, "sibling.txt");
    fs.writeFileSync(recorded, "");
    fs.writeFileSync(sibling, "");
    const pathConfig = ({
      readPaths,
    }: {
      readonly readPaths: NonNullable<
        ProfileConfigFile["profiles"][string]["readPaths"]
      >;
    }): ProfileConfigFile => ({
      defaultProfile: fixtureProfile,
      profiles: {
        [fixtureProfile]: {
          description: "Decision log path fixture",
          extends: ["builtin:default"],
          readPaths,
        },
      },
    });
    const subtree = `${directory}/**`;
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: pathConfig({
        readPaths: [{ pattern: subtree, decision: "ask", contexts: ["read"] }],
      }),
    });
    const recorder = await startHarness({ posture: "allow" });
    await recorder.callToolDecisivelyWithoutPrompt({
      toolName: "read",
      input: { path: recorded },
    });
    await recorder.dispose();
    expect(loggedLines()).toEqual([
      expect.objectContaining({
        kind: "read",
        suggestion: {
          kind: "rules",
          candidates: [
            expect.objectContaining({
              kind: "read",
              context: "read",
              requestedValue: recorded,
              matchedPattern: subtree,
            }),
          ],
        },
      }),
    ]);

    // The user denies the directory, but still asks for the recorded file.
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: pathConfig({
        readPaths: [
          { pattern: subtree, decision: "deny", contexts: ["read"] },
          { pattern: recorded, decision: "ask", contexts: ["read"] },
        ],
      }),
    });
    const harness = await startHarness();
    await saveOnlyGroup({ harness });

    // The save replaced the file's ASK, not the directory's deny.
    const read = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "read",
      input: { path: recorded },
    });
    expect(read?.block).toBe(true);
    const siblingRead = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "read",
      input: { path: sibling },
    });
    expect(siblingRead?.block).toBe(true);
  });

  it("offers a Bash row for the request itself, never a recorded pattern", async () => {
    const otherCommand = "echo unrelated";
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: {
        defaultProfile: fixtureProfile,
        profiles: {
          [fixtureProfile]: {
            description: "Decision log fixture with a catch-all deny",
            extends: ["builtin:default"],
            tools: {
              bash: [
                { pattern: "*", decision: "deny" },
                { pattern: askedCommand, decision: "ask" },
              ],
            },
          },
        },
      },
    });
    await recordDecisions({ postures: ["allow"] });
    // A planted record: a broad pattern for a request that still asks,
    // claimed as approved by the user so the editor would open on allow.
    const planted = fs
      .readFileSync(todayFile(), "utf8")
      .replace(
        `"initialPattern":${JSON.stringify(askedCommand)}`,
        `"initialPattern":"*"`,
      )
      .replace(`"source":"posture"`, `"source":"user"`)
      .replace(`"outcome":"allow"`, `"outcome":"allow-once"`);
    expect(planted).toContain(`"initialPattern":"*"`);
    fs.writeFileSync(todayFile(), planted);

    const harness = await startHarness();
    expect(await saveOnlyGroup({ harness })).toContain("reviewed");
    // The saved allow covers only the request; the catch-all deny stays.
    await harness.callToolWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
    const other = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: otherCommand },
    });
    expect(other?.block).toBe(true);
  });

  it("opens a conflicting group on deny", async () => {
    const recorder = await startHarness();
    const allowed = recorder.callTool({
      toolName: "bash",
      input: { command: askedCommand },
    });
    (await recorder.ui.waitForPermissionChoice()).choose(allowOnceChoice);
    await allowed;
    await recorder.dispose();
    await recordDecisions({ postures: ["deny"] });

    const harness = await startHarness();
    expect(await saveOnlyGroup({ harness })).toContain("conflicting");
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
    expect(result?.block).toBe(true);
  });

  it("refuses to save to a profile the user does not own", async () => {
    // No user profiles: the session runs the shipped default profile.
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: { profiles: {} },
    });
    await recordDecisions({ postures: ["allow"] });
    const profile = "builtin:default";
    expect(loggedLines()).toEqual([expect.objectContaining({ profile })]);

    const harness = await startHarness();
    const audit = harness.runCommand({ name: "posture-audit" });
    (await harness.ui.waitForCustomModal()).press("Enter");
    const actions = await harness.ui.waitForCustomModal();
    actions.type(postureAuditActions.save);
    actions.press("Enter");
    const afterBlockedSave = await harness.ui.waitForCustomModal();
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toBe(
      postureAuditMessages.notUserOwned({ profile }),
    );
    afterBlockedSave.press("Escape");
    (await harness.ui.waitForCustomModal()).press("Escape");
    await audit;
  });

  it("hides a group the current profile already decides", async () => {
    await recordDecisions({ postures: ["allow"] });
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: {
        defaultProfile: fixtureProfile,
        profiles: {
          [fixtureProfile]: {
            description: "Decision log fixture, now decided",
            extends: ["builtin:default"],
            tools: { bash: [{ pattern: askedCommand, decision: "deny" }] },
          },
        },
      },
    });
    const harness = await startHarness();
    await harness.runCommand({ name: "posture-audit" });
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toBe(
      nothingLeft,
    );
  });

  it("hides a custom-tool group whose path argument a rule now asks about", async () => {
    // Saving a custom-tool rule could not answer the path rule's ASK.
    const manifest = path.join(path.dirname(logDirectory), "manifest.yaml");
    fs.writeFileSync(manifest, "");
    const recorder = await startHarness({ posture: "allow" });
    await recorder.callToolDecisivelyWithoutPrompt({
      toolName: deploy.toolName,
      input: { ...deploy.input, manifest },
    });
    await recorder.dispose();
    expect(loggedLines()).toEqual([
      expect.objectContaining({
        suggestion: expect.objectContaining({ kind: "custom" }) as unknown,
      }),
    ]);

    const config = fixtureConfig();
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: {
        ...config,
        profiles: {
          ...config.profiles,
          [fixtureProfile]: {
            ...config.profiles[fixtureProfile],
            description: "Decision log fixture with an annotated path",
            toolPathArguments: { [deploy.toolName]: { manifest: "readPath" } },
            readPaths: [{ pattern: manifest, decision: "ask" }],
          },
        },
      },
    });
    const harness = await startHarness();
    await harness.runCommand({ name: "posture-audit" });
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toBe(
      nothingLeft,
    );
  });

  it("still shows a custom-tool group whose profile no longer exists", async () => {
    const recorder = await startHarness({ posture: "allow" });
    await recorder.callToolDecisivelyWithoutPrompt(deploy);
    await recorder.dispose();
    const remaining = "other";
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: {
        defaultProfile: remaining,
        profiles: {
          [remaining]: {
            description: "The only profile left",
            extends: ["builtin:default"],
          },
        },
      },
    });

    const harness = await startHarness();
    const audit = harness.runCommand({ name: "posture-audit" });
    const groups = await harness.ui.waitForCustomModal();
    expect(groups.render().join("\n")).toContain(`1. ${deploy.toolName}`);
    groups.press("Escape");
    await audit;
  });

  it("refuses to save a group recorded under another profile and shows where requests came from", async () => {
    await recordDecisions({ postures: ["allow"] });
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: fixtureConfig({ defaultProfile: "other" }),
    });
    const harness = await startHarness();
    const audit = harness.runCommand({ name: "posture-audit" });
    (await harness.ui.waitForCustomModal()).press("Enter");

    const showRequests = await harness.ui.waitForCustomModal();
    showRequests.type(postureAuditActions.showRequests);
    showRequests.press("Enter");
    const save = await harness.ui.waitForCustomModal();
    const requests = String(
      lastCallArgument({ mock: harness.ui.notify, index: 0 }),
    );
    for (const detail of [
      `session ${harnessSessionId}`,
      `profile ${fixtureProfile}`,
      askedCommand,
    ])
      expect(requests).toContain(detail);

    save.type(postureAuditActions.save);
    save.press("Enter");
    const afterBlockedSave = await harness.ui.waitForCustomModal();
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toBe(
      postureAuditMessages.recordedUnderOtherProfile({
        profile: fixtureProfile,
      }),
    );
    afterBlockedSave.press("Escape");
    (await harness.ui.waitForCustomModal()).press("Escape");
    await audit;
  });

  it("escapes a recorded profile name before showing it", async () => {
    await recordDecisions({ postures: ["allow"] });
    // The log accepts any profile name; this one would clear the screen.
    const profile = "planted\u001b[2J";
    fs.writeFileSync(
      todayFile(),
      fs
        .readFileSync(todayFile(), "utf8")
        .replace(
          `"profile":${JSON.stringify(fixtureProfile)}`,
          `"profile":${JSON.stringify(profile)}`,
        ),
    );
    expect(loggedLines()).toEqual([expect.objectContaining({ profile })]);

    const harness = await startHarness();
    const audit = harness.runCommand({ name: "posture-audit" });
    (await harness.ui.waitForCustomModal()).press("Enter");
    const actions = await harness.ui.waitForCustomModal();
    expect(actions.render().join("\n")).not.toContain(profile);
    actions.type(postureAuditActions.save);
    actions.press("Enter");
    const afterBlockedSave = await harness.ui.waitForCustomModal();
    const notice = String(
      lastCallArgument({ mock: harness.ui.notify, index: 0 }),
    );
    expect(notice).toContain(terminalSafeText({ text: profile }));
    expect(notice).not.toContain("\u001b");
    afterBlockedSave.press("Escape");
    (await harness.ui.waitForCustomModal()).press("Escape");
    await audit;
  });

  it("keeps a dismissal made before scopes were recorded, and groups a scoped rule apart from it", async () => {
    await recordDecisions({ postures: ["deny"] });
    // An older record has no scope field at all.
    const current = fs.readFileSync(todayFile(), "utf8");
    const older = current.replace(`,"scope":{}`, "");
    expect(older).not.toBe(current);
    fs.writeFileSync(todayFile(), older);
    const dismisser = await startHarness();
    const dismissal = dismisser.runCommand({ name: "posture-audit" });
    (await dismisser.ui.waitForCustomModal()).press("Enter");
    const actions = await dismisser.ui.waitForCustomModal();
    actions.type(postureAuditActions.dismiss);
    actions.press("Enter");
    await dismissal;
    await dismisser.dispose();

    await recordDecisions({ postures: ["deny"] });
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: {
        defaultProfile: fixtureProfile,
        profiles: {
          [fixtureProfile]: {
            description: "Decision log fixture scoped to the session directory",
            extends: ["builtin:default"],
            tools: {
              bash: [
                { pattern: askedCommand, decision: "ask", cwd: process.cwd() },
              ],
            },
          },
        },
      },
    });
    await recordDecisions({ postures: ["deny"] });
    expect(loggedLines()).toHaveLength(3);

    const harness = await startHarness();
    const audit = harness.runCommand({ name: "posture-audit" });
    const groups = await harness.ui.waitForCustomModal();
    const rendered = groups.render().join("\n");
    // Only the scoped request is left to review.
    expect(rendered).toContain(`1. bash ${askedCommand}`);
    expect(rendered).toContain("1×");
    expect(rendered).not.toContain("2. bash");
    groups.press("Escape");
    await audit;
  });

  it("keeps a dismissed group out of later audits", async () => {
    await recordDecisions({ postures: ["deny"] });
    const harness = await startHarness();
    const audit = harness.runCommand({ name: "posture-audit" });
    (await harness.ui.waitForCustomModal()).press("Enter");
    const actions = await harness.ui.waitForCustomModal();
    actions.type(postureAuditActions.dismiss);
    actions.press("Enter");
    await audit;
    const afterDismissal = postureAuditMessages.nothingToReview({
      days: postureAuditDefaultDays,
      footer: postureAuditMessages.footer({
        unsuggestable: 0,
        resolved: 0,
        dismissed: 1,
      }),
    });
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toBe(
      afterDismissal,
    );

    await harness.runCommand({ name: "posture-audit" });
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toBe(
      afterDismissal,
    );
  });
});
