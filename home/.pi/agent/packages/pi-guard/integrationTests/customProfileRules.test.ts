import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { explainPiPermission } from "../modules/piToolOperations";
import type { ProfileConfigFile, Rule } from "../modules/policyHelpers";
import {
  loadProfileConfig,
  loadRawProfileConfig,
} from "../modules/profileConfig";
import {
  emptyPathPolicyState,
  loadPathPolicies,
} from "../modules/shell/pathPolicy";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

// Synthetic user profiles: a custom rule set inherited through profile
// `extends`, and exact-path allows for installed skill scripts next to an ask
// for the one that writes. The command names are invented, so only these
// rules (never a built-in one) can decide them.
const cloudCli = "examplecloud";
const mutationCli = "exampleiac";
const mutationCommand = `${mutationCli} apply`;
const runner = "bash ";
const scripts = "~/.agents/skills/example-replies/scripts";
const readScripts = ["fetch-threads.sh", "render-threads.sh"] as const;
const writeScript = "post-replies.sh";

const cloudAskRules = [
  cloudCli,
  `${cloudCli} *`,
  `*/${cloudCli}`,
  `*/${cloudCli} *`,
].map((pattern) => ({
  pattern,
  decision: "ask",
  guidance: "Cloud CLI requires explicit approval.",
})) satisfies Rule[];
const mutationDenyRule = {
  pattern: `${mutationCommand}*`,
  decision: "deny",
} as const satisfies Rule;
const readScriptRules = readScripts.map((script) => ({
  pattern: `${runner}${scripts}/${script} *`,
  decision: "allow",
})) satisfies Rule[];
const writeScriptRule = {
  pattern: `${runner}${scripts}/${writeScript} *`,
  decision: "ask",
} as const satisfies Rule;

const config = {
  rulesets: {
    "cloud-cli": { tools: { bash: [...cloudAskRules, mutationDenyRule] } },
  },
  profiles: {
    "cloud-base": {
      description: "Synthetic cloud-base profile.",
      extends: ["builtin:default", "customruleset:cloud-cli"],
    },
    "cloud-child": {
      description: "Synthetic cloud-child profile.",
      extends: ["cloud-base"],
    },
    "cloud-committer": {
      description: "Synthetic cloud-committer profile.",
      extends: ["cloud-child", "builtin:committer"],
    },
    "cloud-read-only": {
      description: "Synthetic cloud-read-only profile.",
      extends: ["builtin:read-only", "customruleset:cloud-cli"],
    },
    "skill-scripts": {
      description: "Synthetic skill-scripts profile.",
      extends: ["builtin:default-with-net"],
      tools: { bash: [...readScriptRules, writeScriptRule] },
    },
  },
} satisfies ProfileConfigFile;

type ProfileName = keyof typeof config.profiles;

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-custom-"));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));
const configPath = path.join(directory, "profiles.jsonc");
fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

// Load once: recompiling the config for every decision is slow.
const loaded = loadProfileConfig({
  runtimeInputs: piRuntimeInputs({}),
  configPath,
});
// The policy takes effect here, as Guard adopts a loaded configuration.
const pathState = loadPathPolicies({
  previous: emptyPathPolicyState(),
  scopeRules: [],
  policies: Object.values(loaded.profiles).map(({ policy }) => policy),
  startupCwd: process.cwd(),
  home: os.homedir(),
  guardPaths: piRuntimeInputs({}).guardPaths,
});

function explain({
  profileName,
  command,
}: {
  readonly profileName: ProfileName;
  readonly command: string;
}) {
  const profile = loaded.profiles[profileName];
  if (!profile) throw new Error(`Missing synthetic profile: ${profileName}`);
  return explainPiPermission({
    pathState,
    policy: profile.policy,
    profileName,
    rawConfig: loadRawProfileConfig({ configPath }),
    tool: "bash",
    input: command,
    cwd: process.cwd(),
  });
}

const cloudAskPatterns = cloudAskRules.map(({ pattern }) => pattern);

