import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decisionLogDirectoryEnvironmentVariable,
  decisionLogDirectoryName,
  decisionLogMaxFileBytes,
  decisionLogRetentionDays,
} from "../modules/decisionLog";
import { postureEnvironmentVariable } from "../modules/posture";
import {
  createExtensionHarness,
  lastCallArgument,
} from "./support/extensionHarness";
import { otherExtensionTools } from "./support/otherExtensionTools";
import {
  allowOnceChoice,
  denyChoice,
  installProfileUpdateFixture,
  trackTemporaryDirectory,
  writeConfig,
} from "./support/profileUpdateTestSupport";

installProfileUpdateFixture({});

const askedCommand = "echo audit-check";
const guidance = "Ask before echoing audit checks.";
/** The harness's session id names the log file. */
const harnessSessionId = "guard-harness-session";
let logDirectory = "";

beforeEach(() => {
  vi.stubEnv(postureEnvironmentVariable, "");
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-audit-"));
  trackTemporaryDirectory({ directory: parent });
  logDirectory = path.join(parent, "decisions");
  vi.stubEnv(decisionLogDirectoryEnvironmentVariable, logDirectory);
  process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
    config: {
      defaultProfile: "current",
      profiles: {
        current: {
          description: "Decision log fixture",
          extends: ["builtin:default"],
          tools: {
            bash: [{ pattern: askedCommand, decision: "ask", guidance }],
          },
        },
      },
    },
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
}: {
  readonly posture?: string;
} = {}) {
  vi.stubEnv(postureEnvironmentVariable, posture);
  const harness = createExtensionHarness({
    extensionTools: otherExtensionTools,
    interactiveUi: true,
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
        profile: "current",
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

  it("names the launching session in a subagent child's records", async () => {
    vi.stubEnv("PI_SUBAGENT_PARENT_SESSION_ID", "parent-session");
    const harness = await startHarness({ posture: "deny" });
    await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
    expect(loggedLines()).toEqual([
      expect.objectContaining({ parentSessionId: "parent-session" }),
    ]);
  });

  it("fails closed when the log directory is writable by others", async () => {
    fs.mkdirSync(logDirectory, { mode: 0o700 });
    fs.chmodSync(logDirectory, 0o770);
    const harness = await startHarness({ posture: "allow" });
    await expect(
      harness.callTool({ toolName: "bash", input: { command: askedCommand } }),
    ).rejects.toThrow(`Unsafe decision log path: ${logDirectory}`);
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
    expect(
      harness.ui.notify.mock.calls.some(([message]) =>
        String(message).includes("reached the size limit"),
      ),
    ).toBe(true);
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
      { toolName: "bash", input: { command: `cat ${logFile}` } },
    ]) {
      const result = await harness.callToolDecisivelyWithoutPrompt(request);
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain("decision log");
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

  it("saves a rule from a group so the request no longer asks, and hides the group", async () => {
    await recordDecisions({ postures: ["allow", "allow"] });
    const harness = await startHarness();
    const audit = harness.runCommand({ name: "posture-audit" });
    const groups = await harness.ui.waitForCustomModal();
    expect(groups.render().join("\n")).toContain("unreviewed");
    groups.press("Enter");
    const actions = await harness.ui.waitForCustomModal();
    actions.type("save rule");
    actions.press("Enter");
    (await harness.ui.waitForRuleForm()).press("Enter");
    await audit;
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toContain(
      "No permission decisions to review",
    );

    await harness.callToolWithoutPrompt({
      toolName: "bash",
      input: { command: askedCommand },
    });
  });

  it("keeps a dismissed group out of later audits", async () => {
    await recordDecisions({ postures: ["deny"] });
    const harness = await startHarness();
    const audit = harness.runCommand({ name: "posture-audit" });
    (await harness.ui.waitForCustomModal()).press("Enter");
    const actions = await harness.ui.waitForCustomModal();
    actions.type("dismiss");
    actions.press("Enter");
    await audit;
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toContain(
      "1 suggestion dismissed",
    );

    await harness.runCommand({ name: "posture-audit" });
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toContain(
      "No permission decisions to review",
    );
  });
});
