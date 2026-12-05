import fs from "node:fs";
import { homedir } from "node:os";
import os from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, it } from "vitest";
import {
  decidePath,
  loadPathPolicies,
  parseRuntimeInputs,
} from "../modules/core.lib";
import { policyConfig } from "../modules/policy";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { loadProfileConfig } from "../modules/profileConfig";
import {
  builtinPolicyConfig,
  shippedRuleSetDefinition,
} from "../modules/profiles.lib";
import type { PathContext, ProfilePolicy } from "../modules/policyHelpers";
import type { RuntimeInputs } from "../modules/runtimeInputs";

// Phase 3 step 3: the core is built from validated runtime inputs (home,
// agent directory) that the adapter supplies, never from discovery.
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/** A synthetic user: a home with installed skills and its own agent dir. */
function syntheticRuntime(): RuntimeInputs {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-runtime-")),
  );
  roots.push(root);
  const home = path.join(root, "home");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(home, ".agents", "skills", "demo"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(home, ".agents", "skills", "demo", "SKILL.md"),
    "",
  );
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "auth.json"), "{}");
  return parseRuntimeInputs({ unverifiedInputs: { home, agentDir } });
}

function decide({
  policy,
  context,
  target,
}: {
  readonly policy: ProfilePolicy;
  readonly context: PathContext;
  readonly target: string;
}) {
  const startupCwd = process.cwd();
  loadPathPolicies({ policies: [policy], scopeRules: [], startupCwd });
  return decidePath({ policy, context, path: target, startupCwd }).decision;
}

describe("runtime inputs", () => {
  it.each([
    { home: "relative/home", agentDir: "/agent" },
    { home: "", agentDir: "/agent" },
    { home: "/home" },
    { home: "/home", agentDir: "/agent", extra: "/x" },
  ])("rejects invalid inputs: %j", (unverifiedInputs) => {
    expect(() => parseRuntimeInputs({ unverifiedInputs })).toThrow(
      /Invalid Guard runtime inputs/,
    );
  });

  it("normalizes absolute inputs", () => {
    expect(
      parseRuntimeInputs({
        unverifiedInputs: { home: "/Users/x/", agentDir: "/Users/x/.pi/../a" },
      }),
    ).toEqual({ home: "/Users/x", agentDir: "/Users/x/a" });
  });

  it("Pi supplies its own home and agent directory", () => {
    expect(piRuntimeInputs).toEqual({
      home: path.resolve(homedir()),
      agentDir: path.resolve(getAgentDir()),
    });
    expect(policyConfig).toBe(
      builtinPolicyConfig({ runtime: piRuntimeInputs }),
    );
  });
});

describe("a catalog built for other runtime inputs", () => {
  const runtime = syntheticRuntime();
  const catalog = builtinPolicyConfig({ runtime });
  const policy = catalog.profiles["builtin:default"].policy;

  it("is built once per runtime and differs from Pi's", () => {
    expect(builtinPolicyConfig({ runtime: { ...runtime } })).toBe(catalog);
    expect(catalog).not.toBe(policyConfig);
  });

  it("is keyed by every input: another agent dir is another catalog", () => {
    const otherAgentDir = syntheticRuntime().agentDir;
    const other = builtinPolicyConfig({
      runtime: { home: runtime.home, agentDir: otherAgentDir },
    });
    expect(other).not.toBe(catalog);
    expect(
      decide({
        policy: other.profiles["builtin:default"].policy,
        context: "read",
        target: path.join(otherAgentDir, "auth.json"),
      }),
    ).toBe("deny");
  });

  it("protects that runtime's credentials, not the process's", () => {
    const credentials = path.join(runtime.agentDir, "auth.json");
    expect(decide({ policy, context: "read", target: credentials })).toBe(
      "deny",
    );
    const processCredentials = path.resolve(getAgentDir(), "auth.json");
    expect(
      policy.protectedPathRules?.some(
        (rule) => rule.pattern === processCredentials,
      ),
    ).toBe(false);
  });

  it("trusts that runtime's installed resources for reads", () => {
    const skill = path.join(
      runtime.home,
      ".agents",
      "skills",
      "demo",
      "SKILL.md",
    );
    expect(decide({ policy, context: "read", target: skill })).toBe("allow");
    // The same file under Pi's home is outside the workspace, so it asks.
    expect(
      decide({
        policy: policyConfig.profiles["builtin:default"].policy,
        context: "read",
        target: skill,
      }),
    ).toBe("ask");
  });

  it("composes shipped rule sets for the catalog's runtime in profile files", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-rt-"));
    roots.push(directory);
    const configPath = path.join(directory, "profiles.jsonc");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        profiles: {
          paths: {
            description: "Path guards only",
            extends: ["ruleset:path-guards"],
          },
        },
      }),
    );
    const loaded = loadProfileConfig({ configPath, fallback: catalog });
    const paths = loaded.profiles.paths?.policy;
    if (paths === undefined) throw new Error("profile did not load");
    expect(
      decide({
        policy: paths,
        context: "read",
        target: path.join(runtime.agentDir, "auth.json"),
      }),
    ).toBe("deny");
  });

  it("refuses to compose a shipped rule set without a built catalog", () => {
    expect(() =>
      shippedRuleSetDefinition({
        catalog: { ...catalog },
        name: "ruleset:path-guards",
      }),
    ).toThrow(/needs a built-in catalog/);
  });
});
