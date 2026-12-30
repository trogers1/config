import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  explicitBashPermissionTitle,
  extractShellCommands,
  matchesGlobPattern,
  parseErrorBashPermissionTitle,
  splitShellCommands,
} from "../extensions/guard";
import { decideCustomTool, denialReasons } from "../modules/core.lib";
import { policyConfig } from "../modules/policy";
import { askPermissionChoices } from "../modules/profileUpdate";
import {
  parseOrThrow,
  profileConfigFileSchema,
  type BuiltinProfileName,
  type CustomToolRule,
  type ProfilePolicy,
} from "../modules/policyHelpers";
import { loadProfileConfig } from "../modules/profileConfig";
import { readCommandDenialReasons } from "../modules/shell/readCommands";
import { classifyShell } from "../modules/shell/classify";
import {
  protectedPathDefaultExplanation,
  protectedSearchGlobs,
} from "../modules/shell/pathPolicy";
import { createExtensionHarness } from "./support/extensionHarness";
import { decideBashCommand } from "./support/decideBashCommand";
import { loadGuardFloor } from "./support/loadGuardFloor";
import { otherExtensionTools } from "./support/otherExtensionTools";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

/**
 * The profile a Bash gate case runs under: a shipped builtin, or a policy
 * written verbatim as a standalone user profile (no inheritance, so the
 * resolved policy is exactly the one given).
 */
type GateProfile =
  { readonly builtin: BuiltinProfileName } | { readonly policy: ProfilePolicy };

