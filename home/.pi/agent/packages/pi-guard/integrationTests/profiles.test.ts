import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  createExtensionRuntime,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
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
  createExtensionHarness,
  lastCallArgument,
} from "./support/extensionHarness";
import { otherExtensionTools } from "./support/otherExtensionTools";
import { classifyShell } from "../modules/shell/classify";
import { protectedSearchGlobs } from "../modules/shell/pathPolicy";
import { profileDraftDiscardTitle } from "../modules/profileAuthoringPresentation";
import { defaultProtectedPathRules } from "../modules/protectedPaths";
import type { ProfileConfigFile } from "../modules/policyHelpers";

/** The exclusions the default rules add to every search, whatever its roots. */
function defaultProtectedExclusions(): readonly string[] {
  return protectedSearchGlobs({
    roots: undefined,
    cwd: undefined,
    searchCwd: undefined,
    startupCwd: process.cwd(),
    protectedPathRules: defaultProtectedPathRules({ runtime: piRuntimeInputs }),
  }).map((glob) => `!${glob}`);
}

const missingProfileConfigPath = path.resolve(
  "integrationTests/fixtures/does-not-exist.jsonc",
);
const customProfileConfigPath = path.resolve(
  "integrationTests/fixtures/custom-profiles.jsonc",
);

// Per-test profile fixtures keep the exported global policyConfig immutable:
// every harness loads its own config instead of sharing mutated state.
const temporaryDirectories: string[] = [];

function writeTempConfig(contents: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-fixture-"));
  temporaryDirectories.push(directory);
  const configPath = path.join(directory, "profiles.jsonc");
  fs.writeFileSync(configPath, contents);
  return configPath;
}

type ShortcutHarnessOptions = Omit<
  NonNullable<Parameters<typeof createExtensionHarness>[0]>,
  "entries" | "sessionManager"
>;

async function createShortcutHarness({
  options,
}: {
  readonly options: ShortcutHarnessOptions;
}) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-guard-shortcut-"),
  );
  temporaryDirectories.push(directory);
  const cwd = options.contextCwd ?? process.cwd();
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(directory, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const sessionManager = SessionManager.inMemory(cwd);
  const harness = createExtensionHarness({
    extensionTools: otherExtensionTools,
    ...options,
    contextCwd: cwd,
    sessionManager,
  });
  const runtime = createExtensionRuntime();
  runtime.getThinkingLevel = () => "off";
  const runner = new ExtensionRunner(
    [],
    runtime,
    cwd,
    sessionManager,
    new ModelRegistry(modelRuntime),
  );
  const ui = {
    ...runner.getUIContext(),
    ...harness.context.ui,
  } satisfies ExtensionContext["ui"];
  runner.setUIContext(ui, "tui");
  const shortcutContext = runner.createContext() satisfies ExtensionContext;

  onTestFinished(async () => {
    try {
      await harness.dispose();
    } finally {
      runner.invalidate("Shortcut test fixture disposed");
    }
  });

  return { harness, shortcutContext };
}

