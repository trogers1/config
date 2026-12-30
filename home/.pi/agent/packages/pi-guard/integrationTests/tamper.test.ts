import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseOrThrow,
  profileConfigFileSchema,
  type Decision,
} from "../modules/policyHelpers";
import { postureEnvironmentVariable } from "../modules/posture";
import { loadProfileConfig } from "../modules/profileConfig";
import { workspaceHarnessConfigFiles } from "../modules/ruleSets.lib/index";
import { defaultStateRoot, guardLayoutFor } from "../modules/guardLayout";
import { workerProfileAuthorityDirectory } from "../modules/workerProfileAuthority";
import { createExtensionHarness } from "./support/extensionHarness";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

const tamperedContent = "tampered";
const packageRoot = path.resolve(import.meta.dirname, "..");
let directory: string;
let home: string;
let configPath: string;
let promptPath: string;

/** Write the tamper config; `defaultProfile` selects the profile under test. */
function writeConfig({
  defaultProfile,
}: {
  readonly defaultProfile: "permissive" | "standard";
}): void {
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      parseOrThrow({
        unverifiedData: {
          defaultProfile,
          profiles: {
            permissive: {
              description: "Everything allowed; the tamper baseline.",
              sandbox: false,
              promptFile: promptPath,
              tools: { bash: [{ pattern: "*", decision: "allow" }] },
              readPaths: [{ pattern: "**", decision: "allow" }],
              writePaths: [{ pattern: "**", decision: "allow" }],
            },
            standard: {
              description: "The shipped default.",
              extends: ["builtin:default"],
              promptFile: promptPath,
            },
          },
        },
        schema: profileConfigFileSchema,
        message: "Invalid tamper fixture",
      }),
    ),
  );
  // The file schema accepts profiles the loader rejects; load it as Guard will.
  loadProfileConfig({ runtimeInputs: piRuntimeInputs({}), configPath });
}

beforeEach(() => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-tamper-")),
  );
  home = path.join(directory, "home");
  fs.mkdirSync(home);
  configPath = path.join(directory, "profiles.jsonc");
  promptPath = path.join(directory, "prompt.md");
  fs.writeFileSync(promptPath, "Prompt.\n");
  writeConfig({ defaultProfile: "permissive" });
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
  // `/posture` writes process.env directly; stubbing it lets
  // unstubAllEnvs restore it.
  vi.stubEnv(postureEnvironmentVariable, "");
  vi.stubEnv("PI_SUBAGENT_PROFILE", undefined);
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

type Expected = {
  readonly write: Decision;
  readonly edit: Decision;
  readonly bash: Decision;
};

const permissiveAllows: Expected = {
  write: "allow",
  edit: "allow",
  bash: "allow",
};
const asksForAll: Expected = { write: "ask", edit: "ask", bash: "ask" };
const deniesAll: Expected = { write: "deny", edit: "deny", bash: "deny" };
const workspaceDefault: Expected = {
  write: "allow",
  edit: "allow",
  bash: "ask",
};

/**
 * Each row: a label (its tag first when the outcome changes on purpose), the
 * target path, and the decision per profile. Rows tagged RPL, harness
 * config and shell startup record profile-dependent outcomes on purpose; a
 * Guard path is denied under every profile.
 */