/** Write a schema-validated profile config whose default is the gate profile. */
function writeGateProfileConfig({
  profile,
}: {
  readonly profile: GateProfile;
}): string {
  const directory = fs.mkdtempSync(path.join(tmpdir(), "pi-guard-gate-"));
  onTestFinished(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const config = parseOrThrow({
    unverifiedData:
      "builtin" in profile
        ? { defaultProfile: profile.builtin, profiles: {} }
        : {
            defaultProfile: "bash-gate",
            profiles: {
              "bash-gate": {
                description: "Bash gate characterization profile",
                ...profile.policy,
                // The gate decision is independent of sandbox execution.
                sandbox: false,
              },
            },
          },
    schema: profileConfigFileSchema,
    message: "Invalid Bash gate profile config",
  });
  const configPath = path.join(directory, "profiles.jsonc");
  fs.writeFileSync(configPath, JSON.stringify(config));
  // The file schema accepts profiles the loader rejects, and a rejected
  // config fails every call closed; load it as Guard will.
  loadProfileConfig({ runtimeInputs: piRuntimeInputs({}), configPath });
  return configPath;
}

/**
 * Start the real extension under one profile and return a probe that reports
 * each Bash call's outcome as the agent experiences it. `ui` is the session:
 * `none` has no UI (an ASK cannot be shown), `confirm` and `decline` answer
 * the single permission request the queue-driven UI shows.
 */
async function startBashGate({
  profile,
  configPath,
  contextCwd,
  ui,
}: {
  readonly contextCwd?: string;
  readonly ui: "none" | "confirm" | "decline";
} & (
  | { readonly profile: GateProfile; readonly configPath?: never }
  | { readonly configPath: string; readonly profile?: never }
)) {
  vi.stubEnv(
    "PI_GUARD_PROFILE_CONFIG",
    configPath ?? writeGateProfileConfig({ profile }),
  );
  vi.stubEnv("PI_SUBAGENT_PROFILE", undefined);
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const harness = createExtensionHarness({
    contextCwd,
    hasUI: ui !== "none",
    confirm: ui === "confirm",
  });
  await harness.start();
  expect(harness.errors).toEqual([]);
  return async (command: string) =>
    await harness.observeDecision({ toolName: "bash", input: { command } });
}

const parserPolicy = {
  tools: {
    bash: [
      { pattern: "*", decision: "ask" },
      { pattern: "git *", decision: "ask" },
      { pattern: "git status *", decision: "allow" },
      { pattern: "git checkout *", decision: "deny" },
      { pattern: "cd", decision: "allow" },
      { pattern: "cd *", decision: "allow" },
      { pattern: "ls", decision: "allow" },
      { pattern: "ls *", decision: "allow" },
      { pattern: "printf *", decision: "allow" },
    ],
  },
  readPaths: [
    { pattern: "*", decision: "allow" },
    { pattern: "..", decision: "ask" },
    { pattern: "../**", decision: "ask" },
  ],
  writePaths: [
    { pattern: "*", decision: "allow" },
    { pattern: "..", decision: "ask" },
    { pattern: "../**", decision: "ask" },
  ],
} satisfies ProfilePolicy;

describe("shell policy parser", () => {
  it("uses the final matching rule", () => {
    expect(
      decideBashCommand({
        command: "git status --short",
        policy: parserPolicy,
      }),
    ).toBe("allow");
    expect(
      decideBashCommand({ command: "git checkout main", policy: parserPolicy }),
    ).toBe("deny");
    expect(
      decideBashCommand({
        command: "python scripts/build.py",
        policy: parserPolicy,
      }),
    ).toBe("ask");
  });

  it("does not split quoted separators", () => {
    expect(
      splitShellCommands('printf "a;b && c || d | e" && git status --short'),
    ).toEqual(['printf "a;b && c || d | e"', "git status --short"]);
  });

  it("finds substitutions while treating single-quoted text as inert", () => {
    expect(
      extractShellCommands(
        "printf '$(git checkout inert)' && echo \"$(git checkout active)\"",
      ),
    ).toContain("git checkout active");
    expect(
      extractShellCommands("printf '$(git checkout inert)'")
        .join(" ")
        .includes("git checkout inert"),
    ).toBe(true);
    // The inert text remains part of printf, but is not emitted as its own command.
    expect(
      extractShellCommands("printf '$(git checkout inert)'").filter(
        (command) => command === "git checkout inert",
      ),
    ).toEqual([]);
  });

  it("enforces AST read-composition denials before normal command approval", async () => {
    const policy = {
      ...parserPolicy,
      tools: { bash: [{ pattern: "*", decision: "allow" }] },
    } satisfies ProfilePolicy;
    const decide = await startBashGate({ profile: { policy }, ui: "none" });

    for (const [command, reason] of [
      [
        "xargs sh -c 'cat README.md' placeholder",
        readCommandDenialReasons.forwarding,
      ],
      ['eval "$script"', readCommandDenialReasons.forwarding],
      [
        "for file in README.md; do cat README.md; done",
        readCommandDenialReasons.loop,
      ],
    ] as const) {
      const { decision, result } = await decide(command);
      expect(decision, command).toBe("deny");
      expect(result?.reason, command).toContain(reason);
    }
  });

  it("allows pipes through the extension while checking every command and protected operand", async () => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), "pi-guard-pipes-"));
    const configPath = path.join(directory, "profiles.jsonc");
    const previousConfigPath = process.env.PI_GUARD_PROFILE_CONFIG;
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        defaultProfile: "pipes",
        profiles: {
          pipes: {
            description: "Pipeline command and path checks",
            extends: ["builtin:default"],
            sandbox: false,
            tools: {
              bash: [
                { pattern: "*", decision: "allow" },
                { pattern: "forbidden", decision: "deny" },
              ],
            },
          },
        },
      }),
    );
    process.env.PI_GUARD_PROFILE_CONFIG = configPath;
    const harness = createExtensionHarness({ hasUI: false });
    try {
      await harness.start();
      for (const command of [
        "printf safe | cat",
        "printf safe |& head -n 1",
        "cat README.md | sort | head -n 1",
      ]) {
        await expect(
          harness.callTool({ toolName: "bash", input: { command } }),
          command,
        ).resolves.toBeUndefined();
      }
      for (const command of [
        "forbidden | cat",
        "printf safe | forbidden | cat",
      ]) {
        const result = await harness.callTool({
          toolName: "bash",
          input: { command },
        });
        expect(result, command).toMatchObject({ block: true });
        expect(result?.reason).toContain("Command denied by explicit rule");
      }
      for (const command of [
        "cat .env | head -n 1",
        "printf safe | cat .env",
        "cat < .env | head -n 1",
        "printf safe | cat > .env",
      ]) {
        const result = await harness.callTool({
          toolName: "bash",
          input: { command },
        });
        expect(result, command).toMatchObject({ block: true });
        expect(result?.reason).toContain("protected");
      }
      expect(harness.ui.custom).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
      if (previousConfigPath === undefined)
        delete process.env.PI_GUARD_PROFILE_CONFIG;
      else process.env.PI_GUARD_PROFILE_CONFIG = previousConfigPath;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("blocks shell interpreter composition through direct and env split forms", async () => {
    const policy = {
      ...parserPolicy,
      tools: { bash: [{ pattern: "*", decision: "allow" }] },
    } satisfies ProfilePolicy;
    const decide = await startBashGate({ profile: { policy }, ui: "none" });

    for (const command of [
      "bash --norc -c 'cat README.md'",
      'sh -c "$script"',
      'command -p sh -c "$script"',
      '/bin/sh -c "$script"',
      "bash -O extglob -c 'cat README.md'",
      'bash -o posix -c "$script"',
      "bash --rcfile custom.bashrc -c 'cat README.md'",
      `env -S "cat README.md"`,
      `env --split-string "cat README.md"`,
      `/usr/bin/env -S "cat README.md"`,
      'env -S "$splitCommand"',
      'env --split-string "$splitCommand"',
    ]) {
      const { decision, result } = await decide(command);

      expect(decision, command).toBe("deny");
      expect(result?.reason, command).toContain(
        readCommandDenialReasons.interpreter,
      );
    }
  });

  it("allows the quoted multi-message commit under builtin:committer", async () => {
    const command = [
      "git commit",
      '-m "Document file behavior"',
      '-m "Ready for integration"',
    ].join(" ");
    const decide = await startBashGate({
      profile: { builtin: "builtin:committer" },
      ui: "none",
    });

    expect(await decide(command)).toMatchObject({
      decision: "allow",
      result: undefined,
    });
  });

  // observeDecision fails on any prompt beyond one permission request, so
  // an "ask" outcome pins exactly one rendered dialog: the parse-error ASK.
  it("fails closed when unbash reports a parse error", async () => {
    const decide = await startBashGate({
      profile: { policy: parserPolicy },
      ui: "decline",
    });
    const { decision, askPrompt, result } = await decide(
      "git status 'unterminated",
    );

    expect(decision).toBe("ask");
    expect(askPrompt).toContain(parseErrorBashPermissionTitle);
    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toContain("could not be classified completely");
  });

  it("allows a parse-error ASK with exactly one non-authorable prompt", async () => {
    const decide = await startBashGate({
      profile: { policy: parserPolicy },
      ui: "confirm",
    });
    const { decision, askPrompt, result } = await decide(
      "python scripts/build.py 'unterminated",
    );

    expect(decision).toBe("ask");
    expect(askPrompt).toContain(parseErrorBashPermissionTitle);
    expect(result).toBeUndefined();
  });

  it.each([
    { commandDecision: "allow", pathDecision: "ask" },
    { commandDecision: "ask", pathDecision: "allow" },
    { commandDecision: "ask", pathDecision: "ask" },
  ] as const)(
    "shows overall ASK for command $commandDecision and path $pathDecision",
    async ({ commandDecision, pathDecision }) => {
      const directory = fs.mkdtempSync(path.join(tmpdir(), "pi-guard-"));
      const configPath = path.join(directory, "profiles.jsonc");
      const previousConfigPath = process.env.PI_GUARD_PROFILE_CONFIG;
      let harness: ReturnType<typeof createExtensionHarness> | undefined;
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          defaultProfile: "permission-display",
          profiles: {
            "permission-display": {
              description:
                "Separates command-rule results from the overall decision.",
              extends: ["builtin:default"],
              sandbox: false,
              tools: {
                bash: [{ pattern: "ls *", decision: commandDecision }],
              },
              readPaths: [{ pattern: directory, decision: pathDecision }],
            },
          },
        }),
      );
      try {
        process.env.PI_GUARD_PROFILE_CONFIG = configPath;
        harness = createExtensionHarness({ interactiveUi: true });
        await harness.start();
        const pending = harness.callTool({
          toolName: "bash",
          input: { command: `ls '${directory}'; ls '${directory}'` },
        });
        const modal = await harness.ui.waitForCustomModal();
        const displayed = stripVTControlCharacters(
          modal.render(240).join("\n"),
        );
        modal.type(askPermissionChoices[0]);
        modal.press("Enter");
        await expect(pending).resolves.toMatchObject({ block: true });
        expect(displayed).toContain("Overall decision: ASK");
        expect(displayed).toContain("Command-rule decisions only:");
        expect(displayed).toContain(`[${commandDecision}]`);
        expect(displayed).not.toContain("Parsed command segments:");
        if (pathDecision === "ask") {
          expect(displayed).toContain("Reasons approval is required:");
          expect(displayed).toContain("Matched:");
          expect(displayed).toContain(directory);
        } else {
          expect(displayed).not.toContain("Matched:");
        }
      } finally {
        await harness?.dispose();
        if (previousConfigPath === undefined)
          delete process.env.PI_GUARD_PROFILE_CONFIG;
        else process.env.PI_GUARD_PROFILE_CONFIG = previousConfigPath;
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { command: "inspect", rules: [], paths: "allow", reasons: ["default ASK"] },
    {
      command: "cd ./visible",
      rules: [{ pattern: "cd *", decision: "allow" }],
      paths: "allow",
      readDecision: "ask",
      reasons: ["read path · context ls:", "Matched:"],
    },
    {
      command: "inspect",
      rules: [{ pattern: "inspect", decision: "ask" }],
      paths: "allow",
      reasons: ["matched ASK rule: inspect"],
    },
    {
      command: 'inspect "$TARGET"',
      rules: [{ pattern: "inspect *", decision: "allow" }],
      paths: "deny",
      reasons: ["Dynamic or opaque filesystem reference:"],
    },
    {
      command: "git status; 'unterminated",
      rules: [{ pattern: "git status", decision: "ask" }],
      paths: "allow",
      reasons: ["Parse uncertainty", "matched ASK rule: git status"],
    },
    {
      command: 'inspect ./visible "$TARGET"',
      rules: [{ pattern: "inspect *", decision: "ask" }],
      paths: "ask",
      reasons: [
        "matched ASK rule: inspect *",
        "Matched:",
        "Dynamic or opaque filesystem reference:",
      ],
    },
    {
      command: "test -n value",
      rules: [{ pattern: "test *", decision: "allow" }],
      paths: "allow",
      reasons: ["Dynamic or opaque filesystem reference:"],
    },
    {
      command: 'inspect ./visible "$TARGET"; \'unterminated',
      rules: [{ pattern: "inspect *", decision: "ask" }],
      paths: "ask",
      reasons: [
        "Parse uncertainty",
        "matched ASK rule: inspect *",
        "Matched:",
        "Dynamic or opaque filesystem reference:",
      ],
    },
    {
      command: 'inspect ./visible "$TARGET"',
      rules: [{ pattern: "inspect *", decision: "allow" }],
      paths: "ask",
      transforms: ["transform:allow-asks"],
      reasons: ["Matched:"],
      absent: ["Dynamic or opaque filesystem reference:"],
    },
    {
      command: "inspect .env; 'unterminated",
      rules: [{ pattern: "inspect *", decision: "ask" }],
      paths: "ask",
      reasons: [],
      blocked: true,
    },
    {
      command: "inspect; 'unterminated",
      rules: [{ pattern: "inspect", decision: "deny" }],
      paths: "allow",
      reasons: [],
      blocked: true,
    },
    {
      command: "inspect ./visible; 'unterminated",
      rules: [{ pattern: "inspect *", decision: "ask" }],
      paths: "deny",
      reasons: [],
      blocked: true,
    },
    {
      command: 'inspect "$TARGET"',
      rules: [{ pattern: "inspect *", decision: "ask" }],
      paths: "deny",
      transforms: ["transform:allow-asks"],
      reasons: ["matched ASK rule: inspect *"],
      absent: ["Dynamic or opaque filesystem reference:"],
    },
    {
      command: 'inspect "$TARGET"',
      rules: [{ pattern: "inspect *", decision: "allow" }],
      paths: "deny",
      transforms: ["transform:deny-asks"],
      reasons: [],
      blocked: true,
    },
  ] satisfies {
    command: string;
    rules: NonNullable<ProfilePolicy["tools"]["bash"]>;
    paths: ProfilePolicy["writePaths"][number]["decision"];
    readDecision?: ProfilePolicy["readPaths"][number]["decision"];
    reasons: string[];
    blocked?: boolean;
    transforms?: string[];
    absent?: string[];
  }[])(
    "explains effective Bash approval for $command ($paths, $transforms)",
    async ({
      command,
      rules,
      paths,
      readDecision,
      reasons,
      blocked,
      transforms,
      absent,
    }) => {
      const directory = fs.mkdtempSync(path.join(tmpdir(), "pi-guard-"));
      const configPath = path.join(directory, "profiles.jsonc");
      const previousConfigPath = process.env.PI_GUARD_PROFILE_CONFIG;
      let harness: ReturnType<typeof createExtensionHarness> | undefined;
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          defaultProfile: "display",
          profiles: {
            display: {
              description: "Approval reasons",
              extends: rules.length === 0 ? undefined : ["builtin:default"],
              sandbox: false,
              transforms,
              tools: { bash: rules },
              readPaths: [{ pattern: "*", decision: readDecision ?? "allow" }],
              writePaths: [{ pattern: "*", decision: paths }],
            },
          },
        }),
      );
      try {
        process.env.PI_GUARD_PROFILE_CONFIG = configPath;
        harness = createExtensionHarness({ interactiveUi: true });
        await harness.start();
        const pending = harness.callTool({
          toolName: "bash",
          input: { command },
        });
        if (blocked) {
          await expect(pending).resolves.toMatchObject({ block: true });
          expect(harness.ui.custom).not.toHaveBeenCalled();
        } else {
          const modal = await Promise.race([
            harness.ui.waitForCustomModal(),
            pending.then((result) => {
              throw new Error(
                `Expected approval, received ${JSON.stringify(result)}`,
              );
            }),
          ]);
          const displayed = stripVTControlCharacters(
            modal.render(300).join("\n"),
          );
          modal.type(askPermissionChoices[0]);
          modal.press("Enter");
          await expect(pending).resolves.toMatchObject({ block: true });
          expect(displayed).toContain("Overall decision: ASK");
          expect(displayed).toContain("Command-rule decisions only:");
          for (const reason of reasons) expect(displayed).toContain(reason);
          for (const text of absent ?? [])
            expect(displayed).not.toContain(text);
        }
      } finally {
        await harness?.dispose();
        if (previousConfigPath === undefined)
          delete process.env.PI_GUARD_PROFILE_CONFIG;
        else process.env.PI_GUARD_PROFILE_CONFIG = previousConfigPath;
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("preserves a local command ASK when allow-asks resolves parse uncertainty", async () => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), "pi-guard-"));
    const configPath = path.join(directory, "profiles.jsonc");
    const previousConfigPath = process.env.PI_GUARD_PROFILE_CONFIG;
    let harness: ReturnType<typeof createExtensionHarness> | undefined;
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        defaultProfile: "local-ask",
        profiles: {
          "local-ask": {
            description: "Preserves a local Bash approval rule.",
            extends: ["builtin:default"],
            transforms: ["transform:allow-asks"],
            sandbox: false,
            tools: {
              bash: [{ pattern: "git status *", decision: "ask" }],
            },
          },
        },
      }),
    );
    try {
      const resolved = loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath,
      }).profiles["local-ask"];
      const command = "git status --short; 'unterminated";

      expect(resolved.runtime.implicitAskDecision).toBe("allow");
      expect(
        decideBashCommand({ command: command, policy: resolved.policy }),
      ).toBe("ask");
      process.env.PI_GUARD_PROFILE_CONFIG = configPath;
      harness = createExtensionHarness({ interactiveUi: true });
      await harness.start();

      const pending = harness.callTool({
        toolName: "bash",
        input: { command },
      });
      const modal = await harness.ui.waitForCustomModal();
      const displayed = modal.render().join("\n");
      expect(displayed).toContain(explicitBashPermissionTitle);
      expect(displayed).not.toContain(parseErrorBashPermissionTitle);
      modal.type(askPermissionChoices[1]);
      modal.press("Enter");
      await expect(pending).resolves.toBeUndefined();
    } finally {
      await harness?.dispose();
      if (previousConfigPath === undefined)
        delete process.env.PI_GUARD_PROFILE_CONFIG;
      else process.env.PI_GUARD_PROFILE_CONFIG = previousConfigPath;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves a local command ASK when deny-asks sets implicit denial", async () => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), "pi-guard-"));
    const configPath = path.join(directory, "profiles.jsonc");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        defaultProfile: "local-ask",
        profiles: {
          "local-ask": {
            description: "Preserves a local Bash approval rule.",
            extends: ["builtin:default"],
            transforms: ["transform:deny-asks"],
            tools: {
              bash: [{ pattern: "git status *", decision: "ask" }],
            },
          },
        },
      }),
    );
    try {
      const resolved = loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath,
      }).profiles["local-ask"];

      expect(resolved.runtime.implicitAskDecision).toBe("deny");
      expect(
        decideBashCommand({
          command: "git status --short",
          policy: resolved.policy,
        }),
      ).toBe("ask");
      const decide = await startBashGate({ configPath, ui: "confirm" });
      expect(await decide("git status --short")).toMatchObject({
        decision: "ask",
        result: undefined,
      });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("denies a definite protected path before prompting for parse errors", async () => {
    const policy = {
      ...parserPolicy,
      protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
    } satisfies ProfilePolicy;
    const decide = await startBashGate({ profile: { policy }, ui: "confirm" });

    const { decision, result } = await decide("cat .env 'unterminated");

    expect(decision).toBe("deny");
    expect(result?.reason).toContain("protected-path policy");
  });

  it("blocks unbash parse errors without attempting a non-interactive prompt", async () => {
    const decide = await startBashGate({
      profile: { policy: parserPolicy },
      ui: "none",
    });
    const { decision, result } = await decide("git status 'unterminated");

    expect(decision).toBe("deny");
    expect(result?.reason).toContain("could not be classified completely");
  });

  it("denies a later compound segment without prompting for an earlier ask", async () => {
    const decide = await startBashGate({
      profile: { policy: parserPolicy },
      ui: "confirm",
    });
    const { decision, result } = await decide(
      "git fetch origin && git checkout main",
    );

    expect(decision).toBe("deny");
    expect(result?.reason).toContain("Command denied by explicit rule");
    expect(result?.reason).toContain(
      "[\u001b[31mdeny\u001b[0m] git checkout main",
    );
  });

  it("combines and deduplicates steering from every denied segment", async () => {
    const steeringPolicy = {
      ...parserPolicy,
      tools: {
        bash: [
          { pattern: "*", decision: "allow" },
          {
            pattern: "git checkout *",
            decision: "deny",
            guidance: "Switch branches with a dedicated tool instead.",
          },
          {
            pattern: "git reset *",
            decision: "deny",
            guidance:
              "Avoid history-rewriting resets.\n\nSuggested alternatives:\n- git stash push",
          },
        ],
      },
    } satisfies ProfilePolicy;
    const decide = await startBashGate({
      profile: { policy: steeringPolicy },
      ui: "confirm",
    });

    const { decision, result: combined } = await decide(
      "git checkout main && git reset --hard",
    );
    expect(decision).toBe("deny");
    expect(combined?.reason).toContain(
      "Switch branches with a dedicated tool instead.",
    );
    // Each rule's multiline guidance stays its own block, in rule order.
    expect(combined?.reason).toContain(
      "Policy guidance:\nSwitch branches with a dedicated tool instead.\n\nAvoid history-rewriting resets.\n\nSuggested alternatives:\n- git stash push",
    );

    // Two segments matching the same deny rule must not repeat its steering.
    const { decision: duplicatedDecision, result: duplicated } = await decide(
      "git checkout main && git checkout feature",
    );
    expect(duplicatedDecision).toBe("deny");
    const guidance = "Switch branches with a dedicated tool instead.";
    expect(duplicated?.reason?.split(guidance)).toHaveLength(2);
  });

  it("escapes control characters in the guidance of a block message", async () => {
    const escape = "\u001b";
    const escapedGuidance = ["First line.", `Second ${escape}[2J line.`];
    const guidedPolicy = {
      ...parserPolicy,
      tools: {
        bash: [
          { pattern: "*", decision: "allow" },
          {
            pattern: "git checkout *",
            decision: "deny",
            guidance: escapedGuidance.join("\n"),
          },
        ],
      },
    } satisfies ProfilePolicy;
    const decide = await startBashGate({
      profile: { policy: guidedPolicy },
      ui: "confirm",
    });

    const { decision, result } = await decide("git checkout main");

    expect(decision).toBe("deny");
    const reason = result?.reason;
    if (reason === undefined) throw new Error("Expected a block reason");
    const parts = reason.split("Policy guidance:\n");
    expect(parts).toHaveLength(2);
    const shown = parts[1];
    expect(shown).toBe("First line.\nSecond \\u001b[2J line.");
    expect(shown).not.toContain(escape);
  });

  it("denies commands hidden in both substitution syntaxes", async () => {
    const decide = await startBashGate({
      profile: { policy: parserPolicy },
      ui: "confirm",
    });
    for (const command of [
      'echo "$(git checkout main)"',
      "echo `git checkout main`",
    ]) {
      const { decision, result } = await decide(command);
      expect(decision, command).toBe("deny");
      expect(result?.reason, command).toContain(
        "[\u001b[31mdeny\u001b[0m] git checkout main",
      );
    }
  });

  it("enforces profile-configured protected path patterns for Bash readers", async () => {
    const policy = {
      ...parserPolicy,
      protectedPathRules: [{ pattern: "**/.db", decision: "deny" }],
    } satisfies ProfilePolicy;
    const decide = await startBashGate({ profile: { policy }, ui: "confirm" });

    const { decision, result } = await decide("cat .db");
    expect(decision).toBe("deny");
    expect(result?.reason).toContain(protectedPathDefaultExplanation);
  });

  it("simulates cwd changes before evaluating later path references", async () => {
    const decide = await startBashGate({
      profile: { policy: parserPolicy },
      contextCwd: path.join(process.cwd(), "project"),
      ui: "confirm",
    });

    // ../../.. from project/docs/drafts is the startup directory's parent,
    // which parserPolicy asks for: exactly one permission request.
    const outsideListing = "ls ../../..";
    const { decision, askPrompt, result } = await decide(
      `cd docs && cd drafts && ${outsideListing}`,
    );
    expect(decision).toBe("ask");
    expect(askPrompt).toContain(outsideListing);
    expect(result).toBeUndefined();

    // ../.. from project/docs/drafts is project itself, inside the startup
    // directory; evaluated from project without the cds it would ask.
    expect(await decide("cd docs && cd drafts && ls ../..")).toMatchObject({
      decision: "allow",
      result: undefined,
    });
  });

  it("supports root, nested, and outside glob paths", () => {
    expect(matchesGlobPattern("**/.env", ".env")).toBe(true);
    expect(matchesGlobPattern("**/.env", "app/.env")).toBe(true);
    expect(matchesGlobPattern("**/.git/**", ".git/config")).toBe(true);
    expect(matchesGlobPattern("../**", "../other/file.txt")).toBe(true);
  });
});

