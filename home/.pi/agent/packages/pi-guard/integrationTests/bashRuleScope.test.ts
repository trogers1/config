import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bashRuleScope,
  formatBashRuleScope,
  type ProfileConfigFile,
  type Rule,
} from "../modules/policyHelpers";
import {
  loadProfileConfig,
  loadRawProfileConfig,
} from "../modules/profileConfig";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import {
  createExtensionHarness,
  lastCallArgument,
} from "./support/extensionHarness";
import {
  allowOnceChoice,
  denyChoice,
  saveBashDecision,
  saveRulesChoice,
} from "./support/profileUpdateTestSupport";

/**
 * Bash rules scoped to a working directory (`cwd`), and rules that run
 * their command outside the kernel sandbox (`sandbox: "off"`). Every
 * profile here is a test fixture; none comes from a user config.
 */

const temporaryDirectories: string[] = [];
const environmentKeys = [
  "PI_GUARD_PROFILE_CONFIG",
  "PI_SUBAGENT_PROFILE",
  "PI_SUBAGENT_PERMISSIBLE_GLOBS",
] as const;
const savedEnvironment = Object.fromEntries(
  environmentKeys.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  for (const key of environmentKeys) {
    const value = savedEnvironment[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

/** A probe command no shipped rule decides, so only fixture rules apply. */
const probe = "pi-guard-scope-probe";
const unsandboxedNotice = "Ran outside the kernel sandbox";

type Layout = {
  readonly root: string;
  /** Where the session runs. */
  readonly project: string;
  /** A directory a rule is scoped to. */
  readonly tool: string;
  /** A directory outside the project. */
  readonly elsewhere: string;
  /** A link inside the project that leads to `elsewhere`. */
  readonly escape: string;
  /** Under the project, but the sandbox denies writes there. */
  readonly blocked: string;
};

function layout(): Layout {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-rule-scope-")),
  );
  temporaryDirectories.push(root);
  const project = path.join(root, "project");
  const tool = path.join(project, "tool");
  const elsewhere = path.join(root, "elsewhere");
  const escape = path.join(project, "escape");
  const blocked = path.join(project, "blocked");
  for (const directory of [project, tool, elsewhere, blocked])
    fs.mkdirSync(directory, { recursive: true });
  fs.symlinkSync(elsewhere, escape);
  return { root, project, tool, elsewhere, escape, blocked };
}

function writeProfile({
  root,
  rules,
  sandbox = false,
  extraProfiles = {},
}: {
  readonly root: string;
  readonly rules: Rule[];
  readonly sandbox?: ProfileConfigFile["profiles"][string]["sandbox"];
  /** Profiles beside the default `scoped` one. */
  readonly extraProfiles?: ProfileConfigFile["profiles"];
}): string {
  const configPath = path.join(root, "profiles.jsonc");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      defaultProfile: "scoped",
      profiles: {
        scoped: {
          description: "Fixture profile with working-directory scoped rules",
          extends: ["builtin:default"],
          readPaths: [{ pattern: "*", decision: "allow" }],
          writePaths: [{ pattern: "*", decision: "allow" }],
          tools: { bash: rules },
          sandbox,
        },
        ...extraProfiles,
      },
    } satisfies ProfileConfigFile),
  );
  return configPath;
}

/** A harness for a Pi session started in `cwd`. */
async function startedHarness({
  configPath,
  cwd,
  interactiveUi = false,
}: {
  readonly configPath: string;
  readonly cwd: string;
  /** Whether ASKs prompt, so a test can answer them. */
  readonly interactiveUi?: boolean;
}): Promise<ReturnType<typeof createExtensionHarness>> {
  process.env.PI_GUARD_PROFILE_CONFIG = configPath;
  // The gate captures process.cwd when the extension registers.
  const previous = process.cwd();
  let harness: ReturnType<typeof createExtensionHarness>;
  try {
    process.chdir(cwd);
    harness = createExtensionHarness({ contextCwd: cwd, interactiveUi });
  } finally {
    process.chdir(previous);
  }
  await harness.start();
  expect(harness.errors).toEqual([]);
  return harness;
}