describe("permissions extension", () => {
  beforeEach(() => {
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", missingProfileConfigPath);
    delete process.env.PI_SUBAGENT_PROFILE;
    delete process.env.PI_SUBAGENT_PERMISSIBLE_GLOBS;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const directory of temporaryDirectories.splice(0)) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("selects the subagent profile from the environment", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:read-only");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });

    await harness.start();

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("builtin:read-only");
    await expect(
      harness.callTool({
        toolName: "write",
        input: { path: "notes.md", content: "blocked" },
      }),
    ).resolves.toMatchObject({ block: true });
  });

  it("applies matching policy and guidance to a custom tool", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "deploy-check",
          profiles: {
            "deploy-check": {
              description:
                "Deployment tool policy with production denial and staging approval.",
              extends: ["builtin:default"],
              tools: {
                deploy: [
                  { decision: "ask" },
                  {
                    decision: "deny",
                    match: { environment: "production" },
                    guidance:
                      "Use the staging deployment first.\n\nSuggested alternatives:\n- Deploy with environment=staging",
                  },
                  { decision: "allow", match: { environment: "staging" } },
                ],
              },
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    const denied = await harness.callTool({
      toolName: "deploy",
      input: { environment: "production" },
    });
    expect(denied).toMatchObject({ block: true });
    expect(denied?.reason).toContain(
      "Policy guidance:\nUse the staging deployment first.\n\nSuggested alternatives:\n- Deploy with environment=staging",
    );
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "deploy",
        input: { environment: "staging" },
      }),
    ).resolves.toBeUndefined();
  });

  it("preserves inherited Bash behavior when an override appends an empty rule list", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "quiet-bash",
          profiles: {
            "quiet-bash": {
              description:
                "Quiet Bash profile preserving inherited default command policy.",
              extends: ["builtin:default"],
              tools: { bash: [] },
            },
          },
        }),
      ),
    );

    const interactive = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: false,
    });
    await interactive.start();
    await expect(
      interactive.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git status --short" },
      }),
    ).resolves.toBeUndefined();

    const nonInteractive = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await nonInteractive.start();
    await expect(
      nonInteractive.callTool({
        toolName: "bash",
        input: { command: "git status --short" },
      }),
    ).resolves.toBeUndefined();
    expect(nonInteractive.ui.custom).not.toHaveBeenCalled();
  });

  it("applies protected Bash rules before matching command rules", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "layer-order",
          profiles: {
            "layer-order": {
              description:
                "Bash command and protected-path precedence ordering policy.",
              tools: {
                bash: [{ pattern: "rm -rf *", decision: "deny" }],
              },
              readPaths: [{ pattern: "**", decision: "allow" }],
              writePaths: [{ pattern: "**", decision: "allow" }],
              protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    const result = await harness.callTool({
      toolName: "bash",
      input: { command: "rm -rf .env" },
    });

    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toContain("protected-path policy");
    expect(result?.reason).not.toContain("Command denied by explicit rule");

    await harness.runCommand({
      name: "permissions",
      args: "explain bash rm -rf .env",
    });
    const explanation = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(explanation).toContain("Protected-layer override: deny (**/.env*)");
    expect(explanation).not.toContain("Winner: [deny] rm -rf *");

    harness.ui.custom.mockClear();
    const afterDynamicOperand = await harness.callTool({
      toolName: "bash",
      input: { command: 'cp "$SRC" .env' },
    });
    expect(afterDynamicOperand).toMatchObject({ block: true });
    expect(afterDynamicOperand?.reason).toContain("protected-path policy");
    expect(harness.ui.custom).not.toHaveBeenCalled();

    await harness.runCommand({
      name: "permissions",
      args: 'explain bash cp "$SRC" .env',
    });
    const dynamicExplanation = lastCallArgument({
      mock: harness.ui.notify,
      index: 0,
    });
    expect(dynamicExplanation).toContain(
      "Protected-layer override: deny (**/.env*)",
    );

    for (const command of [
      'cd "$DIR"; cat /tmp/.env',
      'cd "$DIR" | cat /tmp/.env',
    ]) {
      harness.ui.custom.mockClear();
      const compoundResult = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(compoundResult, command).toMatchObject({ block: true });
      expect(compoundResult?.reason, command).toContain(
        "protected-path policy",
      );
      expect(harness.ui.custom, command).not.toHaveBeenCalled();
    }

    await harness.runCommand({
      name: "permissions",
      args: 'explain bash cd "$DIR" | cat /tmp/.env',
    });
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toContain(
      "Protected-layer override: deny (**/.env*)",
    );
  });

  it.each([
    ["[[ -r README.md ]]", "Bash [[ ... ]] expression"],
    ["[ -r README.md ]", "Bash [ ... ] expression"],
    ["test -r README.md", "Bash test expression"],
    ["if [ -z configured ]; then true; fi", "Bash [ ... ] expression"],
    ["while test -e marker; do break; done", "Bash test expression"],
    ["(( count += 1 ))", "Bash (( ... )) arithmetic expression"],
    ['let "count += 1"', "Bash let arithmetic expression"],
    [
      'for ((i = 0; i < 3; i++)); do echo "$i"; done',
      "Bash arithmetic for expression",
    ],
  ])(
    "asks before evaluating opaque Bash expression: %s",
    async (command, expression) => {
      vi.stubEnv(
        "PI_GUARD_PROFILE_CONFIG",
        writeTempConfig(
          JSON.stringify({
            defaultProfile: "test-expression",
            profiles: {
              "test-expression": {
                description:
                  "Bash opaque-expression prompting and path access policy.",
                tools: {
                  bash: [{ pattern: "*", decision: "allow" }],
                },
                readPaths: [{ pattern: "**", decision: "allow" }],
                writePaths: [{ pattern: "**", decision: "allow" }],
              },
            },
          }),
        ),
      );
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        confirm: false,
      });
      await harness.start();

      const result = await harness.callTool({
        toolName: "bash",
        input: { command },
      });

      expect(result).toMatchObject({ block: true });
      expect(result?.reason).toContain(expression);
      expect(harness.ui.custom).toHaveBeenCalledOnce();
      expect(
        harness.customComponents.at(-1)?.render?.(160).join("\n"),
      ).toContain(expression);
    },
  );

  it("finds a later Bash path deny before prompting for an earlier ask", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "path-stage-order",
          profiles: {
            "path-stage-order": {
              description:
                "Bash path ask and deny precedence across staged references.",
              tools: {
                bash: [{ pattern: "*", decision: "allow" }],
              },
              readPaths: [{ pattern: "**", decision: "allow" }],
              writePaths: [
                { pattern: "**", decision: "allow" },
                {
                  pattern: "ask.txt",
                  decision: "ask",
                  contexts: ["bash"],
                },
                {
                  pattern: "deny.txt",
                  decision: "deny",
                  contexts: ["bash"],
                },
              ],
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: true,
    });
    await harness.start();

    const result = await harness.callTool({
      toolName: "bash",
      input: { command: "cp ask.txt deny.txt" },
    });

    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toContain("Bash path reference denied by policy");
    expect(result?.reason).toContain("deny.txt");
    expect(harness.ui.custom).not.toHaveBeenCalled();
  });

  it("denies a relative protected path after a dynamic pipeline CWD without prompting", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "protected-pipeline",
          profiles: {
            "protected-pipeline": {
              description:
                "Protected .env path denial through dynamic Bash pipelines.",
              tools: {
                bash: [{ pattern: "*", decision: "allow" }],
              },
              readPaths: [{ pattern: "**", decision: "allow" }],
              writePaths: [{ pattern: "**", decision: "allow" }],
              protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: true,
    });
    await harness.start();

    const result = await harness.callTool({
      toolName: "bash",
      input: { command: 'cd "$DIR" | cat .env' },
    });

    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toContain("protected-path policy");
    expect(result?.reason).toContain(".env");
    expect(harness.ui.custom).not.toHaveBeenCalled();
  });

  it("checks protected paths inside assignment-prefix command substitutions", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "protected-assignment",
          profiles: {
            "protected-assignment": {
              description:
                "Protected .env path denial in assignment command substitutions.",
              tools: {
                bash: [{ pattern: "*", decision: "allow" }],
              },
              readPaths: [{ pattern: "**", decision: "allow" }],
              writePaths: [{ pattern: "**", decision: "allow" }],
              protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: true,
    });
    await harness.start();

    const result = await harness.callTool({
      toolName: "bash",
      input: { command: "SECRET=$(base64 .env) env" },
    });

    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toContain("protected-path policy");
    expect(result?.reason).toContain(".env");
    expect(harness.ui.custom).not.toHaveBeenCalled();
  });

  it("applies ordinary Bash path rules before matching command rules", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "layer-order",
          profiles: {
            "layer-order": {
              description:
                "Bash command and ordinary path precedence ordering policy.",
              tools: {
                bash: [{ pattern: "cp * *", decision: "deny" }],
              },
              readPaths: [{ pattern: "**", decision: "allow" }],
              writePaths: [
                { pattern: "**", decision: "allow" },
                {
                  pattern: "src/**",
                  decision: "deny",
                  contexts: ["bash"],
                },
              ],
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    const result = await harness.callTool({
      toolName: "bash",
      input: { command: "cp a.txt src/b.txt" },
    });

    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toContain("Bash path reference denied by policy");
    expect(result?.reason).not.toContain("Command denied by explicit rule");

    await harness.runCommand({
      name: "permissions",
      args: "explain bash cp a.txt src/b.txt",
    });
    const explanation = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(explanation).toContain("Bash path-reference rule: [deny] src/**");
    expect(explanation).not.toContain("Winner: [deny] cp * *");
  });

  it("uses the shipped base profile when no custom profile module exists", async () => {
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", missingProfileConfigPath);
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("builtin:default");
    const completions = await harness
      .command({ name: "profile-select" })
      .getArgumentCompletions?.("");
    expect(completions?.map((completion) => completion.value)).toEqual(
      expect.arrayContaining([
        "builtin:default",
        "builtin:worker",
        "builtin:read-only",
      ]),
    );
    expect(completions?.map((completion) => completion.value)).not.toContain(
      "socrates",
    );
  });

  it("explains the exact built-in composition chain through the registered command", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    await harness.runCommand({
      name: "permissions",
      args: "explain bash git status",
    });

    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toContain(
      "Composition: ruleset:codemode → ruleset:subagents → ruleset:shell → ruleset:git → ruleset:packageManagers → ruleset:deps-mutations-guard → ruleset:shell-guards → ruleset:path-guards → ruleset:go-runtime-commands → ruleset:rust-test → ruleset:harness-config-ask → builtin:default",
    );
  });

  it("explains a denial from PI_SUBAGENT_PERMISSIBLE_GLOBS through the registered command", async () => {
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "src/**");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    const enforced = await harness.callTool({
      toolName: "edit",
      input: { path: "README.md", edits: [] },
    });
    expect(enforced).toMatchObject({ block: true });
    expect(enforced?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");

    await harness.runCommand({
      name: "permissions",
      args: "explain edit README.md",
    });
    const explanation = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(explanation).toContain("Decision: deny");
    expect(explanation).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
  });

  it("explains the decision enforced after protected ripgrep arguments are injected", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "search-explain-parity",
          profiles: {
            "search-explain-parity": {
              description:
                "Ripgrep protection and Bash decision explanation parity policy.",
              tools: {
                bash: [
                  { pattern: "*", decision: "deny" },
                  { pattern: "rg needle .", decision: "allow" },
                ],
              },
              readPaths: [{ pattern: "**", decision: "allow" }],
              writePaths: [{ pattern: "**", decision: "allow" }],
              protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    const enforced = await harness.callTool({
      toolName: "bash",
      input: { command: "rg needle ." },
    });
    expect(enforced).toMatchObject({ block: true });
    expect(enforced?.reason).toContain("Command denied by explicit rule");

    await harness.runCommand({
      name: "permissions",
      args: "explain bash rg needle .",
    });
    const explanation = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(explanation).toContain("Decision: deny");
    expect(explanation).toContain("**/.env*");
  });

  it("ranks protected and ordinary path rules for Bash through the registered command", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "bash-path-explanation",
          profiles: {
            "bash-path-explanation": {
              description:
                "Bash command, path, and protected-path explanation ranking policy.",
              tools: {
                bash: [
                  { pattern: "*", decision: "deny" },
                  { pattern: "cat *", decision: "allow" },
                ],
              },
              writePaths: [{ pattern: "**", decision: "allow" }],
              readPaths: [
                { pattern: "**", decision: "ask", contexts: ["read"] },
                {
                  pattern: ".env.template",
                  decision: "allow",
                  contexts: ["read"],
                },
              ],
              protectedPathRules: [
                { pattern: "**/.env*", decision: "deny" },
                { pattern: ".env.template", decision: "allow" },
              ],
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "cat .env.template" },
      }),
    ).resolves.toBeUndefined();

    await harness.runCommand({
      name: "permissions",
      args: "explain bash cat .env.template",
    });
    const explanation = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(explanation).toContain(
      "Protected-layer winner: allow (.env.template)",
    );
    expect(explanation).toContain("Protected matches:");
    expect(explanation).toContain("[deny] **/.env*");
    expect(explanation).toContain("Path-layer winner: [allow] .env.template");
    expect(explanation).toContain("Path matches:");
    expect(explanation).toContain("[ask] **");
  });

  it.each([
    [
      "builtin:read-only",
      "ruleset:codemode → ruleset:subagents → ruleset:read-only-path → ruleset:read-only-shell → builtin:read-only",
    ],
    [
      "builtin:reviewer",
      "ruleset:codemode → ruleset:subagents → ruleset:read-only-path → ruleset:read-only-shell → builtin:read-only → ruleset:typescript-node-test → ruleset:rust-test → ruleset:go-runtime-commands → ruleset:vitest → builtin:reviewer",
    ],
    [
      "builtin:tests-hidden",
      "ruleset:codemode → ruleset:subagents → ruleset:shell → ruleset:git → ruleset:packageManagers → ruleset:deps-mutations-guard → ruleset:shell-guards → ruleset:path-guards → ruleset:go-runtime-commands → ruleset:rust-test → builtin:default → ruleset:test-write-protection → builtin:tests-hidden",
    ],
  ])(
    "explains the exact non-default composition chain for %s through the registered command",
    async (profileName, expectedChain) => {
      vi.stubEnv("PI_SUBAGENT_PROFILE", profileName);
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
      });
      await harness.start();

      await harness.runCommand({
        name: "permissions",
        args: "explain bash git status",
      });

      expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toContain(
        `Composition: ${expectedChain}`,
      );
    },
  );

  it("recursively explains custom parents, rule sets, and transforms through the registered command", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "child",
          profiles: {
            parent: {
              description:
                "Parent profile composing committer permissions and test execution rules.",
              extends: [
                "builtin:committer",
                "ruleset:typescript-node-test",
                "ruleset:rust-test",
                "ruleset:go-runtime-commands",
              ],
            },
            child: {
              description:
                "Child profile applying deny-ask transforms to the composed parent policy.",
              extends: ["parent"],
              transforms: ["transform:deny-asks"],
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    await harness.runCommand({
      name: "permissions",
      args: "explain bash git status",
    });

    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toContain(
      "Composition: ruleset:codemode → ruleset:subagents → ruleset:shell → ruleset:git → ruleset:packageManagers → ruleset:deps-mutations-guard → ruleset:shell-guards → ruleset:path-guards → ruleset:go-runtime-commands → ruleset:rust-test → builtin:default → ruleset:git-commit → builtin:committer → ruleset:typescript-node-test → ruleset:rust-test → ruleset:go-runtime-commands → custom profile: parent → transform:deny-asks → custom profile: child",
    );
  });

  it("uses a custom profile that extends a shipped profile", async () => {
    // The fixture defines a uniquely-named profile extending the shipped
    // read-only profile; a command only that custom profile allows proves the
    // extension and selection took effect.
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", customProfileConfigPath);
    vi.stubEnv("PI_SUBAGENT_PROFILE", "fixture-read-only");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "fixture-only verify-profile-override" },
      }),
    ).resolves.toBeUndefined();
  });

  it("keeps protected exceptions subject to ordinary policy and reports protected-path guidance", async () => {
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", customProfileConfigPath);
    vi.stubEnv("PI_SUBAGENT_PROFILE", "protected-matrix");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: false,
    });
    await harness.start();

    const exceptionResult = await harness.callTool({
      toolName: "read",
      input: { path: "private/.env.template" },
    });
    expect(exceptionResult).toMatchObject({ block: true });
    expect(harness.ui.custom).toHaveBeenCalledOnce();
    expect(harness.customComponents.at(-1)?.render?.(160).join("\n")).toContain(
      "private/.env.template",
    );

    harness.ui.custom.mockClear();
    const protectedResult = await harness.callTool({
      toolName: "read",
      input: { path: "private/.env.secret" },
    });
    expect(protectedResult).toMatchObject({ block: true });
    expect(protectedResult?.reason).toContain(
      "Policy guidance:\nThis path is protected from disclosure and mutation by the active profile.\n\nSuggested alternatives:\n- Use an explicitly approved file instead\n- Ask the user for a redacted or safe-to-share value",
    );
    expect(harness.ui.custom).not.toHaveBeenCalled();
  });

  it("returns authored and blank protected-path guidance with the suggestions", async () => {
    const suggestions =
      "Suggested alternatives:\n- Use an explicitly approved file instead\n- Ask the user for a redacted or safe-to-share value";
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "blank-protected-guidance",
          profiles: {
            "blank-protected-guidance": {
              description:
                "Protected vault paths with blank authored guidance.",
              extends: ["builtin:default"],
              protectedPathRules: [
                { pattern: "**/vault/**", decision: "deny", guidance: "" },
              ],
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: false,
    });
    await harness.start();

    const authored = await harness.callTool({
      toolName: "read",
      input: { path: "home/.pi/agent/auth.json" },
    });
    expect(authored).toMatchObject({ block: true });
    expect(authored?.reason).toContain(
      `Policy guidance:\nPi credentials are protected even when other Pi configuration is readable.\n\n${suggestions}`,
    );

    const blank = await harness.callTool({
      toolName: "read",
      input: { path: "vault/key.txt" },
    });
    expect(blank).toMatchObject({ block: true });
    expect(blank?.reason).toContain(`Policy guidance:\n${suggestions}`);
    expect(harness.ui.custom).not.toHaveBeenCalled();
  });

  it("fails closed on a profile that still declares the removed alternatives field", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "legacy-alternatives",
          profiles: {
            "legacy-alternatives": {
              description: "Legacy steering that predates guidance folding.",
              extends: ["builtin:default"],
              tools: {
                bash: [
                  {
                    pattern: "npm exec *",
                    decision: "deny",
                    alternatives: ["npm test"],
                  },
                ],
              },
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: false,
    });
    await harness.start();

    const result = await harness.callTool({
      toolName: "bash",
      input: { command: "echo hello" },
    });
    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toContain(
      "schema validation failed at /profiles/legacy-alternatives/tools/bash/0/alternatives",
    );
  });

  it("keeps each extension instance isolated from later profile loads", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-guard-isolation-"),
    );
    const firstConfigPath = path.join(directory, "first.jsonc");
    const secondConfigPath = path.join(directory, "second.jsonc");
    fs.writeFileSync(
      firstConfigPath,
      JSON.stringify({
        defaultProfile: "isolated",
        profiles: {
          isolated: {
            description:
              "Isolated custom deployment profile allowing the deploy tool.",
            extends: ["builtin:default"],
            tools: { deploy: [{ decision: "allow" }] },
          },
        },
      }),
    );
    fs.writeFileSync(
      secondConfigPath,
      JSON.stringify({
        defaultProfile: "isolated",
        profiles: {
          isolated: {
            description:
              "Isolated custom deployment profile denying the deploy tool.",
            extends: ["builtin:default"],
            tools: { deploy: [{ decision: "deny" }] },
          },
        },
      }),
    );

    try {
      vi.stubEnv("PI_GUARD_PROFILE_CONFIG", firstConfigPath);
      const firstHarness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        hasUI: false,
      });
      vi.stubEnv("PI_GUARD_PROFILE_CONFIG", secondConfigPath);
      createExtensionHarness({
        extensionTools: otherExtensionTools,
        hasUI: false,
      });

      await firstHarness.start();
      await expect(
        firstHarness.callToolWithoutPrompt({
          toolName: "deploy",
          input: { environment: "staging" },
        }),
      ).resolves.toBeUndefined();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not require directory globs for a profile to be selected", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("builtin:default");
  });

  it("selects the most-specific profile directory for a startup inside a descendant", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          profiles: {
            "outer-review": {
              description:
                "Workspace review profile bound to the outer project directory.",
              extends: ["builtin:default"],
              directoryGlobs: ["/workspace/**"],
            },
            "inner-review": {
              description:
                "Nested coaching review profile with the most-specific directory binding.",
              extends: ["builtin:default"],
              directoryGlobs: ["/workspace/coaching/**"],
            },
          },
        }),
      ),
    );

    vi.spyOn(process, "cwd").mockReturnValue("/workspace/coaching/example");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      contextCwd: "/workspace/coaching/example",
    });
    await harness.start();

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("inner-review");
  });

  it("selects profiles bound with ~ directory globs", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          profiles: {
            "home-bound": {
              description:
                "Home-directory-bound default permissions profile for nested startup paths.",
              extends: ["builtin:default"],
              directoryGlobs: ["~/pi-guard-home-binding-test/**"],
            },
          },
        }),
      ),
    );

    const startupDirectory = path.join(
      process.env.HOME ?? os.homedir(),
      "pi-guard-home-binding-test",
      "nested",
    );
    vi.spyOn(process, "cwd").mockReturnValue(startupDirectory);
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      contextCwd: startupDirectory,
    });
    await harness.start();

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("home-bound");
  });

  it("selects profiles bound with absolute directory globs", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          profiles: {
            "relative-bound": {
              description:
                "Startup-relative integration test profile directory binding.",
              extends: ["builtin:default"],
              directoryGlobs: [
                path.join(process.cwd(), "integrationTests", "**"),
              ],
            },
          },
        }),
      ),
    );

    const startupDirectory = path.join(
      process.cwd(),
      "integrationTests",
      "fixtures",
    );
    vi.spyOn(process, "cwd").mockReturnValue(startupDirectory);
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      contextCwd: startupDirectory,
    });
    await harness.start();

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("relative-bound");
  });

  it("lets a configured profile directory override a persisted profile on resume", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          profiles: {
            "workspace-bound": {
              description:
                "Workspace-bound profile overriding persisted profile selection on resume.",
              extends: ["builtin:default"],
              directoryGlobs: ["/workspace/**"],
            },
          },
        }),
      ),
    );

    vi.spyOn(process, "cwd").mockReturnValue("/workspace/project");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      contextCwd: "/workspace/project",
      entries: [
        {
          type: "custom",
          customType: "pi-guard-profile",
          data: { profile: "builtin:default" },
        },
      ],
    });
    await harness.start({ reason: "resume" });

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("workspace-bound");
  });

  it("uses a later-declared profile to break equal directory matches", async () => {
    // The checked-in fixture binds both review-tools and address-comments
    // to /workspace, with address-comments declared later.
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", customProfileConfigPath);

    vi.spyOn(process, "cwd").mockReturnValue("/workspace");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      contextCwd: "/workspace",
    });
    await harness.start();

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("address-comments");
  });

  // RPL: environment variables cannot grant authority; the daemon takes the
  // worker profile from lineage, not PI_SUBAGENT_PROFILE (D10, D17).
  it("RPL: lets PI_SUBAGENT_PROFILE override a persisted profile on resume", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
      entries: [
        {
          type: "custom",
          customType: "pi-guard-profile",
          data: { profile: "builtin:read-only" },
        },
      ],
    });
    await harness.start({ reason: "resume" });

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("builtin:worker");
    // The worker policy is active rather than the persisted read-only policy.
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "write",
        input: { path: "notes.md", content: "worker may write" },
      }),
    ).resolves.toBeUndefined();
  });

  // RPL: environment variables cannot grant authority; the daemon takes the
  // worker profile from lineage, not PI_SUBAGENT_PROFILE (D10, D17).
  it("RPL: lets PI_SUBAGENT_PROFILE override a configured profile directory", async () => {
    // The checked-in fixture binds review-tools to /workspace.
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", customProfileConfigPath);
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");

    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      contextCwd: "/workspace/project",
      hasUI: false,
    });
    await harness.start();

    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("builtin:worker");
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "npm test" },
      }),
    ).resolves.toBeUndefined();
  });

  it("treats a plain PI_SUBAGENT_PERMISSIBLE_GLOBS path as including its descendants", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "modules");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "write",
        input: { path: "modules/nested/allowed.ts", content: "allowed" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "cat modules/nested/allowed.ts" },
      }),
    ).resolves.toBeUndefined();

    const outside = await harness.callTool({
      toolName: "write",
      input: { path: "other/outside.ts", content: "blocked" },
    });
    expect(outside).toMatchObject({ block: true });
    expect(outside?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
  });

  it("leaves dedicated read tools at the profile's normal read access under PI_SUBAGENT_PERMISSIBLE_GLOBS", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "modules/**");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    // The scope layer narrows edit/write and Bash only; dedicated read tools
    // keep the selected profile's normal read access, even for paths outside
    // the declared scope.
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "read",
        input: { path: "README.md" },
      }),
    ).resolves.toBeUndefined();

    // The profile's own read boundaries still apply: the worker profile
    // converts the outside-path confirmation into a denial with guidance.
    const outside = await harness.callTool({
      toolName: "read",
      input: { path: path.resolve(process.cwd(), "../outside.txt") },
    });
    expect(outside).toMatchObject({ block: true });
  });

  it("does not let a permissive subagent write glob widen the selected profile", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:read-only");
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "**");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    const denied = await harness.callTool({
      toolName: "write",
      input: { path: "notes.md", content: "still blocked" },
    });
    expect(denied).toMatchObject({ block: true });
    expect(denied?.reason).toContain("read-only profile");

    // The env scope is a cap, not a replacement: profile-specific allows
    // continue to work when they also fall within the declared scope.
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "write",
        input: { path: "handoff.md", content: "allowed by both layers" },
      }),
    ).resolves.toBeUndefined();
  });

  it("provides a non-interactive worker profile", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "npm test" },
      }),
    ).resolves.toBeUndefined();

    const unspecified = await harness.callTool({
      toolName: "bash",
      input: { command: "python scripts/build.py" },
    });
    expect(unspecified).toMatchObject({ block: true });
    expect(unspecified?.reason).toContain("non-interactive worker");
  });

  it("allows Go formatting while preserving delegated scope and protected paths", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "tests/cli/**");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: {
          command:
            "gofmt -w tests/cli/delivery_failure_test.go tests/cli/retry_test.go",
        },
      }),
    ).resolves.toBeUndefined();

    for (const command of ["gofmt -w outside.go", "gofmt -w tests/cli/.env"]) {
      await expect(
        harness.callTool({ toolName: "bash", input: { command } }),
      ).resolves.toMatchObject({ block: true });
    }
  });

  it("allows only the approved sidecar binary prefix for Go tests", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      path.resolve("../../pi-guard/profiles.jsonc"),
    );
    vi.stubEnv("PI_SUBAGENT_PROFILE", "sidecar-comments");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: {
          command: 'SIDECAR_BIN="$PWD/bin/sidecar" go test ./tests/...',
        },
      }),
    ).resolves.toBeUndefined();

    for (const command of [
      'SIDECAR_BIN="$PWD/bin/other" go test ./tests/...',
      'OTHER_BIN="$PWD/bin/sidecar" go test ./tests/...',
      'PATH="$PWD/bin" go test ./tests/...',
      'SIDECAR_BIN="$(unknown-command)" go test ./tests/...',
      'SIDECAR_BIN="$PWD/bin/sidecar" go get example.com/package',
      'SIDECAR_BIN="$PWD/bin/sidecar" go test ./tests/...; unknown-command',
    ]) {
      await expect(
        harness.callTool({ toolName: "bash", input: { command } }),
        command,
      ).resolves.toMatchObject({ block: true });
    }
  });

  it.each(["mcp", "mcp-committer"])(
    "%s allows only the committed Auth0 environment tfvars",
    async (profile) => {
      vi.stubEnv(
        "PI_GUARD_PROFILE_CONFIG",
        path.resolve("../../pi-guard/profiles.jsonc"),
      );
      vi.stubEnv("PI_SUBAGENT_PROFILE", profile);
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        hasUI: false,
      });
      await harness.start();

      await expect(
        harness.callToolWithoutPrompt({
          toolName: "read",
          input: { path: "terraform/auth0/envs/dev.tfvars" },
        }),
      ).resolves.toBeUndefined();

      for (const requestedPath of [
        "terraform/other/envs/dev.tfvars",
        "terraform.tfvars",
        "terraform/auth0/envs/dev.tfvars.json",
      ]) {
        await expect(
          harness.callTool({
            toolName: "read",
            input: { path: requestedPath },
          }),
          requestedPath,
        ).resolves.toMatchObject({ block: true });
      }
    },
  );

  it("does not mistake Go and mise arguments for paths under a narrow subagent scope", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "modules/allowed.ts");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    for (const command of [
      "mise --version",
      "go version",
      'GOCACHE="$PWD/.tmp/gocache" GOMODCACHE="$PWD/.tmp/gomodcache" /Users/example/.local/share/mise/installs/go/1.27.1/bin/go version',
      "/Users/example/.local/share/mise/installs/go/1.27.1/bin/go test ./...",
      "go test ./...",
      "mise where go",
      "mise exec -- go version",
      "mise exec go version",
      "mise x -- go test ./...",
      "mise x go test ./...",
    ]) {
      await expect(
        harness.callToolWithoutPrompt({
          toolName: "bash",
          input: { command },
        }),
        command,
      ).resolves.toBeUndefined();
    }

    for (const command of ["go -C ../outside test", "go build -o ../app"]) {
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied, command).toMatchObject({ block: true });
      expect(denied?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
    }

    for (const command of [
      "go get github.com/santhosh-tekuri/jsonschema/v6@v6.0.1",
      "/Users/example/.local/share/mise/installs/go/1.27.1/bin/go get github.com/santhosh-tekuri/jsonschema/v6@v6.0.1",
      "mise exec -- go get github.com/santhosh-tekuri/jsonschema/v6@v6.0.1",
      "mise exec go get github.com/santhosh-tekuri/jsonschema/v6@v6.0.1",
      "mise x -- go get github.com/santhosh-tekuri/jsonschema/v6@v6.0.1",
      "mise x go get github.com/santhosh-tekuri/jsonschema/v6@v6.0.1",
    ]) {
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied, command).toMatchObject({ block: true });
      expect(denied?.reason).toContain("Command denied by explicit rule");
      expect(denied?.reason).not.toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
    }
  });

  describe("shell operand regression under a narrow subagent scope", () => {
    const profileName = "operand-regression";
    const scopeRoot = "modules";
    const outsideFile = "outside.txt";
    const discoveryRoot = ".pi";
    const printfFormat = "%s\\n";
    const printfHomeCommand = `printf '${printfFormat}' "$HOME"`;
    const revisionRange = "HEAD..FETCH_HEAD";
    const fixturePolicy = {
      description: "Allow commands while retaining real path enforcement.",
      tools: { bash: [{ pattern: "*", decision: "allow" }] },
      readPaths: [{ pattern: "**", decision: "allow" }],
      writePaths: [{ pattern: "**", decision: "allow" }],
    } satisfies ProfileConfigFile["profiles"][string];

    beforeEach(() => {
      vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", `${scopeRoot}/**`);
      vi.stubEnv(
        "PI_GUARD_PROFILE_CONFIG",
        writeTempConfig(
          JSON.stringify({
            defaultProfile: profileName,
            profiles: { [profileName]: fixturePolicy },
          } satisfies ProfileConfigFile),
        ),
      );
    });

    it.each([
      printfHomeCommand,
      `printf -- '${printfFormat}' '/outside/data'`,
      "git diff --name-only 7e38612172859e3bebb541f190b4aaf8acd2edf3..HEAD --",
      "git diff HEAD...FETCH_HEAD --",
      "git log HEAD.. --",
      "git diff ..HEAD --",
    ])("allows non-filesystem operands: %s", async (command) => {
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        hasUI: false,
      });
      await harness.start();
      await expect(
        harness.callToolWithoutPrompt({
          toolName: "bash",
          input: { command },
        }),
      ).resolves.toBeUndefined();
    });

    it("does not exempt a real tracked range-shaped file when Git falls back to a path", async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "guard-git-range-"));
      temporaryDirectories.push(cwd);
      const git = ({ args }: { args: readonly string[] }) =>
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
          cwd,
          encoding: "utf8",
          timeout: 5000,
        });
      git({ args: ["init", "--initial-branch=main"] });
      const filename = path.join(cwd, revisionRange);
      fs.writeFileSync(filename, "before\n");
      git({ args: ["add", "--", revisionRange] });
      git({
        args: [
          "-c",
          "user.name=Guard Test",
          "-c",
          "user.email=guard@example.test",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-m",
          "fixture",
        ],
      });
      fs.writeFileSync(filename, "after\n");
      // No FETCH_HEAD exists: Git resolves the bare argument as this filename.
      expect(git({ args: ["diff", "--name-only", revisionRange] }).trim()).toBe(
        revisionRange,
      );
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        hasUI: false,
        contextCwd: cwd,
      });
      await harness.start();
      const denied = await harness.callTool({
        toolName: "bash",
        input: {
          command: `git diff ${revisionRange}`,
        },
      });
      expect(denied).toMatchObject({ block: true });
      expect(denied?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
      await expect(
        harness.callToolWithoutPrompt({
          toolName: "bash",
          input: {
            command: `git diff ${revisionRange} --`,
          },
        }),
      ).resolves.toBeUndefined();
    });

    it("reports the actual discovery root in the original combined command", async () => {
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        hasUI: false,
      });
      await harness.start();
      const denied = await harness.callTool({
        toolName: "bash",
        input: {
          command: `${printfHomeCommand}; find ${discoveryRoot} -maxdepth 3 -type f | head -25; find '${path.join(os.homedir(), ".agents")}' -name '*implement*' -o -name '*code*' -o -name '*types*'`,
        },
      });
      expect(denied).toMatchObject({ block: true });
      expect(denied?.reason).toContain(path.resolve(discoveryRoot));
      expect(denied?.reason).not.toContain(printfFormat);
    });

    it.each([
      `${printfHomeCommand} > ${outsideFile}`,
      `printf '${printfFormat}' "$(cat ${outsideFile})"`,
      `printf '${printfFormat}' "\${UNSET_VARIABLE:-$(cat ${outsideFile})}"`,
      `printf '${printfFormat}' "$(( $(cat ${outsideFile}) + 0 ))"`,
      `git blame ${revisionRange}`,
      `printf '${printfFormat}' < ${outsideFile}`,
      `git diff ${revisionRange} -- ${outsideFile}`,
      `git diff --no-index ${scopeRoot}/allowed.ts ${revisionRange}`,
      "git diff ./outside..HEAD",
      "git diff ../outside..HEAD",
    ])("still denies filesystem operands: %s", async (command) => {
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        hasUI: false,
      });
      await harness.start();
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied).toMatchObject({ block: true });
      expect(denied?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
    });
  });

  it("enforces subagent permissible scopes for tools and Bash paths", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    vi.stubEnv(
      "PI_SUBAGENT_PERMISSIBLE_GLOBS",
      "modules/policy.ts,tests/unit/**,.env",
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "write",
        input: { path: "modules/policy.ts", content: "allowed" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "edit",
        input: { path: "tests/unit/example.test.ts", edits: [] },
      }),
    ).resolves.toBeUndefined();
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git log --oneline > modules/policy.ts" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "rg needle modules/policy.ts" },
      }),
    ).resolves.toBeUndefined();

    for (const event of [
      {
        toolName: "bash",
        input: { command: "rg needle package.json" },
      },
      {
        toolName: "bash",
        input: { command: "cat credentials.txt" },
      },
      {
        toolName: "bash",
        input: { command: 'git diff --no-index "$LEFT" "$RIGHT"' },
      },
      {
        toolName: "bash",
        input: { command: 'git log > "$OUTPUT"' },
      },
      {
        toolName: "write",
        input: { path: "modules/outside.ts", content: "blocked" },
      },
      {
        toolName: "bash",
        input: { command: "npm test -- tests/integration/example.test.ts" },
      },
      {
        toolName: "bash",
        input: { command: "git log --oneline > modules/outside.ts" },
      },
    ]) {
      const denied = await harness.callTool(event);
      expect(denied, JSON.stringify(event)).toMatchObject({ block: true });
      expect(denied?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
    }

    // Even an explicitly in-scope path remains subject to the profile's
    // protected-path layer.
    const protectedWrite = await harness.callTool({
      toolName: "write",
      input: { path: ".env", content: "blocked" },
    });
    expect(protectedWrite).toMatchObject({ block: true });
    expect(protectedWrite?.reason).toContain(
      "protected from disclosure and mutation",
    );
  });

  it("enforces basename, redirection, and --no-index operands under PI_SUBAGENT_PERMISSIBLE_GLOBS=modules/**", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "modules/**");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "rg needle modules/policy.ts" },
      }),
    ).resolves.toBeUndefined();

    for (const command of [
      "rg needle package.json",
      "cat credentials.txt",
      'git log > "$OUTPUT"',
      'git diff --no-index "$LEFT" "$RIGHT"',
    ]) {
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied, command).toMatchObject({ block: true });
      expect(denied?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
    }
  });

  it("blocks dynamic Git diff operands under PI_SUBAGENT_PERMISSIBLE_GLOBS", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "modules/**");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    const denied = await harness.callTool({
      toolName: "bash",
      input: { command: 'git diff "$LEFT" "$RIGHT"' },
    });
    expect(denied).toMatchObject({ block: true });
    expect(denied?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
  });

  it("allows a basename after entering a directory inside the subagent scope", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "modules/**");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "cd modules; rg needle policy.ts" },
      }),
    ).resolves.toBeUndefined();
  });

  it("fails startup for an unknown subagent profile", async () => {
    vi.stubEnv("PI_SUBAGENT_PROFILE", "missing");
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });

    await expect(harness.start()).resolves.toBeUndefined();
    expect(harness.errors).toHaveLength(0);
    expect(harness.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Invalid PI_SUBAGENT_PROFILE 'missing'"),
      "error",
    );

    const blocked = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: "git status --short" },
    });
    expect(blocked).toMatchObject({ block: true });
    expect(blocked?.reason).toContain("Invalid PI_SUBAGENT_PROFILE 'missing'");
    expect(blocked?.reason).toContain("The permissions gate remains loaded");
  });

  it("keeps blocking an invalid profile config when a session persists a profile", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-guard-invalid-resume-"),
    );
    const configPath = path.join(directory, "profiles.jsonc");
    fs.writeFileSync(configPath, '{ "profiles": ');

    try {
      vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        entries: [
          {
            type: "custom",
            customType: "pi-guard-profile",
            data: { profile: "builtin:read-only" },
          },
        ],
      });
      await harness.start({ reason: "resume" });

      // Profile restoration must not clear the configuration error: the gate
      // stays in its loud fail-closed state until the file is fixed.
      expect(lastCallArgument({ mock: harness.ui.setStatus, index: 1 })).toBe(
        "invalid-permissions",
      );
      expect(harness.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining(configPath),
        "error",
      );

      const blocked = await harness.callTool({
        toolName: "bash",
        input: { command: "git status --short" },
      });
      expect(blocked).toMatchObject({ block: true });
      expect(blocked?.reason).toContain(configPath);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps blocking an invalid profile config when PI_SUBAGENT_PROFILE is valid", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-guard-invalid-subagent-"),
    );
    const configPath = path.join(directory, "profiles.jsonc");
    fs.writeFileSync(configPath, '{ "profiles": ');

    try {
      vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
      vi.stubEnv("PI_SUBAGENT_PROFILE", "builtin:worker");
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        hasUI: false,
      });
      await harness.start();

      expect(lastCallArgument({ mock: harness.ui.setStatus, index: 1 })).toBe(
        "invalid-permissions",
      );

      const blocked = await harness.callTool({
        toolName: "bash",
        input: { command: "git status --short" },
      });
      expect(blocked).toMatchObject({ block: true });
      expect(blocked?.reason).toContain(configPath);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects commands and tools before start", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });

    await expect(
      harness.callTool({ toolName: "bash", input: { command: "git status" } }),
    ).rejects.toThrow("Harness must be started before callTool");
    await expect(
      harness.runCommand({ name: "profile-select" }),
    ).rejects.toThrow("Harness must be started before runCommand");
  });

  it("starts in the configured default profile and clears its status on shutdown", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });

    await harness.start();

    expect(lastCallArgument({ mock: harness.ui.setStatus, index: 0 })).toBe(
      "permissions",
    );
    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("builtin:default");

    await harness.shutdown();
    expect(harness.ui.setStatus).toHaveBeenLastCalledWith(
      "permissions",
      undefined,
    );
  });

  it("opens the picker, validates, autocompletes, and switches profiles through /profile-select", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    await harness.runCommand({ name: "profile-select" });
    expect(harness.ui.custom).toHaveBeenCalledOnce();
    expect(harness.shortcuts.get("alt+g")?.description).toBe(
      "Search and switch permissions profiles",
    );
    expect(harness.shortcuts.get("ctrl+shift+i")?.description).toBe(
      "Search and switch permissions profiles",
    );
    expect([...harness.shortcuts.keys()]).toEqual(
      expect.arrayContaining([
        "ctrl+shift+a",
        "ctrl+shift+b",
        "ctrl+shift+c",
        "ctrl+shift+d",
        "ctrl+shift+e",
        "ctrl+shift+n",
        "ctrl+shift+r",
        "ctrl+shift+x",
        "ctrl+shift+z",
      ]),
    );

    await harness.runCommand({ name: "profile-select", args: "missing" });
    expect(harness.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Unknown profile 'missing'"),
      "error",
    );

    await harness.runCommand({
      name: "profile-select",
      args: "builtin:read-only",
    });
    expect(harness.entries.at(-1)).toMatchObject({
      customType: "pi-guard-profile",
      data: { profile: "builtin:read-only" },
    });
    const completions = await harness
      .command({ name: "profile-select" })
      .getArgumentCompletions?.("builtin:read");
    expect(completions?.map((completion) => completion.value)).toEqual([
      "builtin:read-only",
    ]);
    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("🔎");
    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("builtin:read-only");
  });

  // The chmod probe below proves nothing as root, which can read any file.
  // Residual: completions that caught EACCES and fell back to the snapshot
  // would also pass.
  it.skipIf(process.getuid?.() === 0)(
    "keeps synchronous profile completions stale until a guarded refresh adopts a changed source",
    async () => {
      const profileSource = ({ name }: { readonly name: string }) =>
        JSON.stringify({
          defaultProfile: name,
          profiles: {
            [name]: {
              description: `Completion profile ${name}.`,
              extends: ["builtin:default"],
            },
          },
        });
      const configPath = writeTempConfig(profileSource({ name: "first" }));
      vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
      });
      await harness.start();
      fs.writeFileSync(configPath, profileSource({ name: "second" }));

      // Completions must not read the source: while it is unreadable, any read
      // throws, so they can only succeed from the adopted snapshot.
      fs.chmodSync(configPath, 0o000);
      const stale = await (async () => {
        try {
          return await harness
            .command({ name: "profile-select" })
            .getArgumentCompletions?.("");
        } finally {
          fs.chmodSync(configPath, 0o600);
        }
      })();
      expect(stale?.map((completion) => completion.value)).toContain("first");
      expect(stale?.map((completion) => completion.value)).not.toContain(
        "second",
      );

      await harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git status --short" },
      });
      const adopted = await harness
        .command({ name: "profile-select" })
        .getArgumentCompletions?.("");
      expect(adopted?.map((completion) => completion.value)).toContain(
        "second",
      );
      expect(adopted?.map((completion) => completion.value)).not.toContain(
        "first",
      );
    },
  );

  it("opens and cancels profile authoring from its shortcut without mutations", async () => {
    const configSource = JSON.stringify({
      defaultProfile: "authoring-base",
      profiles: {
        "authoring-base": {
          description: "Base profile for authoring shortcut cancellation.",
          extends: ["builtin:default"],
        },
      },
    });
    const configPath = writeTempConfig(configSource);
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
    const { harness, shortcutContext } = await createShortcutHarness({
      options: {
        interactionScript: [
          { kind: "custom", response: null },
          {
            kind: "confirm",
            title: profileDraftDiscardTitle,
            message:
              "No profile changes have been written. Discard the complete draft?",
            response: true,
          },
        ],
      },
    });
    await harness.start();
    const initialEntries = [...harness.entries];
    const shortcut = harness.shortcuts.get("ctrl+shift+a");
    if (!shortcut) throw new Error("missing profile-add shortcut");

    await shortcut.handler(shortcutContext);
    harness.assertInteractionsDrained();

    expect(fs.readFileSync(configPath, "utf8")).toBe(configSource);
    expect(harness.entries).toEqual(initialEntries);
    expect(harness.errors).toEqual([]);
  });

  it("runs read-only and Socrates shortcuts directly without synthetic slash-command messages", async () => {
    const configPath = writeTempConfig(
      JSON.stringify({
        defaultProfile: "shortcut-base",
        profiles: {
          "shortcut-base": {
            description: "Base profile for direct shortcut activation.",
            extends: ["builtin:default"],
          },
          socrates: {
            description: "Socrates profile for direct shortcut activation.",
            extends: ["builtin:default"],
          },
        },
      }),
    );
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
    const { harness, shortcutContext } = await createShortcutHarness({
      options: {},
    });
    await harness.start();
    const shortcuts = ["ctrl+shift+r", "ctrl+shift+c", "ctrl+shift+z"] as const;

    for (const shortcut of shortcuts) {
      const registration = harness.shortcuts.get(shortcut);
      if (!registration) throw new Error(`missing shortcut ${shortcut}`);
      await registration.handler(shortcutContext);
    }

    const profileEntryData = harness.entries.flatMap((entry) =>
      entry.type === "custom" && entry.customType === "pi-guard-profile"
        ? [entry.data]
        : [],
    );
    expect(profileEntryData.slice(-3)).toEqual([
      expect.objectContaining({ profile: "builtin:read-only" }),
      expect.objectContaining({ profile: "socrates" }),
      expect.objectContaining({ profile: "shortcut-base" }),
    ]);
    expect(shortcutContext.sessionManager.getEntries()).toEqual(
      harness.entries,
    );
    expect(harness.errors).toEqual([]);
  });

  it("runs sandbox shortcuts directly without synthetic slash-command messages", async () => {
    const { harness, shortcutContext } = await createShortcutHarness({
      options: {},
    });
    await harness.start();
    const shortcuts = [
      "ctrl+shift+b",
      "ctrl+shift+n",
      "ctrl+shift+d",
      "ctrl+shift+x",
    ] as const;

    for (const shortcut of shortcuts) {
      const registration = harness.shortcuts.get(shortcut);
      if (!registration) throw new Error(`missing shortcut ${shortcut}`);
      await registration.handler(shortcutContext);
    }

    const sandboxEntryData = harness.entries.flatMap((entry) =>
      entry.type === "custom" && entry.customType === "pi-guard-sandbox"
        ? [entry.data]
        : [],
    );
    expect(sandboxEntryData.slice(-3)).toEqual([
      expect.objectContaining({ override: "inherit" }),
      expect.objectContaining({ override: "disabled" }),
      expect.objectContaining({ override: "enabled" }),
    ]);
    expect(shortcutContext.sessionManager.getEntries()).toEqual(
      harness.entries,
    );
    expect(harness.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Sandbox active"),
      "info",
    );
  });

  it("restores the persisted read-only profile and its tool policy", async () => {
    const firstSession = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await firstSession.start();
    await firstSession.runCommand({ name: "read-only" });

    const resumedSession = createExtensionHarness({
      extensionTools: otherExtensionTools,
      entries: firstSession.entries,
    });
    await resumedSession.start({ reason: "resume" });

    expect(
      lastCallArgument({ mock: resumedSession.ui.setStatus, index: 1 }),
    ).toContain("builtin:read-only");

    const write = await resumedSession.callTool({
      toolName: "write",
      input: { path: "notes.md", content: "not allowed" },
    });
    expect(write).toMatchObject({ block: true });
  });

  it("allows and denies real default-profile bash rules through tool_call", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git status --short" },
      }),
    ).resolves.toBeUndefined();

    const denied = await harness.callTool({
      toolName: "bash",
      input: { command: "git checkout main" },
    });
    expect(denied).toMatchObject({ block: true });
    expect(denied?.reason).toContain("Command denied by explicit rule");
  });

  it("allows safe default-profile git inspection commands without allowing mutating variants", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    for (const command of [
      "git blame src/example.ts",
      "git rev-list --all --max-count=10",
      "git ls-tree HEAD src",
      "git cat-file -p HEAD",
      "git for-each-ref refs/heads",
      "git remote -v",
      "git stash list",
      "git stash show stash@{0}",
      "git branch --list feature/*",
      "git branch --show-current",
      "git tag --list v*",
      "git worktree list --porcelain",
    ]) {
      await expect(
        harness.callToolWithoutPrompt({
          toolName: "bash",
          input: { command },
        }),
      ).resolves.toBeUndefined();
    }

    for (const command of [
      "git branch -d feature/test",
      "git branch --move old new",
      "git tag -d v1.0.0",
      "git worktree add ../scratch HEAD",
      "git diff --output patch.diff",
      "git fsck --lost-found",
    ]) {
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied).toMatchObject({ block: true });
    }
  });

  it("applies default write paths to Bash output redirection", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git log --oneline > /tmp/pi-history.txt" },
      }),
    ).resolves.toBeUndefined();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "read",
        input: { path: "/tmp/pi-history.txt" },
      }),
    ).resolves.toBeUndefined();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "sed -n '1,20p' /tmp/pi-history.txt" },
      }),
    ).resolves.toBeUndefined();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git log --oneline > history.txt" },
      }),
    ).resolves.toBeUndefined();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: {
          command: "git log --oneline > /tmp/pi-history.txt > history.txt",
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("applies the same Bash path policy to input redirections", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: false,
    });
    await harness.start();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "cat < /tmp/pi-input.txt" },
      }),
    ).resolves.toBeUndefined();

    const outside = await harness.callTool({
      toolName: "bash",
      input: { command: "cat < ../outside.txt" },
    });
    expect(outside).toMatchObject({ block: true });
    expect(harness.ui.custom).toHaveBeenCalledOnce();
  });

  it("denies write-capable find forms in the default profile", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    for (const command of [
      "find . -delete",
      "find . -exec rm {} ;",
      "find . -execdir rm {} ;",
    ]) {
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied).toMatchObject({ block: true });
    }
  });

  it("protects .env* paths while permitting .env.template", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    for (const toolName of ["read", "grep", "ls"] as const) {
      const denied = await harness.callTool({
        toolName,
        input:
          toolName === "grep"
            ? { path: ".env.production", pattern: "SECRET" }
            : { path: ".env.production" },
      });
      expect(denied).toMatchObject({ block: true });
    }

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "read",
        input: { path: ".env.template" },
      }),
    ).resolves.toBeUndefined();
  });

  it("blocks accidental cloud and SSH credential exposure", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    for (const secretPath of [
      ".aws/credentials",
      ".azure/accessTokens.json",
      ".ssh/id_ed25519",
    ]) {
      for (const event of [
        { toolName: "read", input: { path: secretPath } },
        { toolName: "bash", input: { command: `cat ${secretPath}` } },
      ] as const) {
        const denied = await harness.callTool(event);
        expect(denied, JSON.stringify(event)).toMatchObject({ block: true });
        expect(denied?.reason).toContain(
          "protected from disclosure and mutation",
        );
      }
    }

    expect(harness.ui.custom).not.toHaveBeenCalled();
  });

  it("validates shell reader inputs before broad command allow rules", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    for (const command of [
      "cat .env",
      "cat .env.local",
      "head .env.production",
      "tail nested/.env.local",
      "sed -n '1,20p' .env",
      "nl .env",
      "sort .env.test",
      "wc -l .env",
      "file .env",
      "cat .env*",
      "head */.env*",
      "sed -n '1,20p' **/.env*",
      "find . -type f -print0 | xargs -0 cat",
      "bash -c 'cat .env'",
      "eval 'tail .env'",
      'for f in .env*; do cat "$f"; done',
    ]) {
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied, command).toMatchObject({ block: true });
      expect(harness.ui.custom).not.toHaveBeenCalled();
    }

    harness.ui.custom.mockClear();
    for (const command of [
      'f=.env; cat "$f"',
      "name=.env; sed -n '1,20p' \"$name\"",
      'output=history.txt; git log > "$output"',
    ]) {
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied).toMatchObject({ block: true });
      expect(harness.ui.custom).toHaveBeenCalled();
      harness.ui.custom.mockClear();
    }

    for (const profile of ["builtin:read-only", "socrates"] as const) {
      await harness.runCommand({ name: "profile-select", args: profile });
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command: "cat .env" },
      });
      expect(denied).toMatchObject({ block: true });
    }
    const nonInteractive = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await nonInteractive.start();
    await expect(
      nonInteractive.callTool({
        toolName: "bash",
        input: { command: "cat .env" },
      }),
    ).resolves.toMatchObject({ block: true });

    // Return to the default profile for safe-reader allow checks.
    await harness.runCommand({
      name: "profile-select",
      args: "builtin:default",
    });
    for (const command of [
      "cat README.md",
      "sed -n '1,20p' README.md",
      "sed -n '1,20p' src/example.ts",
      "sed -n '1,20p' src/example.ts",
      "nl src/example.ts",
      "sort fixtures/names.txt",
      "wc -l README.md",
      "file README.md",
      "cat .env.template",
      "sed -n '1,20p' nested/.env.template",
    ]) {
      await expect(
        harness.callToolWithoutPrompt({ toolName: "bash", input: { command } }),
      ).resolves.toBeUndefined();
    }
  });

  it("changes protected read and edit access when switching profiles", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          profiles: {
            "read-secrets": {
              description:
                "Protected .env read and edit access override profile.",
              extends: ["builtin:default"],
              protectedPathRules: [{ pattern: ".env", decision: "allow" }],
            },
            "scratch-review": {
              description:
                "Scratch review profile allowing read, edit, and prompted Bash access.",
              tools: { bash: [{ pattern: "*", decision: "ask" }] },
              readPaths: [{ pattern: "*", decision: "allow" }],
              writePaths: [{ pattern: "*", decision: "allow" }],
            },
          },
        }),
      ),
    );

    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();
    const readInput = { path: ".env" };
    const editInput = {
      path: ".env",
      edits: [{ oldText: "PLACEHOLDER", newText: "REDACTED" }],
    };

    await expect(
      harness.callTool({ toolName: "read", input: readInput }),
    ).resolves.toMatchObject({ block: true });
    await expect(
      harness.callTool({ toolName: "edit", input: editInput }),
    ).resolves.toMatchObject({ block: true });

    await harness.runCommand({
      name: "profile-select",
      args: "read-secrets",
    });
    await expect(
      harness.callToolWithoutPrompt({ toolName: "read", input: readInput }),
    ).resolves.toBeUndefined();
    await expect(
      harness.callToolWithoutPrompt({ toolName: "edit", input: editInput }),
    ).resolves.toBeUndefined();

    await harness.runCommand({
      name: "profile-select",
      args: "scratch-review",
    });
    await expect(
      harness.callToolWithoutPrompt({ toolName: "read", input: readInput }),
    ).resolves.toBeUndefined();
    await expect(
      harness.callToolWithoutPrompt({ toolName: "edit", input: editInput }),
    ).resolves.toBeUndefined();
  });

  it("automatically excludes env files from searches", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    const builtInGrepInput: {
      path: string;
      pattern: string;
      glob?: string;
    } = { path: ".", pattern: "DATABASE_URL" };
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "grep",
        input: builtInGrepInput,
      }),
    ).resolves.toBeUndefined();
    // Pi's grep forwards one glob, so every exclusion shares one brace.
    const grepExclusions = builtInGrepInput.glob?.match(/^!\{(.*)\}$/)?.[1];
    expect(grepExclusions?.split(",").map((glob) => `!${glob}`)).toEqual(
      expect.arrayContaining([...defaultProtectedExclusions()]),
    );

    const safeGlobInput = {
      path: ".",
      pattern: "DATABASE_URL",
      glob: "**/*.ts",
    };
    const safeGlobResult = await harness.callTool({
      toolName: "grep",
      input: safeGlobInput,
    });
    expect(safeGlobResult).toMatchObject({ block: true });
    expect(safeGlobResult?.reason).toContain(
      "Pi's built-in grep forwards only one --glob to ripgrep",
    );
    expect(safeGlobInput.glob).toBe("**/*.ts");

    const unsafeGlob = await harness.callTool({
      toolName: "grep",
      input: { path: ".", pattern: "DATABASE_URL", glob: "**/*" },
    });
    expect(unsafeGlob).toMatchObject({ block: true });
    expect(unsafeGlob?.reason).toContain("protected by the active profile");

    const ripgrepInput = { command: "rg DATABASE_URL ." };
    await expect(
      harness.callToolWithoutPrompt({ toolName: "bash", input: ripgrepInput }),
    ).resolves.toBeUndefined();
    const searched = classifyShell(ripgrepInput.command).tokens.filter(
      ({ kind }) => kind === "pattern",
    );
    expect(searched[0]?.value).toBe("DATABASE_URL");
    expect(searched.slice(1).map(({ value }) => value)).toEqual(
      expect.arrayContaining([...defaultProtectedExclusions()]),
    );

    for (const command of ["grep -R DATABASE_URL .", "git grep DATABASE_URL"]) {
      await expect(
        harness.callTool({
          toolName: "bash",
          input: { command },
        }),
      ).resolves.toMatchObject({ block: true });
    }

    for (const command of [
      "rg --glob '**/*' DATABASE_URL .",
      "rg --glob 'secrets/*' DATABASE_URL .",
    ]) {
      await expect(
        harness.callTool({
          toolName: "bash",
          input: { command },
        }),
      ).resolves.toBeUndefined();
    }
  });

  it("applies profile-specific production overrides", async () => {
    vi.stubEnv("PI_GUARD_PROFILE_CONFIG", customProfileConfigPath);
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    const defaultCommit = await harness.callTool({
      toolName: "bash",
      input: { command: "git commit -m test" },
    });
    expect(defaultCommit).toMatchObject({ block: true });

    await harness.runCommand({
      name: "profile-select",
      args: "address-comments",
    });
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git commit -m test" },
      }),
    ).resolves.toBeUndefined();

    await harness.runCommand({
      name: "profile-select",
      args: "review-tools",
    });
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "glab mr view 123" },
      }),
    ).resolves.toBeUndefined();
  });

  it("provides a read-only profile for non-destructive git history inspection", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    await harness.runCommand({ name: "read-only" });
    expect(harness.entries.at(-1)).toMatchObject({
      customType: "pi-guard-profile",
      data: { profile: "builtin:read-only" },
    });
    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("🔎");
    expect(
      lastCallArgument({ mock: harness.ui.setStatus, index: 1 }),
    ).toContain("builtin:read-only");

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git log --all --graph --oneline" },
      }),
    ).resolves.toBeUndefined();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git show HEAD~3:src/example.ts" },
      }),
    ).resolves.toBeUndefined();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "read",
        input: { path: "README.md" },
      }),
    ).resolves.toBeUndefined();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "read",
        input: { path: "/tmp/pi-read-only-scratch.txt" },
      }),
    ).resolves.toBeUndefined();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "find /tmp -maxdepth 1" },
      }),
    ).resolves.toBeUndefined();

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: {
          command: "git log --oneline > /tmp/pi-read-only-redirect.txt",
        },
      }),
    ).resolves.toBeUndefined();

    const outsideRead = await harness.callTool({
      toolName: "read",
      input: { path: path.resolve(process.cwd(), "../outside.txt") },
    });
    expect(outsideRead).toMatchObject({ block: true });
    expect(outsideRead?.reason).toContain("read-only profile");

    for (const command of [
      "find ../outside -maxdepth 1",
      "git log -- ../outside",
      "cd .. && ls",
    ]) {
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied).toMatchObject({ block: true });
      expect(denied?.reason).toContain("Bash path reference");
    }

    const outsideFind = await harness.callTool({
      toolName: "find",
      input: { path: path.resolve(process.cwd(), "../outside"), pattern: "*" },
    });
    expect(outsideFind).toMatchObject({ block: true });

    for (const command of [
      "git pull",
      "git checkout main",
      "git bisect start",
      "git log --oneline > history.txt",
    ]) {
      const denied = await harness.callTool({
        toolName: "bash",
        input: { command },
      });
      expect(denied).toMatchObject({ block: true });
    }

    for (const request of [
      {
        toolName: "edit",
        input: {
          path: "notes.md",
          edits: [{ oldText: "old", newText: "not allowed" }],
        },
      },
      {
        toolName: "write",
        input: { path: "notes.md", content: "not allowed" },
      },
    ]) {
      const denied = await harness.callTool(request);
      expect(denied).toMatchObject({ block: true });
    }

    for (const file of ["handoff.md", "progress.md"]) {
      await expect(
        harness.callToolWithoutPrompt({
          toolName: "write",
          input: { path: file, content: "allowed" },
        }),
      ).resolves.toBeUndefined();

      await expect(
        harness.callToolWithoutPrompt({
          toolName: "edit",
          input: {
            path: file,
            edits: [{ oldText: "allowed", newText: "updated" }],
          },
        }),
      ).resolves.toBeUndefined();
    }

    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git log --oneline > handoff.md" },
      }),
    ).resolves.toBeUndefined();
  });

  it("uses readPaths for proven Bash readers and dedicated reads under read-only", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await harness.start();
    await harness.runCommand({ name: "read-only" });

    // Dedicated read tools evaluate readPaths and keep their normal access.
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "read",
        input: { path: "README.md" },
      }),
    ).resolves.toBeUndefined();

    // Proven reader basenames use the same read authority as dedicated reads.
    const operand = await harness.callTool({
      toolName: "bash",
      input: { command: "cat README.md" },
    });
    expect(operand).toBeUndefined();

    // Proven Git revision objects are not filesystem operands and stay usable.
    await expect(
      harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: "git show HEAD~3:src/example.ts" },
      }),
    ).resolves.toBeUndefined();
  });

  it("asks for unspecified commands and fails closed without a UI", async () => {
    const interactive = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: true,
    });
    await interactive.start();
    await expect(
      interactive.callTool({
        toolName: "bash",
        input: { command: "python scripts/build.py" },
      }),
    ).resolves.toBeUndefined();
    expect(interactive.ui.custom).toHaveBeenCalledOnce();

    const nonInteractive = createExtensionHarness({
      extensionTools: otherExtensionTools,
      hasUI: false,
    });
    await nonInteractive.start();
    const blocked = await nonInteractive.callTool({
      toolName: "bash",
      input: { command: "python scripts/build.py" },
    });
    expect(blocked).toMatchObject({ block: true });
    expect(nonInteractive.ui.custom).not.toHaveBeenCalled();
  });

  it("gates outside paths and denies protected paths through path tools", async () => {
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
      confirm: false,
    });
    await harness.start();

    const outside = await harness.callTool({
      toolName: "read",
      input: { path: path.resolve(process.cwd(), "../outside.txt") },
    });
    expect(outside).toMatchObject({ block: true });
    expect(harness.ui.custom).toHaveBeenCalledOnce();

    harness.ui.custom.mockClear();
    const protectedPath = await harness.callTool({
      toolName: "read",
      input: { path: ".env" },
    });
    expect(protectedPath).toMatchObject({ block: true });
    expect(protectedPath?.reason).toContain("denied by policy");
    expect(harness.ui.custom).not.toHaveBeenCalled();
  });

  it("returns configured steering from custom deny rules", async () => {
    vi.stubEnv(
      "PI_GUARD_PROFILE_CONFIG",
      writeTempConfig(
        JSON.stringify({
          defaultProfile: "script-steering",
          profiles: {
            "script-steering": {
              description:
                "Bash script denial policy steering npx vitest usage to the test script.",
              extends: ["builtin:default"],
              tools: {
                bash: [
                  {
                    pattern: "npx vitest *",
                    decision: "deny",
                    guidance:
                      "Use the configured test script instead.\n\nSuggested alternatives:\n- npm test -- <requested test filters>",
                  },
                ],
              },
            },
          },
        }),
      ),
    );
    const harness = createExtensionHarness({
      extensionTools: otherExtensionTools,
    });
    await harness.start();

    const denied = await harness.callTool({
      toolName: "bash",
      input: { command: "npx vitest src/example.test.ts" },
    });

    expect(denied?.reason).toContain(
      "Policy guidance:\nUse the configured test script instead.\n\nSuggested alternatives:\n- npm test -- <requested test filters>",
    );
  });

  describe("tool selection", () => {
    it("preserves Pi's default active tools on session start", async () => {
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
      });
      await harness.start();

      expect(harness.errors).toHaveLength(0);
      expect(harness.setActiveToolsMock).not.toHaveBeenCalled();
      expect(harness.getActiveTools()).toEqual([
        "read",
        "bash",
        "edit",
        "write",
      ]);
    });

    it("preserves the active tool set across profile switches", async () => {
      const harness = createExtensionHarness({
        extensionTools: otherExtensionTools,
        activeTools: ["read", "bash", "edit", "write", "webfetch"],
        registeredTools: [
          "read",
          "bash",
          "edit",
          "write",
          "grep",
          "find",
          "ls",
          "webfetch",
        ],
      });
      await harness.start();

      await harness.runCommand({
        name: "profile-select",
        args: "builtin:read-only",
      });

      expect(harness.setActiveToolsMock).not.toHaveBeenCalled();
      expect(harness.getActiveTools()).toEqual([
        "read",
        "bash",
        "edit",
        "write",
        "webfetch",
      ]);
    });
  });
});