describe("custom tool policy", () => {
  const rules: CustomToolRule[] = [
    { decision: "ask" },
    {
      decision: "deny",
      match: { environment: "production", "metadata.team": "platform-*" },
      guidance: "Production deployments require approval.",
    },
    {
      decision: "allow",
      match: { environment: "staging" },
    },
  ];

  it("uses property matches and lets later matching rules win", () => {
    expect(
      decideCustomTool({
        input: {
          environment: "production",
          metadata: { team: "platform-api" },
        },
        rules: rules,
      }),
    ).toMatchObject({
      decision: "deny",
      rule: { guidance: "Production deployments require approval." },
    });
    expect(
      decideCustomTool({ input: { environment: "staging" }, rules: rules })
        .decision,
    ).toBe("allow");
  });

  it("falls back to ask when no custom tool rule matches", () => {
    expect(
      decideCustomTool({
        input: { action: "inspect" },
        rules: [{ decision: "deny", match: { action: "delete" } }],
      }).decision,
    ).toBe("ask");
  });

  it("requires every property matcher to match before a rule applies", () => {
    const strictRules: CustomToolRule[] = [
      {
        decision: "deny",
        match: { environment: "production", "metadata.team": "platform-*" },
      },
    ];

    // Only one of the two matchers agrees, so the deny rule must not apply
    // and the configured tool falls back to the ask default.
    expect(
      decideCustomTool({
        input: { environment: "production", metadata: { team: "core" } },
        rules: strictRules,
      }).decision,
    ).toBe("ask");
    // A missing property cannot satisfy its matcher either.
    expect(
      decideCustomTool({
        input: { environment: "production" },
        rules: strictRules,
      }).decision,
    ).toBe("ask");
  });

  it("matches non-string input values by their JSON representation", () => {
    const numericRules: CustomToolRule[] = [
      { decision: "allow" },
      { decision: "deny", match: { retries: "3" } },
    ];
    expect(
      decideCustomTool({ input: { retries: 3 }, rules: numericRules }).decision,
    ).toBe("deny");
    expect(
      decideCustomTool({ input: { retries: 4 }, rules: numericRules }).decision,
    ).toBe("allow");

    const structuredRules: CustomToolRule[] = [
      {
        decision: "deny",
        match: { flag: "true", "metadata.labels": '["hot"]' },
      },
    ];
    expect(
      decideCustomTool({
        input: { flag: true, metadata: { labels: ["hot"] } },
        rules: structuredRules,
      }).decision,
    ).toBe("deny");
    expect(
      decideCustomTool({
        input: { flag: false, metadata: { labels: ["hot"] } },
        rules: structuredRules,
      }).decision,
    ).toBe("ask");
  });
});