async function decisionFor({
  harness,
  command,
}: {
  readonly harness: ReturnType<typeof createExtensionHarness>;
  readonly command: string;
}): Promise<string> {
  const { decision } = await harness.observeDecision({
    toolName: "bash",
    input: { command },
  });
  return decision;
}

/** Whether `/permissions explain` reports `command` running unsandboxed. */
async function unsandboxedFor({
  harness,
  command,
}: {
  readonly harness: ReturnType<typeof createExtensionHarness>;
  readonly command: string;
}): Promise<boolean> {
  await harness.runCommand({
    name: "permissions",
    args: `explain bash ${command}`,
  });
  const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
  if (typeof report !== "string")
    throw new Error(`no /permissions explain report for ${command}`);
  return report.includes("Runs outside the kernel sandbox");
}

describe("Bash rules scoped to a working directory", () => {
  it("decide a command only where it runs in their directory", async () => {
    const { root, project, tool } = layout();
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [{ pattern: probe, cwd: tool, decision: "allow" }],
      }),
      cwd: project,
    });
    try {
      expect(await decisionFor({ harness, command: probe })).toBe("ask");
      expect(
        await decisionFor({ harness, command: `cd tool && ${probe}` }),
      ).toBe("allow");
      expect(
        await decisionFor({ harness, command: `cd ${tool} && ${probe}` }),
      ).toBe("allow");
      // Leaving the directory again leaves the rule's scope.
      expect(
        await decisionFor({ harness, command: `cd tool && cd .. && ${probe}` }),
      ).toBe("ask");
    } finally {
      await harness.shutdown();
    }
  });

  it("match a subtree with path-rule syntax", async () => {
    const { root, project, tool } = layout();
    fs.mkdirSync(path.join(tool, "nested"));
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [{ pattern: probe, cwd: `${tool}/**`, decision: "allow" }],
      }),
      cwd: project,
    });
    try {
      expect(
        await decisionFor({ harness, command: `cd tool/nested && ${probe}` }),
      ).toBe("allow");
      expect(await decisionFor({ harness, command: probe })).toBe("ask");
    } finally {
      await harness.shutdown();
    }
  });

  it("never allow where the directory is unknown, but still deny there", async () => {
    const { root, project, tool } = layout();
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          { pattern: probe, cwd: tool, decision: "allow" },
          { pattern: `${probe} --stop`, cwd: tool, decision: "deny" },
        ],
      }),
      cwd: project,
    });
    try {
      expect(
        await decisionFor({
          harness,
          command: `cd "$PI_GUARD_SCOPE_DIR" && ${probe}`,
        }),
      ).toBe("ask");
      expect(
        await decisionFor({
          harness,
          command: `cd "$PI_GUARD_SCOPE_DIR" && ${probe} --stop`,
        }),
      ).toBe("deny");
    } finally {
      await harness.shutdown();
    }
  });

  it("treat a $'…' escape as unknown only where Bash would decode it differently", async () => {
    const { root, project } = layout();
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [{ pattern: `${probe} *`, decision: "allow" }],
      }),
      cwd: project,
    });
    try {
      // unbash decodes these exactly as Bash does.
      for (const argument of ["$'a\\nb'", "$'\\t'", "$'it\\'s'"])
        expect(
          await decisionFor({ harness, command: `${probe} ${argument}` }),
          argument,
        ).toBe("allow");
      // unbash keeps these as text that Bash decodes to something else.
      for (const argument of [
        "$'\\x2e'env",
        "$'\\057etc'",
        "$'\\cA'",
        "$'\\?'",
      ])
        expect(
          await decisionFor({ harness, command: `${probe} ${argument}` }),
          argument,
        ).toBe("ask");
    } finally {
      await harness.shutdown();
    }
  });

  it("do not allow through a link that leads outside their directory", async () => {
    const { root, project } = layout();
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [{ pattern: probe, cwd: `${project}/**`, decision: "allow" }],
      }),
      cwd: project,
    });
    try {
      expect(
        await decisionFor({ harness, command: `cd tool && ${probe}` }),
      ).toBe("allow");
      expect(
        await decisionFor({ harness, command: `cd escape && ${probe}` }),
      ).toBe("ask");
    } finally {
      await harness.shutdown();
    }
  });

  it("outrank an equally specific command rule, and a narrower cwd wins", async () => {
    const { root, project, tool } = layout();
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          // Listed first, so composition order alone would not decide.
          { pattern: probe, cwd: tool, decision: "allow" },
          { pattern: probe, cwd: `${project}/**`, decision: "deny" },
          { pattern: probe, decision: "ask" },
        ],
      }),
      cwd: project,
    });
    try {
      expect(
        await decisionFor({ harness, command: `cd tool && ${probe}` }),
      ).toBe("allow");
      expect(await decisionFor({ harness, command: probe })).toBe("deny");
      expect(await decisionFor({ harness, command: `cd / && ${probe}` })).toBe(
        "ask",
      );
    } finally {
      await harness.shutdown();
    }
  });

  it("keep their scope when an ASK they raised is saved, so the save takes effect", async () => {
    const { root, tool } = layout();
    const asking = { pattern: probe, cwd: tool, decision: "ask" } as const;
    const configPath = writeProfile({ root, rules: [asking] });
    const harness = await startedHarness({
      configPath,
      cwd: tool,
      interactiveUi: true,
    });
    try {
      // The save restarts the call, which the saved rule now allows.
      await saveBashDecision({
        harness,
        command: probe,
        decision: "allow",
        // The form names the rule that asked, with its scope.
        inspectForm: (form) =>
          expect(form.render(400).join("\n")).toContain(
            `${asking.pattern}${formatBashRuleScope({ scope: bashRuleScope({ rule: asking }) })} → ${asking.decision}`,
          ),
      });

      expect(
        loadRawProfileConfig({ configPath })?.profiles.scoped?.tools?.bash,
      ).toEqual([{ ...asking, decision: "allow" }]);
      await harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: probe },
      });
    } finally {
      await harness.shutdown();
    }
  });

  it("stay when a command a broader asking rule decides is saved", async () => {
    const { root, tool } = layout();
    const asking = {
      pattern: `${probe} *`,
      cwd: tool,
      decision: "ask",
    } as const satisfies Rule;
    const saved = `${probe} arg`;
    const configPath = writeProfile({ root, rules: [asking] });
    const harness = await startedHarness({
      configPath,
      cwd: tool,
      interactiveUi: true,
    });
    try {
      await saveBashDecision({
        harness,
        command: saved,
        decision: "allow",
      });

      expect(
        loadRawProfileConfig({ configPath })?.profiles.scoped?.tools?.bash,
      ).toEqual([asking, { pattern: saved, cwd: tool, decision: "allow" }]);
      await harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command: saved },
      });
      // Another argument is still the asking rule's to decide.
      const another = harness.callTool({
        toolName: "bash",
        input: { command: `${probe} another` },
      });
      (await harness.ui.waitForPermissionChoice()).choose(denyChoice);
      expect(await another).toMatchObject({ block: true });
    } finally {
      await harness.shutdown();
    }
  });

  it("save every scope one command asked in", async () => {
    const { root, tool, blocked } = layout();
    const asking = [tool, blocked].map(
      (cwd) => ({ pattern: probe, cwd, decision: "ask" }) as const,
    );
    const command = `cd ${tool} && ${probe} && cd ${blocked} && ${probe}`;
    const configPath = writeProfile({ root, rules: asking });
    const harness = await startedHarness({
      configPath,
      cwd: tool,
      interactiveUi: true,
    });
    try {
      await saveBashDecision({ harness, command, decision: "allow" });

      expect(
        loadRawProfileConfig({ configPath })?.profiles.scoped?.tools?.bash,
      ).toEqual(asking.map((rule) => ({ ...rule, decision: "allow" })));
      await harness.callToolWithoutPrompt({
        toolName: "bash",
        input: { command },
      });
    } finally {
      await harness.shutdown();
    }
  });

  it("keep each scope's own edits when the skipped rows are offered again", async () => {
    const { root, project, tool, blocked } = layout();
    const asking = [tool, blocked, project].map(
      (cwd) => ({ pattern: probe, cwd, decision: "ask" }) as const,
    );
    const edit = " edited";
    const command = `cd ${tool} && ${probe} && cd ${blocked} && ${probe} && cd ${project} && ${probe}`;
    const configPath = writeProfile({ root, rules: asking });
    const harness = await startedHarness({
      configPath,
      cwd: project,
      interactiveUi: true,
    });
    try {
      const pending = harness.callTool({
        toolName: "bash",
        input: { command },
      });
      (await harness.ui.waitForPermissionChoice()).choose(saveRulesChoice);
      const form = await harness.ui.waitForRuleForm();
      // Edit and skip the first scope, skip the second, and save the third.
      for (let index = 0; index < probe.length; index++)
        form.press("ArrowRight");
      form.type(edit);
      form.press("Tab"); // allow → deny
      form.press("Tab"); // deny → skip
      form.press("CtrlArrowDown");
      form.press("Tab");
      form.press("Tab");
      form.press("Enter");

      (await harness.ui.waitForPermissionChoice()).choose(saveRulesChoice);
      const again = await harness.ui.waitForRuleForm();
      const offeredAgain = again.render(400).join("\n");
      // Only the first scope's row was edited.
      expect(offeredAgain.split(`${probe}${edit}`)).toHaveLength(2);
      expect(offeredAgain).toContain(`cwd=${blocked}`);
      expect(offeredAgain).toContain(`cwd=${tool}`);
      again.press("Escape");
      (await harness.ui.waitForPermissionChoice()).choose(denyChoice);
      await pending;
    } finally {
      await harness.shutdown();
    }
  });

  it.each([
    { sandbox: undefined, offered: true },
    { sandbox: "off", offered: false },
  ] as const)(
    "offer saving an ASK only when it is not unsandboxed: sandbox $sandbox",
    async ({ sandbox, offered }) => {
      const { root, tool } = layout();
      const harness = await startedHarness({
        configPath: writeProfile({
          root,
          rules: [{ pattern: probe, cwd: tool, decision: "ask", sandbox }],
        }),
        cwd: tool,
        interactiveUi: true,
      });
      try {
        const pending = harness.callTool({
          toolName: "bash",
          input: { command: probe },
        });
        const picker = await harness.ui.waitForPermissionChoice();
        const shown = picker.render().join("\n");
        expect(shown).toContain(denyChoice);
        expect(shown).toContain(allowOnceChoice);
        expect(shown.includes(saveRulesChoice)).toBe(offered);
        picker.choose(denyChoice);
        expect(await pending).toMatchObject({ block: true });
      } finally {
        await harness.shutdown();
      }
    },
  );

  it("are explained with their scope", async () => {
    const { root, tool } = layout();
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          { pattern: probe, cwd: tool, decision: "allow", sandbox: "off" },
        ],
      }),
      cwd: tool,
    });
    try {
      await harness.runCommand({
        name: "permissions",
        args: `explain bash ${probe}`,
      });
      const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
      expect(report).toContain("Decision: allow");
      expect(report).toContain(`${probe} cwd=${tool} sandbox=off`);
      expect(report).toContain("Runs outside the kernel sandbox");
    } finally {
      await harness.shutdown();
    }
  });

  it("credit a cd only to the directory Bash enters", async () => {
    const { root, tool } = layout();
    const sub = path.join(tool, "sub");
    fs.mkdirSync(sub);
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          { pattern: probe, cwd: "~/**", decision: "allow", sandbox: "off" },
          {
            pattern: probe,
            cwd: `${sub}/**`,
            decision: "allow",
            sandbox: "off",
          },
        ],
      }),
      cwd: tool,
    });
    const cdpath = process.env.CDPATH;
    try {
      delete process.env.CDPATH;
      expect(
        await unsandboxedFor({ harness, command: `cd ~ && ${probe}` }),
      ).toBe(true);
      expect(
        await unsandboxedFor({ harness, command: `cd sub && ${probe}` }),
      ).toBe(true);
      // Bash leaves a quoted or escaped ~ literal: a directory named ~.
      // Each read as an unquoted ~ would credit home, which `~/**` allows.
      for (const target of ["'~'", "\\~", '~"/"'])
        expect(
          await unsandboxedFor({
            harness,
            command: `cd ${target} && ${probe}`,
          }),
          target,
        ).toBe(false);
      // Bash decodes $'sub/\x2e\x2e' to sub/.., outside sub; a directory
      // literally named \x2e\x2e under sub must not be credited instead.
      fs.mkdirSync(path.join(sub, "\\x2e\\x2e"));
      expect(
        await unsandboxedFor({
          harness,
          command: `cd $'sub/\\x2e\\x2e' && ${probe}`,
        }),
      ).toBe(false);
      // With CDPATH set, Bash may enter some other sub.
      process.env.CDPATH = root;
      expect(
        await unsandboxedFor({ harness, command: `cd sub && ${probe}` }),
      ).toBe(false);
      expect(
        await unsandboxedFor({ harness, command: `cd ./sub && ${probe}` }),
      ).toBe(true);
    } finally {
      if (cdpath === undefined) delete process.env.CDPATH;
      else process.env.CDPATH = cdpath;
      await harness.shutdown();
    }
  });

  it("do not credit a cd that Bash expands but unbash reads as text", async () => {
    const { root, tool } = layout();
    const sub = path.join(tool, "sub");
    // Directories named as Guard would read each target, inside the scope.
    for (const name of ["x=~", "{..,b c}", "{..,b c{}}"])
      fs.mkdirSync(path.join(sub, name), { recursive: true });
    const plain = `${probe} plain`;
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          { pattern: plain, cwd: `${sub}/**`, decision: "allow" },
          {
            pattern: probe,
            cwd: `${sub}/**`,
            decision: "allow",
            sandbox: "off",
          },
        ],
      }),
      cwd: sub,
    });
    try {
      // Bash's targets are sub/x=$HOME/.. and sub/.., neither the
      // directory Guard would read each as.
      for (const target of [
        "x=~/..",
        "{..,'b c'}",
        "{'..',b\\ c}",
        // Bash pairs the inner braces and still expands the outer ones.
        "{..,'b c'{}}",
      ]) {
        expect(
          await decisionFor({ harness, command: `cd ${target} && ${plain}` }),
          target,
        ).toBe("ask");
        expect(
          await unsandboxedFor({
            harness,
            command: `cd ${target} && ${probe}`,
          }),
          target,
        ).toBe(false);
      }
      // Quoted, Bash enters the literal directory, which is credited.
      for (const target of ["'x=~'", "x='~'", "'{..,b c}'", "\\{..,b\\ c\\}"]) {
        expect(
          await decisionFor({ harness, command: `cd ${target} && ${plain}` }),
          target,
        ).toBe("allow");
        expect(
          await unsandboxedFor({
            harness,
            command: `cd ${target} && ${probe}`,
          }),
          target,
        ).toBe(true);
      }
    } finally {
      await harness.shutdown();
    }
  });
});

