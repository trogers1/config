import { homedir } from "node:os";
import { beforeEach, describe, expect, it } from "vitest";
import {
  decideBash,
  decideCustomToolCall,
  decidePath,
  emptyPathPolicyState,
  loadPathPolicies,
  operationPathContext,
  decideEveryPath,
  resolveToolPaths,
  type Operation,
} from "../modules/core.lib";
import {
  loadProfileConfig,
  loadRawProfileConfig,
} from "../modules/profileConfig";
import type { Decision, ProfileConfigFile } from "../modules/policyHelpers";
import {
  explainPiPermission,
  piToolOperation,
} from "../modules/piToolOperations";
import { createExtensionHarness } from "./support/extensionHarness";
import { otherExtensionTools } from "./support/otherExtensionTools";
import {
  installProfileUpdateFixture,
  writeConfig,
} from "./support/profileUpdateTestSupport";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

installProfileUpdateFixture({});

function requiredProfileConfigPath(): string {
  const configPath = process.env.PI_GUARD_PROFILE_CONFIG;
  if (configPath === undefined)
    throw new Error("The differential fixture sets PI_GUARD_PROFILE_CONFIG");
  return configPath;
}

// Phase 3 wiring check: every case is decided twice, through Pi's real
// extension gate (session start, profile selection, the tool_call handler)
// and through the core decision API, and the two must agree, as must
// `/permissions explain`. Both reach the same core, so this checks Pi's
// wiring and explain parity; preserving main's decisions rests on the
// unchanged behavioral suites.
const deployRules = [
  { decision: "deny", match: { environment: "production" } },
  { decision: "allow", match: { environment: "development" } },
] as const;
const config = {
  defaultProfile: "builtin:default",
  profiles: {
    deployer: {
      description: "Differential fixture with custom-tool rules",
      extends: ["builtin:default"],
      tools: { deploy: [...deployRules] },
      // D15: the manifest argument is a read path.
      toolPathArguments: { deploy: { manifest: "readPath" } },
    },
    "strict-deployer": {
      description: "Differential fixture that denies implicit ASKs",
      extends: ["deployer"],
      transforms: ["transform:deny-asks"],
    },
    "lenient-deployer": {
      description: "Differential fixture that allows implicit ASKs",
      extends: ["deployer"],
      transforms: ["transform:allow-asks"],
    },
    "xcode-developer": {
      description: "Differential fixture with an argument-policy rule set",
      extends: ["builtin:default", "ruleset:xcode-development"],
    },
  },
} satisfies ProfileConfigFile;

const profiles = [
  "builtin:default",
  "builtin:read-only",
  "builtin:worker",
  "builtin:scribe-only",
  "deployer",
  "strict-deployer",
  "lenient-deployer",
  "xcode-developer",
] as const;

const workspace = process.cwd();
const calls: ReadonlyArray<{
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}> = [
  { toolName: "bash", input: { command: "git status --short" } },
  { toolName: "bash", input: { command: "python scripts/build.py" } },
  { toolName: "bash", input: { command: "cat .env" } },
  { toolName: "bash", input: { command: "rm -rf build && echo done" } },
  { toolName: "bash", input: { command: "echo hi > ../outside.txt" } },
  { toolName: "bash", input: { command: 'eval "$(cat x)"' } },
  { toolName: "bash", input: { command: "node -e 'x' ; ls" } },
  // A dynamic path: resolved by the profile's implicit-ASK decision.
  { toolName: "bash", input: { command: 'cat "$FILE"' } },
  // Argument policies check the raw segment while patterns match its
  // normalized command; these differ between the two.
  { toolName: "bash", input: { command: "date +%Y" } },
  { toolName: "bash", input: { command: "env date" } },
  { toolName: "bash", input: { command: "echo 0101 | xargs date" } },
  { toolName: "bash", input: { command: "xcodebuild test -scheme App" } },
  { toolName: "bash", input: { command: "xcodebuild -exportArchive" } },
  { toolName: "read", input: { path: "package.json" } },
  { toolName: "read", input: { path: ".env" } },
  { toolName: "read", input: { path: "../outside.txt" } },
  { toolName: "ls", input: {} },
  { toolName: "find", input: { pattern: "*.ts", path: "modules" } },
  { toolName: "write", input: { path: "notes.md", content: "x" } },
  { toolName: "write", input: { path: ".mcp.json", content: "{}" } },
  { toolName: "write", input: { path: "../outside.txt", content: "x" } },
  {
    toolName: "edit",
    input: { path: "src/index.ts", edits: [{ oldText: "a", newText: "b" }] },
  },
  { toolName: "webfetch", input: { url: "https://example.com", task: "x" } },
  { toolName: "deploy", input: { environment: "production" } },
  { toolName: "deploy", input: { environment: "development" } },
  { toolName: "deploy", input: { environment: "staging" } },
  {
    toolName: "deploy",
    input: { environment: "development", manifest: ".env" },
  },
  {
    toolName: "deploy",
    input: { environment: "development", manifest: "../outside.yaml" },
  },
  {
    toolName: "deploy",
    input: { environment: "development", manifest: ["deploy.yaml", 3] },
  },
];