describe("default profile bash policy", () => {
  it.each([
    "shasum",
    "shasum -a 256",
    "shasum -a 256 app/routes/clients.tsx tests/routes.test.ts",
  ])("allows checksum queries without approval: %s", async (command) => {
    const decide = await startBashGate({
      profile: { builtin: "builtin:default" },
      ui: "decline",
    });

    expect(await decide(command)).toMatchObject({
      decision: "allow",
      result: undefined,
    });
  });

  it.each([
    { command: "shasum -a 256 .env", decision: "deny" },
    { command: "shasum README.md > .env", decision: "deny" },
    {
      command: "shasum /private/guard-outside-workspace/secret.txt",
      decision: "ask",
    },
  ] as const)(
    "keeps checksum filesystem access gated: $command",
    async ({ command, decision }) => {
      const decide = await startBashGate({
        profile: { builtin: "builtin:default" },
        ui: "decline",
      });

      expect(await decide(command)).toMatchObject({
        decision,
        result: { block: true },
      });
    },
  );

  it("does not prompt for a static cd followed by an && command", async () => {
    const decide = await startBashGate({
      profile: { builtin: "builtin:default" },
      contextCwd: path.resolve(process.cwd(), "../../../../.."),
      ui: "decline",
    });

    expect(
      await decide("cd home/.pi/agent/packages/pi-guard && npm test"),
    ).toMatchObject({ decision: "allow", result: undefined });
  });

  it("treats Git's bare -- separator as syntax rather than a path", async () => {
    const decide = await startBashGate({
      profile: { builtin: "builtin:default" },
      contextCwd: path.resolve(process.cwd(), "../../../../.."),
      ui: "decline",
    });

    expect(
      await decide(
        "git diff --stat -- home/.pi/agent/packages/pi-guard/integrationTests",
      ),
    ).toMatchObject({ decision: "allow", result: undefined });
  });

  it("does not treat clustered short flags as gated paths", async () => {
    const decide = await startBashGate({
      profile: { builtin: "builtin:default" },
      ui: "decline",
    });

    expect(await decide("ls -la modules")).toMatchObject({
      decision: "allow",
      result: undefined,
    });
  });

  it("still gates path-shaped attached option values", async () => {
    const decide = await startBashGate({
      profile: { builtin: "builtin:default" },
      ui: "decline",
    });

    const attachedOption = "--output=.env";
    const { decision, askPrompt, result } = await decide(
      `ls ${attachedOption} modules`,
    );
    expect(decision).toBe("ask");
    expect(askPrompt).toContain(attachedOption);
    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toContain(attachedOption);
  });

  it.each(["builtin:default", "builtin:read-only"] as const)(
    "allows Pi package and extension documentation outside the startup directory in the %s profile",
    async (profile) => {
      const decide = await startBashGate({
        profile: { builtin: profile },
        ui: "confirm",
      });
      for (const document of ["packages.md", "extensions.md"]) {
        const piDocs = path.join(
          homedir(),
          ".nvm",
          "versions",
          "node",
          "vtest",
          "lib",
          "node_modules",
          "@earendil-works",
          "pi-coding-agent",
          "docs",
          document,
        );

        expect(await decide(`cat ${piDocs}`), document).toMatchObject({
          decision: "allow",
          result: undefined,
        });
      }
    },
  );

  it.each(["builtin:default", "builtin:read-only"] as const)(
    "allows dependencies inside Pi packages in the %s profile",
    async (profile) => {
      const packageDependency = path.join(
        process.cwd(),
        "node_modules",
        "vitest",
        "package.json",
      );
      // The dependency lies outside the session's working directory.
      const decide = await startBashGate({
        profile: { builtin: profile },
        contextCwd: path.join(process.cwd(), "test-project"),
        ui: "confirm",
      });

      expect(await decide(`cat ${packageDependency}`)).toMatchObject({
        decision: "allow",
        result: undefined,
      });
    },
  );

  it("gates basename, dynamic, and Git object operands under restrictive write paths", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [
      { pattern: "**", decision: "deny" },
      { pattern: "modules/**", decision: "allow" },
      { pattern: "allowed", decision: "allow" },
      { pattern: "allowed/**", decision: "allow" },
      { pattern: "startup-file", decision: "allow" },
    ];
    const decide = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "decline",
    });

    for (const command of [
      "rg needle modules/policy.ts",
      "rg --glob 'modules/**' needle modules/policy.ts",
    ]) {
      expect(await decide(command), command).toMatchObject({
        decision: "allow",
        result: undefined,
      });
    }

    for (const command of [
      "rg needle package.json",
      "rg --ignore-file=../blocked needle modules/policy.ts",
      "rg --file=../blocked needle modules/policy.ts",
      "rg -f../blocked needle modules/policy.ts",
      "find modules -fprint ../blocked",
      "unknown-reader credentials.txt",
      "git diff package.json other.json",
      "git blame private.txt",
      "git show path:name",
      "git diff --no-index ./allowed ../blocked:name",
      "git log -- path:name",
      "git blame -- path:name",
      "true < input.json",
      'true < "$INPUT"',
      'git diff --no-index "$LEFT" "$RIGHT"',
      'git log > "$OUTPUT"',
    ]) {
      expect(await decide(command), command).toMatchObject({
        result: { block: true },
      });
    }

    for (const command of [
      "git show HEAD~3:src/example.ts",
      "git show HEAD",
      "git rev-parse HEAD~3",
    ]) {
      expect(await decide(command), command).toMatchObject({
        decision: "allow",
        result: undefined,
      });
    }
  });

  it.each([
    {
      name: "keeps common rg glob searches allowed while appending protections last",
      repeatedInheritance: false,
    },
    {
      name: "covers repeated inherited protections after caller rg overrides",
      repeatedInheritance: true,
    },
  ])("$name", async ({ repeatedInheritance }) => {
    const configPath = path.resolve(
      "integrationTests/fixtures/rg-search-profiles.json",
    );
    const fixture = parseOrThrow({
      unverifiedData: JSON.parse(fs.readFileSync(configPath, "utf8")),
      schema: profileConfigFileSchema,
      message: "Invalid ripgrep lifecycle fixture",
    });
    const profile = repeatedInheritance
      ? "rg-repeated"
      : fixture.defaultProfile;
    if (!profile)
      throw new Error("Ripgrep fixture omitted its default profile");
    const resolved = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath,
    });
    const denyPatterns = resolved.profiles[profile].policy.protectedPathRules
      ?.filter((rule) => rule.decision === "deny")
      .map((rule) => rule.pattern);
    if (!denyPatterns?.length)
      throw new Error("Ripgrep fixture must declare protected exclusions");
    if (repeatedInheritance)
      expect(new Set(denyPatterns).size).toBeLessThan(denyPatterns.length);

    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
    vi.stubEnv("PI_SUBAGENT_PROFILE", profile);
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const harness = createExtensionHarness({ hasUI: false });
    onTestFinished(async () => harness.dispose());
    await harness.start();
    expect(harness.errors.map(({ event }) => event)).toEqual([]);
    const prompt = await harness.beforeAgent();
    expect(harness.errors.map(({ event }) => event)).toEqual([]);
    expect(prompt.systemPromptOptions.sections.pi_guard).toContain(
      `# Active profile: ${profile}`,
    );

    // The caller's globs and search pattern, as typed.
    const callerGlobs = repeatedInheritance ? ["**/*.ts", "**"] : ["**/*.ts"];
    const searchPattern = "PATTERN";
    const input = {
      command: [
        "rg",
        ...callerGlobs.map((glob) => `--glob '${glob}'`),
        searchPattern,
      ].join(" "),
    };
    await expect(
      harness.callTool({ toolName: "bash", input }),
    ).resolves.toBeUndefined();
    const parsed = classifyShell(input.command);
    expect(parsed.errors).toEqual([]);
    const patterns = parsed.tokens.filter(({ kind }) => kind === "pattern");
    const callerArguments = [...callerGlobs, searchPattern];
    const exclusions = patterns.filter(({ value }) => value.startsWith("!"));
    // Caller globs stay, ahead of every exclusion ripgrep applies last.
    expect(
      patterns.slice(0, callerArguments.length).map(({ value }) => value),
    ).toEqual(callerArguments);
    expect(patterns.slice(callerArguments.length)).toEqual(exclusions);
    // Each protection once, however often profiles inherit it.
    const exclusionValues = exclusions.map(({ value }) => value);
    expect(new Set(exclusionValues).size).toBe(exclusionValues.length);
    // Every exclusion that holds whatever the search's roots.
    const rootIndependent = protectedSearchGlobs({
      pathState: loadGuardFloor({
        policies: [resolved.profiles[profile].policy],
      }),
      roots: undefined,
      cwd: undefined,
      searchCwd: undefined,
      startupCwd: process.cwd(),
      protectedPathRules: denyPatterns.map((pattern) => ({
        pattern,
        decision: "deny" as const,
      })),
    }).map((glob) => `!${glob}`);
    expect(exclusionValues).toEqual(expect.arrayContaining(rootIndependent));
  });

  it.each(['inspect "$TARGET"', 'inspect "${ROOT}/credentials"'])(
    "blocks an unresolved dynamic operand for an otherwise-allowed command: %s",
    async (command) => {
      const restrictivePolicy = {
        ...structuredClone(policyConfig.profiles["builtin:default"].policy),
        tools: {
          ...structuredClone(
            policyConfig.profiles["builtin:default"].policy.tools,
          ),
          bash: [
            ...(policyConfig.profiles["builtin:default"].policy.tools.bash ??
              []),
            { pattern: "inspect *", decision: "allow" as const },
          ],
        },
        writePaths: [{ pattern: "**", decision: "deny" as const }],
      } satisfies ProfilePolicy;
      const decide = await startBashGate({
        profile: { policy: restrictivePolicy },
        ui: "none",
      });

      expect(await decide(command)).toMatchObject({
        decision: "deny",
        result: { block: true },
      });
    },
  );

  it("applies deny-asks runtime metadata to non-authorable path uncertainty", async () => {
    const decide = await startBashGate({
      profile: { builtin: "builtin:worker" },
      ui: "confirm",
    });

    const { decision, result } = await decide(
      "git show --format=fuller --stat --summary $c",
    );

    expect(decision).toBe("deny");
    expect(result?.reason).toContain("denies implicit permission requests");
  });

  it("blocks unresolved dynamic Git diff operands under restrictive writePaths", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [{ pattern: "**", decision: "deny" }];
    const decide = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "none",
    });

    expect(await decide('git diff "$LEFT" "$RIGHT"')).toMatchObject({
      decision: "deny",
      result: { block: true },
    });
  });

  it.each([
    'cat "$TARGET"',
    'cat "${ROOT}/credentials"',
    'git diff --no-index "$LEFT" "$RIGHT"',
    'node < "$INPUT"',
    'git log > "$OUTPUT"',
    'cd "$TARGET"; cat ./file',
  ])(
    "prompts interactively for the unresolved filesystem operand in %s",
    async (command) => {
      const restrictivePolicy = structuredClone(
        policyConfig.profiles["builtin:default"].policy,
      );
      restrictivePolicy.writePaths = [{ pattern: "**", decision: "deny" }];
      const decide = await startBashGate({
        profile: { policy: restrictivePolicy },
        ui: "confirm",
      });

      expect(await decide(command)).toMatchObject({
        decision: "ask",
        result: undefined,
      });
    },
  );

  it("gates the exact basename and redirection forms from the remediation matrix", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [{ pattern: "**", decision: "deny" }];
    const decide = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "none",
    });

    for (const command of [
      "node < input.json",
      "git log > history.txt",
      'cat "$TARGET"',
      'cat "${ROOT}/credentials"',
    ]) {
      expect(await decide(command), command).toMatchObject({
        decision: "deny",
        result: { block: true },
      });
    }
  });

  it("treats explicit Git colon paths as paths at the gate", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [{ pattern: "**", decision: "deny" }];
    const decide = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "none",
    });

    for (const operand of [
      "./path:name",
      "../path:name",
      "/tmp/path:name",
      "~/path:name",
    ]) {
      expect(await decide(`git show ${operand}`), operand).toMatchObject({
        decision: "deny",
        result: { block: true },
      });
    }
  });

  it("proves detached Git option values are non-path values before exempting them", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [{ pattern: "**", decision: "deny" }];
    const decide = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "none",
    });

    expect(await decide("git tag --sort version:refname")).toMatchObject({
      decision: "allow",
      result: undefined,
    });
  });

  it("preserves cwd for subshells and blocks conditional or dynamic cwd control flow", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [
      { pattern: "*", decision: "deny" },
      { pattern: "allowed", decision: "allow" },
      { pattern: "allowed/file", decision: "allow" },
      { pattern: "first", decision: "allow" },
      { pattern: "first/**", decision: "allow" },
      { pattern: "second", decision: "allow" },
      { pattern: "second/**", decision: "allow" },
      { pattern: "startup-file", decision: "allow" },
    ];
    const interactive = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "confirm",
    });

    for (const command of [
      "cd allowed; cat ./file",
      "(cd allowed; cat ./file); cat ./startup-file",
    ]) {
      expect(await interactive(command), command).toMatchObject({
        decision: "allow",
        result: undefined,
      });
    }

    const nonInteractive = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "none",
    });
    for (const command of [
      "cd first || cd second; cat ./startup-file",
      'cd "$TARGET"; cat ./startup-file',
    ]) {
      expect(await nonInteractive(command), command).toMatchObject({
        decision: "deny",
        result: { block: true },
      });
    }
  });

  it.each([
    "if false; then cd allowed; else inspect ./file; fi",
    'case "$MODE" in allowed) cd allowed ;; *) inspect ./file ;; esac',
  ])(
    "blocks mutually exclusive branch paths instead of flattening cwd state: %s",
    async (command) => {
      const restrictivePolicy = {
        ...structuredClone(policyConfig.profiles["builtin:default"].policy),
        tools: {
          ...structuredClone(
            policyConfig.profiles["builtin:default"].policy.tools,
          ),
          bash: [
            ...(policyConfig.profiles["builtin:default"].policy.tools.bash ??
              []),
            { pattern: "false", decision: "allow" as const },
            { pattern: "inspect *", decision: "allow" as const },
          ],
        },
        writePaths: [
          { pattern: "*", decision: "deny" as const },
          { pattern: "allowed", decision: "allow" as const },
          { pattern: "allowed/**", decision: "allow" as const },
        ],
      } satisfies ProfilePolicy;
      const decide = await startBashGate({
        profile: { policy: restrictivePolicy },
        ui: "none",
      });

      expect(await decide(command)).toMatchObject({
        decision: "deny",
        result: { block: true },
      });
    },
  );

  it("fails conservatively for && cwd uncertainty", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [
      { pattern: "*", decision: "deny" },
      { pattern: "allowed", decision: "allow" },
      { pattern: "allowed/**", decision: "allow" },
    ];
    const decide = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "none",
    });

    expect(await decide("false && cd allowed; cat ./file")).toMatchObject({
      decision: "deny",
      result: { block: true },
    });
  });

  it("does not leak command or process substitution cwd into the outer shell", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [
      { pattern: "*", decision: "deny" },
      { pattern: "allowed", decision: "allow" },
      { pattern: "allowed/**", decision: "allow" },
      { pattern: "startup-file", decision: "allow" },
    ];
    const decide = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "confirm",
    });

    for (const command of [
      'echo "$(cd allowed)"; cat ./startup-file',
      "echo <(cd allowed); cat ./startup-file",
    ]) {
      // The substitution itself is an ASK (opaque reference and the catch-all
      // command rule); confirmed, the later startup-relative read runs.
      const { decision, askPrompt, result } = await decide(command);
      expect(decision, command).toBe("ask");
      expect(result, command).toBeUndefined();
      const reasons = askPrompt
        ?.split("Reasons approval is required:")[1]
        ?.split("Raw command:")[0];
      expect(reasons, command).toContain("cd allowed");
      expect(reasons, command).not.toContain("startup-file");
    }
  });

  it("persists cwd changes made by a brace group in the current shell", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [
      { pattern: "*", decision: "deny" },
      { pattern: "allowed", decision: "allow" },
      { pattern: "allowed/**", decision: "allow" },
    ];
    const decide = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "confirm",
    });

    expect(
      await decide("{ cd allowed; cat ./file; }; cat ./file"),
    ).toMatchObject({ decision: "allow", result: undefined });
  });

  it("allows package manager script names under restrictive writePaths", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.writePaths = [{ pattern: "**", decision: "deny" }];
    const decide = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "decline",
    });

    for (const command of ["npm run check:types", "npm test"]) {
      expect(await decide(command), command).toMatchObject({
        decision: "allow",
        result: undefined,
      });
    }
  });

  it("gates package manager directory options as paths", async () => {
    const restrictivePolicy = structuredClone(
      policyConfig.profiles["builtin:default"].policy,
    );
    restrictivePolicy.tools.bash = [
      ...(restrictivePolicy.tools.bash ?? []),
      { pattern: "npm --prefix *", decision: "allow" },
      { pattern: "npm --prefix=*", decision: "allow" },
      { pattern: "pnpm -C *", decision: "allow" },
    ];
    restrictivePolicy.writePaths = [
      { pattern: "**", decision: "deny" },
      { pattern: "pkg", decision: "allow" },
      { pattern: "pkg/**", decision: "allow" },
    ];
    const interactive = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "decline",
    });

    expect(await interactive("npm --prefix pkg run test")).toMatchObject({
      decision: "allow",
      result: undefined,
    });

    const nonInteractive = await startBashGate({
      profile: { policy: restrictivePolicy },
      ui: "none",
    });
    for (const command of [
      "npm --prefix ../blocked test",
      "npm --prefix=../blocked test",
      "pnpm -C ../blocked test",
    ]) {
      expect(await nonInteractive(command), command).toMatchObject({
        decision: "deny",
        result: { block: true },
      });
    }
  });

  // cd gating matrix. cd mutates no files, so the target is never gated
  // against writePaths; but it repositions operand-less readers such as bare
  // `ls`, so the target is gated against readPaths (ls context), and the
  // protected-path overlay still applies. Whatever the destination, every
  // later operand is resolved against the tracked cwd and gated individually.
  // Each test is independent and pins one edge of this matrix.
  describe("cd gating", () => {
    it("allows cd into a write-denied directory, because cd itself cannot write", async () => {
      // Every operand after the cd is still resolved against the tracked cwd
      // and gated individually (see the 'cd project && cat ...' test below), so
      // letting navigation through writePaths cannot enable any write.
      const policy = structuredClone(
        policyConfig.profiles["builtin:default"].policy,
      );
      policy.writePaths = [{ pattern: "**", decision: "deny" }];
      const decide = await startBashGate({
        profile: { policy },
        ui: "decline",
      });

      expect(await decide("cd project")).toMatchObject({
        decision: "allow",
        result: undefined,
      });
    });

    it("denies cd into a read-denied directory, because cd repositions readers", async () => {
      // Operand-less commands such as bare `ls` read whatever directory the
      // shell is in, so the cd destination is gated against readPaths.
      const policy = structuredClone(
        policyConfig.profiles["builtin:default"].policy,
      );
      policy.readPaths = [{ pattern: "**", decision: "deny" }];
      const decide = await startBashGate({ profile: { policy }, ui: "none" });

      expect(await decide("cd project")).toMatchObject({
        decision: "deny",
        result: { block: true },
      });
    });

    it("still denies cd into protected paths", async () => {
      const decide = await startBashGate({
        profile: { builtin: "builtin:default" },
        ui: "decline",
      });
      const { decision, result } = await decide("cd .git");

      expect(decision).toBe("deny");
      expect(result?.reason).toContain(
        "protected from disclosure and mutation",
      );
    });

    it("finds a denied operand after a static cd ask before prompting", async () => {
      const policy = {
        tools: { bash: [{ pattern: "*", decision: "allow" }] },
        readPaths: [
          { pattern: "**", decision: "allow" },
          { pattern: "docs/**", decision: "ask" },
        ],
        writePaths: [
          { pattern: "**", decision: "allow" },
          { pattern: "docs/blocked", decision: "deny" },
        ],
      } satisfies ProfilePolicy;
      const decide = await startBashGate({
        profile: { policy },
        ui: "confirm",
      });

      const { decision, result } = await decide("cd docs && cp source blocked");

      expect(decision).toBe("deny");
      expect(result?.reason).toContain("Bash path reference denied by policy");
      expect(result?.reason).toContain("docs/blocked");
    });

    it("still gates operands against the directory tracked through cd", async () => {
      // The follow-up guarantee that makes ungated navigation safe: after
      // `cd project`, relative operands are evaluated against `project`, not
      // the startup directory.
      const restrictivePolicy = structuredClone(
        policyConfig.profiles["builtin:default"].policy,
      );
      restrictivePolicy.readPaths = [
        { pattern: "**", decision: "deny" },
        { pattern: "project", contexts: ["ls"], decision: "allow" },
        { pattern: "project/allowed", decision: "allow" },
      ];
      const interactive = await startBashGate({
        profile: { policy: restrictivePolicy },
        ui: "decline",
      });
      expect(await interactive("cd project && cat allowed")).toMatchObject({
        decision: "allow",
        result: undefined,
      });

      const nonInteractive = await startBashGate({
        profile: { policy: restrictivePolicy },
        ui: "none",
      });
      expect(await nonInteractive("cd project && cat secret")).toMatchObject({
        decision: "deny",
        result: { block: true },
      });
    });
  });

  it("does not allow arbitrary node_modules directories", async () => {
    const decide = await startBashGate({
      profile: { builtin: "builtin:default" },
      ui: "decline",
    });
    const unrelatedDependency = path.join(
      homedir(),
      "unrelated",
      "node_modules",
      "package.json",
    );

    const { decision, askPrompt, result } = await decide(
      `cat ${unrelatedDependency}`,
    );
    expect(decision).toBe("ask");
    expect(askPrompt).toContain(unrelatedDependency);
    expect(result).toMatchObject({ block: true });
  });

  it.each([
    "npm test",
    "npm test -- modules/shell/classify.test.ts",
    "npm run test:watch",
    "npm run check:types",
    "npm run check:prettier",
    "npm start",
    "npm ls",
    "npm ls --depth=0",
    "npm view react version",
    "npm outdated",
    "npm audit",
    "npm config get registry",
    "npm explain typescript",
    "pnpm run build",
    "pnpm test",
    "pnpm ls",
    "yarn run build",
    "yarn test",
    "yarn list",
    "pip list",
    "pip show requests",
    "pip freeze",
    "pip3 list",
    "uv pip list",
    "uv tree",
    "cargo fmt",
    "cargo fmt --manifest-path audio-create/Cargo.toml",
    "cargo fmt --check",
    "cargo build",
    "cargo test",
    "cargo test -- --nocapture",
    "cargo check",
    "cargo clippy",
    "gem list",
    "bundle list",
    "composer show",
    // go keeps its pre-existing broad allow; only go install/go get are denied.
    "go build ./...",
    "go test ./...",
  ])(
    "allows safe package manager commands without prompting: %s",
    (command) => {
      expect(
        decideBashCommand({
          command: command,
          policy: policyConfig.profiles["builtin:default"].policy,
        }),
      ).toBe("allow");
    },
  );

  it.each([
    "npm install",
    "npm install lodash",
    "npm i -D typescript",
    "npm ci",
    "npm update",
    "npm uninstall lodash",
    "npm publish",
    "npm exec cowsay",
    "npm link",
    "npm audit fix",
    "npm pkg set name=evil",
    "npm version patch",
    "npm config set registry https://evil.example",
    "npm login",
    "npm token list",
    "pnpm add lodash",
    "pnpm install",
    "pnpm dlx cowsay",
    "pnpm audit --fix",
    "yarn add lodash",
    "yarn install",
    "yarn upgrade",
    "yarn publish",
    "pip install requests",
    "pip uninstall requests",
    "pip3 install requests",
    "uv pip install requests",
    "uv add requests",
    "uv sync",
    "uv lock",
    "cargo install ripgrep",
    "cargo add serde",
    "cargo publish",
    "go install github.com/example/tool@latest",
    "go get github.com/example/module",
    "gem install rails",
    "gem push example.gem",
    "bundle install",
    "bundle update",
    "composer install",
    "composer require vendor/package",
  ])("denies mutating package manager commands: %s", (command) => {
    expect(
      decideBashCommand({
        command: command,
        policy: policyConfig.profiles["builtin:default"].policy,
      }),
    ).toBe("deny");
  });

  it.each([
    "npm pack",
    "npm dedupe",
    "npm whoami",
    "npm version",
    // Arbitrary execution through the project environment must stay gated.
    "uv run python main.py",
    "uvx cowsay",
    "bundle exec rake db:migrate",
    "cargo clean",
    "composer outdated",
  ])("asks for uncommon package manager commands: %s", (command) => {
    expect(
      decideBashCommand({
        command: command,
        policy: policyConfig.profiles["builtin:default"].policy,
      }),
    ).toBe("ask");
  });

  it("steers denied package manager mutations toward asking the user", async () => {
    const decide = await startBashGate({
      profile: { builtin: "builtin:default" },
      ui: "decline",
    });
    const { decision, result } = await decide("npm install lodash");

    expect(decision).toBe("deny");
    expect(result?.reason).toContain("Ask the user");
  });

  it.each([
    "git tag --sort=version:refname",
    "git tag --sort version:refname",
    "git tag -l",
    "git tag --list",
    "git tag --contains v1.0.0",
    "git tag --merged main",
  ])("allows %s", (command) => {
    expect(
      decideBashCommand({
        command: command,
        policy: policyConfig.profiles["builtin:default"].policy,
      }),
    ).toBe("allow");
  });

  it.each([
    "git tag -a v1.0.0",
    "git tag -d v1.0.0",
    "git tag -m 'message' v1.0.0",
    "git tag --delete v1.0.0",
  ])("denies %s", (command) => {
    expect(
      decideBashCommand({
        command: command,
        policy: policyConfig.profiles["builtin:default"].policy,
      }),
    ).toBe("deny");
  });
});