describe('Bash rules with sandbox "off"', () => {
  it.each([
    {
      name: "without a cwd",
      rule: { pattern: probe, decision: "allow", sandbox: "off" },
      message: 'sets sandbox "off" without a cwd',
    },
    ...[
      `${probe} * --last`,
      `${probe}*`,
      `${probe} ?`,
      `${probe} *`,
      `${probe} -- * *`,
      `FOO=* ${probe} -- *`,
    ].map((pattern) => ({
      name: `with the wildcard pattern '${pattern}'`,
      rule: {
        pattern,
        cwd: "/",
        decision: "allow",
        sandbox: "off",
      } satisfies Rule,
      message: 'its pattern has a wildcard other than a trailing " -- *"',
    })),
    ...[
      "-- *",
      "FOO=1 -- *",
      "FOO=1",
      'FOO="a b"',
      `cd /tmp && ${probe}`,
      // A wrapper runs a different program than the one the rule names.
      `env ${probe}`,
      `exec ${probe}`,
      // The "--" before the tail must be its own word.
      `${probe}\\ -- *`,
    ].map((pattern) => ({
      name: `with the command-less pattern '${pattern}'`,
      rule: {
        pattern,
        cwd: "/",
        decision: "allow",
        sandbox: "off",
      } satisfies Rule,
      message: "its pattern is not one literal command",
    })),
  ] satisfies ReadonlyArray<{
    name: string;
    rule: Rule;
    message: string;
  }>)("are rejected when the profile loads $name", ({ rule, message }) => {
    const { root } = layout();
    const configPath = writeProfile({ root, rules: [rule] });
    expect(() =>
      loadProfileConfig({ configPath, runtimeInputs: piRuntimeInputs({}) }),
    ).toThrow(message);
  });

  /** Sandbox writes are denied under `blocked`; the gate allows them. */
  const sandbox = {
    network: "deny",
    extraDenyWritePaths: ["blocked"],
  } satisfies ProfileConfigFile["profiles"][string]["sandbox"];

  async function run({
    harness,
    command,
  }: {
    readonly harness: ReturnType<typeof createExtensionHarness>;
    readonly command: string;
  }): Promise<{ readonly exitCode: unknown; readonly output: string }> {
    const call = harness.createToolCall({
      toolName: "bash",
      input: { command, timeout: 10 },
    });
    const gate = await harness.callTool(call);
    expect(gate?.block, gate?.reason).not.toBe(true);
    const result = await harness.executeTool({
      name: "bash",
      params: { command, timeout: 10 },
      toolCallId: call.toolCallId,
    });
    const exitCode =
      typeof result === "object" &&
      result !== null &&
      "details" in result &&
      typeof result.details === "object" &&
      result.details !== null &&
      "exitCode" in result.details
        ? result.details.exitCode
        : undefined;
    return { exitCode, output: JSON.stringify(result) };
  }

  it("run their exact command outside the kernel sandbox, and say so", async () => {
    const { root, project, blocked } = layout();
    const command = "touch blocked/unsandboxed";
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          { pattern: command, cwd: project, decision: "allow", sandbox: "off" },
        ],
        sandbox,
      }),
      cwd: project,
    });
    try {
      const unsandboxed = await run({ harness, command });
      expect(unsandboxed.exitCode, unsandboxed.output).toBe(0);
      expect(unsandboxed.output).toContain(unsandboxedNotice);
      expect(fs.existsSync(path.join(blocked, "unsandboxed"))).toBe(true);

      // A cd before it is not a command the rule must decide.
      fs.rmSync(path.join(blocked, "unsandboxed"));
      const afterCd = await run({ harness, command: `cd . && ${command}` });
      expect(afterCd.exitCode, afterCd.output).toBe(0);
      expect(fs.existsSync(path.join(blocked, "unsandboxed"))).toBe(true);
    } finally {
      await harness.shutdown();
    }
  }, 40_000);

  // D-4: a switch through /profile-select keeps the configuration revision,
  // so only the approval's profile shows the decision is no longer in force.
  it("refuse an approval when the profile changed between the decision and the run", async () => {
    const { root, project, blocked } = layout();
    const command = "touch blocked/unsandboxed";
    const otherProfile = "other";
    const configPath = writeProfile({
      root,
      rules: [
        { pattern: command, cwd: project, decision: "allow", sandbox: "off" },
      ],
      extraProfiles: {
        [otherProfile]: {
          description: "Fixture profile the session switches to",
          extends: ["builtin:default"],
          sandbox: false,
        },
      },
    });
    const harness = await startedHarness({ configPath, cwd: project });
    try {
      const call = harness.createToolCall({
        toolName: "bash",
        input: { command, timeout: 10 },
      });
      const gate = await harness.callTool(call);
      expect(gate?.block, gate?.reason).not.toBe(true);
      await harness.runCommand({
        name: "profile-select",
        args: otherProfile,
      });

      const result = await harness.executeTool({
        name: "bash",
        params: { command, timeout: 10 },
        toolCallId: call.toolCallId,
      });

      expect(JSON.stringify(result)).toContain(
        "Unsandboxed Bash approval changed before execution",
      );
      expect(fs.existsSync(path.join(blocked, "unsandboxed"))).toBe(false);
    } finally {
      await harness.shutdown();
    }
  });

  it("accept literal arguments after --, but only as one plain command", async () => {
    const { root, project, blocked } = layout();
    const command = "touch blocked/unsandboxed --";
    const created = (name: string) => fs.existsSync(path.join(blocked, name));
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          {
            pattern: `${command} *`,
            cwd: project,
            decision: "allow",
            sandbox: "off",
          },
          // Sandboxed allows, so only the kernel sandbox stops these.
          { pattern: "touch blocked/substituted", decision: "allow" },
          { pattern: `FOO=1 ${command} *`, decision: "allow" },
          {
            pattern: `BAR=1 ${command} *`,
            cwd: project,
            decision: "allow",
            sandbox: "off",
          },
        ],
        sandbox,
      }),
      cwd: project,
    });
    try {
      const withArguments = await run({
        harness,
        command: `cd . && ${command} blocked/second 'blocked/third'`,
      });
      expect(withArguments.exitCode, withArguments.output).toBe(0);
      expect(withArguments.output).toContain(unsandboxedNotice);
      for (const name of ["unsandboxed", "second", "third"]) {
        expect(created(name), name).toBe(true);
        fs.rmSync(path.join(blocked, name));
      }

      // An exact assignment the rule names is part of the command.
      const assigned = await run({
        harness,
        command: `BAR=1 ${command} blocked/second`,
      });
      expect(assigned.exitCode, assigned.output).toBe(0);
      expect(assigned.output).toContain(unsandboxedNotice);
      for (const name of ["unsandboxed", "second"]) {
        expect(created(name), name).toBe(true);
        fs.rmSync(path.join(blocked, name));
      }

      // The tail starts at a real "--" word, not text that looks like one,
      // and an option before it is not a trailing argument.
      for (const lookalike of [
        `touch blocked/unsandboxed --\u00a0blocked/second`,
        `touch blocked/unsandboxed "-- blocked/second"`,
        `touch blocked/unsandboxed --no-create -- blocked/second`,
        // Reads as the rule's BAR=1 as text, but Bash assigns "1" plus a
        // non-breaking space.
        `BAR=1${String.fromCharCode(0xa0)} ${command} blocked/second`,
        // Reads as the rule's words, but Bash passes one word
        // "blocked/unsandboxed<nbsp>--", which touch creates.
        `touch blocked/unsandboxed${String.fromCharCode(0xa0)}-- blocked/second`,
      ]) {
        const gate = await harness.callTool(
          harness.createToolCall({
            toolName: "bash",
            input: { command: lookalike, timeout: 10 },
          }),
        );
        if (gate?.block !== true) {
          const result = await run({ harness, command: lookalike });
          expect(result.output, lookalike).not.toContain(unsandboxedNotice);
        }
        expect(fs.readdirSync(blocked), lookalike).toEqual([]);
      }

      // Each matches the rule's normalized text, but runs more than the
      // literal command it names.
      for (const bypass of [
        `${command} blocked/second > blocked/log`,
        `${command} blocked/second <<EOF\nx\nEOF`,
        `{ ${command} blocked/second; } > blocked/log`,
        `( ${command} blocked/second )`,
        `cd . > blocked/log && ${command} blocked/second`,
        `cd . & ${command} blocked/second`,
        `${command} blocked/second &`,
        `cd . ; ${command} blocked/second`,
        `${command} $(touch blocked/substituted)`,
        // The cd word is the one non-literal word the shape admits.
        `cd "$(touch blocked/substituted)" && ${command} blocked/second`,
        `${command} blocked/*`,
        `${command} blocked/{second,log}`,
        // Bash decodes the escape; unbash keeps it as text.
        `${command} $'blocked\\x2fsecond'`,
        `exec ${command} blocked/second`,
        `env ${command} blocked/second`,
      ]) {
        const gate = await harness.callToolDecisivelyWithoutPrompt({
          toolName: "bash",
          input: { command: bypass },
        });
        expect(gate, bypass).toMatchObject({ block: true });
        expect(gate?.reason, bypass).toContain("No command ran.");
      }
      const redirected = await harness.callToolDecisivelyWithoutPrompt({
        toolName: "bash",
        input: { command: `${command} blocked/second > blocked/log` },
      });
      expect(redirected?.reason).toContain(`\n  ${command} blocked/second`);
      // No retry is offered when the isolated command still cannot qualify.
      const globbed = await harness.callToolDecisivelyWithoutPrompt({
        toolName: "bash",
        input: { command: `${command} blocked/*` },
      });
      expect(globbed?.reason).not.toContain("Retry");

      const prefixed = await run({
        harness,
        command: `FOO=1 ${command} blocked/second`,
      });
      expect(prefixed.exitCode, prefixed.output).not.toBe(0);
      expect(prefixed.output).not.toContain(unsandboxedNotice);
      for (const name of ["unsandboxed", "second", "log", "substituted"])
        expect(created(name), name).toBe(false);
    } finally {
      await harness.shutdown();
    }
  }, 40_000);

  it("blocks a mixed call before running and gives an exact retry", async () => {
    const { root, project, tool, blocked } = layout();
    const command = "touch ../blocked/unsandboxed";
    const retryCommand = `cd '${tool}' && ${command}`;
    fs.writeFileSync(path.join(tool, "fixture-env"), "");
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          { pattern: command, cwd: tool, decision: "allow", sandbox: "off" },
          { pattern: "true", decision: "allow" },
          { pattern: "false", decision: "deny" },
          { pattern: "source ./fixture-env", decision: "allow" },
        ],
        sandbox,
      }),
      cwd: project,
    });
    try {
      const mixed = `true && cd tool && ${command} | true`;
      for (const wrapped of [
        mixed,
        `cd tool && source ./fixture-env; ${command} | true`,
        `cd tool && ${command} > retry.log 2>&1`,
        `cd tool && source ./fixture-env; ${command} > retry.log 2>&1; true`,
      ]) {
        const gate = await harness.callToolDecisivelyWithoutPrompt({
          toolName: "bash",
          input: { command: wrapped },
        });
        expect(gate, wrapped).toMatchObject({ block: true });
        expect(gate?.reason, wrapped).toContain("No command ran.");
        expect(gate?.reason, wrapped).toContain(
          `Retry each of these in its own Bash call, exactly as shown:\n  ${retryCommand}`,
        );
      }
      expect(fs.existsSync(path.join(blocked, "unsandboxed"))).toBe(false);

      await harness.runCommand({
        name: "permissions",
        args: `explain bash ${mixed}`,
      });
      const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
      expect(report).toContain("Decision: deny");
      expect(report).toContain("Retry each of these");

      const denied = await harness.callToolDecisivelyWithoutPrompt({
        toolName: "bash",
        input: { command: `false && ${retryCommand}` },
      });
      expect(denied).toMatchObject({ block: true });
      expect(denied?.reason).not.toContain("Retry each of these");

      const retry = await run({ harness, command: retryCommand });
      expect(retry.exitCode, retry.output).toBe(0);
      expect(retry.output).toContain(unsandboxedNotice);
      expect(fs.existsSync(path.join(blocked, "unsandboxed"))).toBe(true);
    } finally {
      await harness.shutdown();
    }
  }, 40_000);

  it("keep the sandbox outside their cwd", async () => {
    const { root, project, tool, blocked } = layout();
    const command = "touch ../blocked/unsandboxed";
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          { pattern: command, cwd: project, decision: "allow", sandbox: "off" },
          { pattern: command, decision: "allow" },
        ],
        sandbox,
      }),
      cwd: tool,
    });
    try {
      const result = await run({ harness, command });
      expect(result.exitCode, result.output).not.toBe(0);
      expect(fs.existsSync(path.join(blocked, "unsandboxed"))).toBe(false);
    } finally {
      await harness.shutdown();
    }
  }, 40_000);

  it("keep the sandbox for a subagent with a write scope", async () => {
    const { root, project, blocked } = layout();
    const command = "touch blocked/unsandboxed";
    process.env.PI_SUBAGENT_PERMISSIBLE_GLOBS = ".";
    const harness = await startedHarness({
      configPath: writeProfile({
        root,
        rules: [
          { pattern: command, cwd: project, decision: "allow", sandbox: "off" },
        ],
        sandbox,
      }),
      cwd: project,
    });
    try {
      const result = await run({ harness, command });
      expect(result.exitCode, result.output).not.toBe(0);
      expect(result.output).not.toContain(unsandboxedNotice);
      expect(fs.existsSync(path.join(blocked, "unsandboxed"))).toBe(false);
    } finally {
      await harness.shutdown();
    }
  }, 40_000);
});