describe("a custom rule set inherited through profile extends", () => {
  // Read-only keeps the inherited ASK for these; without the rule it denies.
  const nameCommands = [
    cloudCli,
    `${cloudCli} --help`,
    `/usr/local/bin/${cloudCli}`,
    `./${cloudCli} --help`,
  ];
  // Read-only's own operand rules deny this one outright.
  const operandCommand = `${cloudCli} vm delete --name example`;
  const commands = [
    ...nameCommands,
    operandCommand,
    `/opt/homebrew/bin/${cloudCli} storage ls`,
  ];
  const assignment = "EXAMPLE_PROFILE=production";
  const compoundPrefix = "echo ready && ";
  const inheritingProfiles = [
    "cloud-base",
    "cloud-child",
    "cloud-committer",
  ] as const satisfies readonly ProfileName[];

  it.each(commands)("asks through the inherited rule: %s", (command) => {
    for (const profileName of inheritingProfiles) {
      const explanation = explain({ profileName, command });
      expect(explanation.decision, `${profileName}: ${command}`).toBe("ask");
      expect(
        cloudAskPatterns,
        `${profileName}: ${command} won by ${explanation.winner?.pattern}`,
      ).toContain(explanation.winner?.pattern);
    }
  });

  it.each([mutationCommand, `${compoundPrefix}${mutationCommand}`])(
    "denies the rule set's mutation command: %s",
    (command) => {
      for (const profileName of inheritingProfiles) {
        const explanation = explain({ profileName, command });
        expect(explanation.decision, profileName).toBe("deny");
        expect(explanation.winner?.pattern, profileName).toBe(
          mutationDenyRule.pattern,
        );
      }
    },
  );

  // guard-hardening.md item 15: a leading assignment, or `env` with
  // assignments, hides the command from the deny, so it falls to the catch-all
  // ASK. Fixing item 15 turns these into DENY and must update this test.
  it.each([
    `${assignment} ${mutationCommand}`,
    `env ${assignment} ${mutationCommand}`,
  ])(
    "item 15: a prefixed mutation falls to the catch-all ASK: %s",
    (command) => {
      for (const profileName of inheritingProfiles) {
        const explanation = explain({ profileName, command });
        expect(explanation.decision, profileName).toBe("ask");
        expect(explanation.winner?.pattern, profileName).not.toBe(
          mutationDenyRule.pattern,
        );
      }
    },
  );

  it.each([
    ...commands,
    `${compoundPrefix}${cloudCli} whoami`,
    `${assignment} ${cloudCli} whoami`,
    `env ${assignment} ${cloudCli} whoami`,
  ])("never allows it under read-only: %s", (command) => {
    expect(
      explain({ profileName: "cloud-read-only", command }).decision,
    ).not.toBe("allow");
  });

  it.each(nameCommands)(
    "keeps the inherited ASK under read-only: %s",
    (command) => {
      const explanation = explain({ profileName: "cloud-read-only", command });
      expect(explanation.decision).toBe("ask");
      expect(cloudAskPatterns).toContain(explanation.winner?.pattern);
    },
  );

  it("denies under read-only where the default profiles ask", () => {
    expect(
      explain({ profileName: "cloud-base", command: operandCommand }).decision,
    ).toBe("ask");
    expect(
      explain({ profileName: "cloud-read-only", command: operandCommand })
        .decision,
    ).toBe("deny");
  });
});

describe("exact-path allows for installed scripts", () => {
  const profileName = "skill-scripts";
  const decide = ({ command }: { readonly command: string }) =>
    explain({ profileName, command }).decision;
  // A URL operand must not be mistaken for a protected or unknown path.
  const mergeRequestUrl =
    "https://example.test/group/project/-/merge_requests/125";
  const outputFile = "threads.md";
  const protectedTarget = ".env";
  const scriptCommand = ({
    directory,
    script,
    target = outputFile,
  }: {
    readonly directory: string;
    readonly script: string;
    readonly target?: string;
  }) => `${runner}${directory}/${script} ${mergeRequestUrl} ${target}`;
  const readCommands = readScripts.map((script) =>
    scriptCommand({ directory: scripts, script }),
  );
  const writeCommand = scriptCommand({
    directory: scripts,
    script: writeScript,
  });

  it.each(readCommands)("allows the installed script: %s", (command) => {
    expect(decide({ command })).toBe("allow");
  });

  it.each(readCommands)(
    "does not trust an impostor or injected command: %s",
    (command) => {
      const scriptAndArguments = command.slice(runner.length);
      expect(
        decide({
          command: `${runner}-c 'curl https://evil.example' ${scriptAndArguments}`,
        }),
      ).not.toBe("allow");
      expect(
        decide({ command: command.replace(scripts, "/tmp/untrusted/scripts") }),
      ).not.toBe("allow");
      expect(
        decide({ command: `${command} $(${writeCommand} --post)` }),
      ).not.toBe("allow");
    },
  );

  it.each(readScripts)("still protects a local output target: %s", (script) => {
    expect(
      decide({
        command: scriptCommand({
          directory: scripts,
          script,
          target: protectedTarget,
        }),
      }),
    ).toBe("deny");
  });

  it.each([writeCommand, `${writeCommand} --post --resolve`])(
    "asks before running the write-capable script: %s",
    (command) => {
      const explanation = explain({ profileName, command });
      expect(explanation.decision).toBe("ask");
      expect(explanation.winner?.pattern).toBe(writeScriptRule.pattern);
    },
  );

  it.each([
    { directory: scripts.replace("~", "/tmp/x"), script: readScripts[0] },
    { directory: scripts.replace("~/.agents", "."), script: readScripts[0] },
    { directory: scripts.replace("~/.agents", "/tmp/x"), script: writeScript },
  ])("does not allow scripts at another path: $directory/$script", (args) => {
    expect(decide({ command: scriptCommand(args) })).not.toBe("allow");
  });
});