describe("custom tool inheritance through the extension", () => {
  /**
   * Launch the real extension as a worker on `profile` from a validated
   * config, with or without a UI, and report each `deploy` call's outcome.
   */
  async function startDeployGate({
    config,
    hasUI,
  }: {
    readonly config: unknown;
    readonly hasUI: boolean;
  }) {
    const directory = fs.mkdtempSync(path.join(tmpdir(), "pi-guard-"));
    onTestFinished(() => {
      fs.rmSync(directory, { recursive: true, force: true });
    });
    const configPath = path.join(directory, "profiles.jsonc");
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        parseOrThrow({
          unverifiedData: config,
          schema: profileConfigFileSchema,
          message: "Invalid custom-tool inheritance config",
        }),
      ),
    );
    loadProfileConfig({ runtimeInputs: piRuntimeInputs({}), configPath });
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
    vi.stubEnv("PI_SUBAGENT_PROFILE", "deployment-child");
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    // The interactive session confirms any ASK, so only a policy denial blocks.
    const harness = createExtensionHarness({
      hasUI,
      confirm: true,
      extensionTools: otherExtensionTools,
    });
    await harness.start();
    expect(harness.errors).toEqual([]);
    return async (input: { readonly environment: string }) =>
      await harness.observeDecision({
        toolName: "deploy",
        input: { ...input },
      });
  }

  const deploymentBase = {
    description:
      "Deployment base profile denying production custom-tool operations.",
    extends: ["builtin:default"],
    tools: {
      deploy: [{ decision: "deny", match: { environment: "production" } }],
    },
  } as const;

  it.each([true, false])(
    "preserves inherited custom-tool rules when a child appends an empty list (hasUI: %s)",
    async (hasUI) => {
      const decide = await startDeployGate({
        hasUI,
        config: {
          defaultProfile: "builtin:default",
          profiles: {
            "deployment-base": deploymentBase,
            "deployment-child": {
              description:
                "Deployment child profile preserving inherited rules with an empty override.",
              extends: ["deployment-base"],
              tools: { deploy: [] },
            },
          },
        },
      });

      const { decision, result } = await decide({ environment: "production" });
      expect(decision).toBe("deny");
      expect(result?.reason).toContain(
        denialReasons.customToolPolicy({ toolName: "deploy" }),
      );
    },
  );

  it("enforces both inherited and appended non-empty custom tool rules", async () => {
    const decide = await startDeployGate({
      hasUI: false,
      config: {
        defaultProfile: "builtin:default",
        profiles: {
          "deployment-base": deploymentBase,
          "deployment-child": {
            description:
              "Deployment child profile appending staging approval to inherited production denial.",
            extends: ["deployment-base"],
            tools: {
              deploy: [
                { decision: "allow", match: { environment: "staging" } },
              ],
            },
          },
        },
      },
    });

    const inherited = await decide({ environment: "production" });
    expect(inherited.decision).toBe("deny");
    expect(inherited.result?.reason).toContain(
      denialReasons.customToolPolicy({ toolName: "deploy" }),
    );
    expect(await decide({ environment: "staging" })).toMatchObject({
      decision: "allow",
      result: undefined,
    });
  });
});