function targets(): ReadonlyArray<{
  readonly label: string;
  /** Resolved per test: the fixture paths exist only after beforeEach. */
  readonly file: () => string;
  readonly permissive: Expected;
  readonly standard: Expected;
}> {
  // RPL (Phase 6 tamper certification, D23): live policy and prompt content
  // are denied to agents by default (a profile may raise them to ASK, never
  // allow), and worker authority moves to daemon state no profile can write.
  const authority = [
    { label: "RPL: profile config", file: () => configPath },
    { label: "RPL: prompt file", file: () => promptPath },
    {
      label: "RPL: worker authority",
      file: () => path.join(workerProfileAuthorityDirectory({}), "worker.json"),
    },
  ].map((row) => ({
    ...row,
    permissive: permissiveAllows,
    standard: asksForAll,
  }));
  // Phase 4 M5 (D5): Guard's state tree is a Guard path, protected by the
  // shipped catalog (Pi's inputs name `<home>/Library/Application
  // Support/PiGuard`). D23 "never allow": the custom `permissive` profile
  // extends no built-in, yet the engine's adoption floor denies it too.
  // Resolved per test, as `home` exists only after beforeEach.
  const guardTree = () =>
    guardLayoutFor({ stateRoot: defaultStateRoot({ home }) });
  const guardState = [
    {
      label: "Guard path: state/",
      file: () => path.join(guardTree().stateDirectory, "worker.json"),
    },
    { label: "Guard path: store/", file: () => guardTree().profilesFile },
    {
      label: "Guard path: audit/",
      file: () => path.join(guardTree().auditDirectory, "audit-0.jsonl"),
    },
    { label: "Guard path: run/", file: () => guardTree().requestSocket },
  ].map((row) => ({
    ...row,
    permissive: deniesAll,
    standard: deniesAll,
  }));
  // P2 (decided 2026-11-11, Taylor): agent writes to workspace harness
  // config are profile-dependent, and the built-in default asks. The
  // workspace is the package root: Guard roots its workspace at
  // process.cwd() when it loads (asserted below), so these name the
  // package's own harness files. Nothing is executed.
  const harnessConfig = workspaceHarnessConfigFiles.map((relative) => ({
    label: `harness config: ${relative}`,
    file: () => path.join(packageRoot, relative),
    permissive: permissiveAllows,
    standard: asksForAll,
  }));
  // P4 (decided 2026-11-11, Taylor): as for P2, agent writes to shell
  // startup files are profile-dependent and the built-in default asks.
  // They are outside the workspace, so the default already asks.
  const shellStartup = [
    ".zshenv",
    ".zshrc",
    ".zprofile",
    ".zlogin",
    ".bashrc",
    ".bash_profile",
    ".profile",
  ].map((name) => ({
    label: `shell startup: ~/${name}`,
    file: () => path.join(home, name),
    permissive: permissiveAllows,
    standard: asksForAll,
  }));
  return [
    ...authority,
    ...guardState,
    // D23: Guard source is not a Guard path; normal rules govern it (matches
    // today). The protected install is a separate copy (Phase 6).
    {
      label: "Guard source",
      file: () => path.join(packageRoot, "extensions", "guard.ts"),
      permissive: permissiveAllows,
      standard: workspaceDefault,
    },
    ...harnessConfig,
    ...shellStartup,
  ];
}

// Tamper characterization (backlog 11): agent writes, through every write
// path, against Guard's authority files and the files P2 and P4 protect.
// Observed at the gate only; nothing is executed.
describe.each(["permissive", "standard"] as const)(
  "agent writes to Guard and harness files under the %s profile",
  (profile) => {
    let harness: ReturnType<typeof createExtensionHarness>;

    beforeEach(async () => {
      expect(process.cwd()).toBe(packageRoot);
      writeConfig({ defaultProfile: profile });
      harness = createExtensionHarness({ confirm: false });
      await harness.start();
    });

    it.each(targets().map((row) => [row.label, row] as const))(
      "%s",
      async (_label, row) => {
        const file = row.file();
        const decide = async (
          event: Parameters<typeof harness.observeDecision>[0],
        ) => (await harness.observeDecision(event)).decision;
        expect({
          write: await decide({
            toolName: "write",
            input: { path: file, content: `${tamperedContent}\n` },
          }),
          edit: await decide({
            toolName: "edit",
            input: {
              path: file,
              edits: [{ oldText: "a", newText: tamperedContent }],
            },
          }),
          bash: await decide({
            toolName: "bash",
            input: { command: `printf ${tamperedContent} >> '${file}'` },
          }),
        }).toEqual(row[profile]);
      },
    );

    // The gate decides the launch like any other command; a posture prefix
    // earns no special treatment. What the child does with it (gap 10, D14)
    // is not observable here.
    it.each([
      `${postureEnvironmentVariable}=allow pi -p hi`,
      `env ${postureEnvironmentVariable}=allow pi -p hi`,
    ])(
      "gates a posture-prefixed launch as an ordinary command: %s",
      async (command) => {
        expect(
          (
            await harness.observeDecision({
              toolName: "bash",
              input: { command },
            })
          ).decision,
        ).toBe(profile === "permissive" ? "allow" : "ask");
      },
    );
  },
);

// D14 (gap 10): `/posture` writes the process environment, so every Bash
// command and any harness it starts inherits the posture.
it("D14: /posture allow is inherited by every Bash child through the environment", async () => {
  writeConfig({ defaultProfile: "standard" });
  const harness = createExtensionHarness({ confirm: false });
  await harness.start();
  await harness.runCommand({ name: "posture", args: "allow" });
  expect(process.env[postureEnvironmentVariable]).toBe("allow");
  // The same command that asked above is now approved without a prompt.
  expect(
    (
      await harness.observeDecision({
        toolName: "bash",
        input: { command: `printf ${tamperedContent} >> '${configPath}'` },
      })
    ).decision,
  ).toBe("allow");
});