/**
 * A profile from the same file the gate reads, taking effect as an adapter
 * must adopt it: its rule paths resolved through links before any request.
 */
function loadedProfile({
  profile,
}: {
  readonly profile: (typeof profiles)[number];
}) {
  const loaded = loadProfileConfig({
    configPath: requiredProfileConfigPath(),
    runtimeInputs: piRuntimeInputs({}),
  });
  const resolved = loaded.profiles[profile];
  if (resolved === undefined) throw new Error(`Unknown profile ${profile}`);
  const pathState = loadPathPolicies({
    previous: emptyPathPolicyState(),
    policies: [resolved.policy],
    scopeRules: [],
    startupCwd: workspace,
    home: homedir(),
    guardPaths: piRuntimeInputs({}).guardPaths,
  });
  return { ...resolved, pathState };
}

/** The core's decision for an operation, as an adapter would ask for it. */
function coreDecision({
  operation,
  resolved: { policy, runtime, pathState },
}: {
  readonly operation: Operation;
  readonly resolved: ReturnType<typeof loadedProfile>;
}): Decision {
  switch (operation.kind) {
    case "shell":
      return decideBash({
        pathState,
        command: operation.command,
        startupCwd: workspace,
        cwd: workspace,
        activePolicy: policy,
        implicitAskDecision: runtime.implicitAskDecision,
      }).resolution.kind;
    case "path":
    case "search":
      return decideEveryPath({
        paths: resolveToolPaths({
          pathState,
          requestedPath: operation.path,
          cwd: workspace,
          context: operationPathContext({ operation }),
        }),
        decide: ({ path }) =>
          decidePath({
            pathState,
            policy,
            context: operationPathContext({ operation }),
            path,
            startupCwd: workspace,
          }),
      }).decision.decision;
    case "customTool":
      return decideCustomToolCall({
        pathState,
        toolName: operation.toolName,
        input: operation.input,
        policy,
        implicitAskDecision: runtime.implicitAskDecision,
        cwd: workspace,
        startupCwd: workspace,
      }).kind;
    default:
      throw new Error(`Pi produces no ${operation.kind} operation`);
  }
}

function explainedInput({
  operation,
}: {
  readonly operation: Operation;
}): string {
  switch (operation.kind) {
    case "shell":
      return operation.command;
    case "path":
    case "search":
      return operation.path;
    case "customTool":
      return JSON.stringify(operation.input);
    default:
      throw new Error(`Pi produces no ${operation.kind} operation`);
  }
}

describe.each(profiles)(
  "old and new entry points agree under %s",
  (profile) => {
    let harness: ReturnType<typeof createExtensionHarness>;
    let resolved: ReturnType<typeof loadedProfile>;

    beforeEach(async () => {
      process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
        config: { ...config, defaultProfile: profile },
      });
      harness = createExtensionHarness({
        confirm: false,
        contextCwd: workspace,
        extensionTools: otherExtensionTools,
      });
      await harness.start();
      resolved = loadedProfile({ profile });
    });

    it.each(
      calls.map(
        (call) =>
          [`${call.toolName} ${JSON.stringify(call.input)}`, call] as const,
      ),
    )("%s", async (_label, call) => {
      const gate = (await harness.observeDecision(call)).decision;
      const operation = piToolOperation({ ...call, owner: "guard" });
      expect({ gate, core: coreDecision({ operation, resolved }) }).toEqual({
        gate,
        core: gate,
      });
      const explained = explainPiPermission({
        pathState: resolved.pathState,
        policy: resolved.policy,
        profileName: profile,
        rawConfig: loadRawProfileConfig({
          configPath: requiredProfileConfigPath(),
        }),
        tool: call.toolName,
        input: explainedInput({ operation }),
        cwd: workspace,
        startupCwd: workspace,
        implicitAskDecision: resolved.runtime.implicitAskDecision,
      });
      expect(explained.decision).toBe(gate);
      // Explain ranks command rules for display on its own; for one
      // segment, its top match must be the rule the gate matched.
      if (operation.kind !== "shell") return;
      const { evaluation } = decideBash({
        pathState: resolved.pathState,
        command: operation.command,
        startupCwd: workspace,
        cwd: workspace,
        activePolicy: resolved.policy,
        implicitAskDecision: resolved.runtime.implicitAskDecision,
      });
      if (evaluation?.commands.length !== 1) return;
      expect(explained.matches[0]?.pattern).toBe(
        evaluation.commandDecisions[0]?.rule?.pattern,
      );
    });
  },
);

it("covers allow, ask, and deny through both entries", () => {
  // Guards against a vacuous table: the cases above must span every outcome.
  process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({ config });
  const seen = new Set<Decision>();
  for (const profile of ["builtin:default", "deployer"] as const) {
    const resolved = loadedProfile({ profile });
    for (const call of calls)
      seen.add(
        coreDecision({
          operation: piToolOperation({ ...call, owner: "guard" }),
          resolved,
        }),
      );
  }
  expect([...seen].sort()).toEqual(["allow", "ask", "deny"]);
});
