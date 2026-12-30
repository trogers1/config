import fs from "node:fs";
import { homedir } from "node:os";
import os from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, it } from "vitest";
import {
  decidePath,
  emptyPathPolicyState,
  loadPathPolicies,
  parseRuntimeInputs,
} from "../modules/core.lib";
import { defaultStateRoot, guardProtectedPaths } from "../modules/guardLayout";
import { policyConfig } from "../modules/policy";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { loadProfileConfig } from "../modules/profileConfig";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import type { PathContext, ProfilePolicy } from "../modules/policyHelpers";
import {
  invalidRuntimeInputsMessage,
  type RuntimeInputs,
} from "../modules/runtimeInputs";

// Phase 3 step 3 and Phase 4 step 12: the core is built from validated
// runtime inputs (home, agent directory, session root) that the adapter
// supplies, never from discovery.
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * A synthetic user: a home with installed skills, its own agent dir, and a
 * session started in its own workspace.
 */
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
  const sessionRoot = path.join(root, "workspace");
  fs.mkdirSync(sessionRoot);
  return parseRuntimeInputs({
    unverifiedInputs: {
      home,
      agentDir,
      sessionRoot,
      guardPaths: guardProtectedPaths({
        stateRoot: defaultStateRoot({ home }),
      }),
    },
  });
}

/** Valid Guard paths, so a case below is invalid only for its own field. */
const guardPaths = ["/guard"];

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
  const pathState = loadPathPolicies({
    previous: emptyPathPolicyState(),
    policies: [policy],
    scopeRules: [],
    startupCwd,
    home: homedir(),
    guardPaths,
  });
  return decidePath({ pathState, policy, context, path: target, startupCwd })
    .decision;
}

describe("runtime inputs", () => {
  it.each([
    {
      home: "relative/home",
      agentDir: "/agent",
      sessionRoot: "/work",
      guardPaths,
    },
    { home: "", agentDir: "/agent", sessionRoot: "/work", guardPaths },
    { home: "/home", agentDir: "/agent", sessionRoot: "work", guardPaths },
    { home: "/home", sessionRoot: "/work", guardPaths },
    { home: "/home", agentDir: "/agent", guardPaths },
    {
      home: "/home",
      agentDir: "/agent",
      sessionRoot: "/work",
      guardPaths,
      extra: "/x",
    },
  ])("rejects invalid inputs: %j", (unverifiedInputs) => {
    expect(() => parseRuntimeInputs({ unverifiedInputs })).toThrow(
      invalidRuntimeInputsMessage,
    );
  });

  it.each([
    { label: "absent", value: { guardPaths: undefined } },
    { label: "empty", value: { guardPaths: [] } },
    { label: "relative", value: { guardPaths: ["guard"] } },
    { label: "not a list", value: { guardPaths: "/guard" } },
  ])("rejects Guard paths that are $label", ({ value }) => {
    expect(() =>
      parseRuntimeInputs({
        unverifiedInputs: {
          home: "/home",
          agentDir: "/agent",
          sessionRoot: "/work",
          ...value,
        },
      }),
    ).toThrow(`${invalidRuntimeInputsMessage} at /guardPaths`);
  });

  it("normalizes absolute inputs", () => {
    expect(
      parseRuntimeInputs({
        unverifiedInputs: {
          home: "/Users/x/",
          agentDir: "/Users/x/.pi/../a",
          sessionRoot: "/Users/x/work/",
          guardPaths: ["/Users/x/Guard/", "/Users/x/./Other"],
        },
      }),
    ).toEqual({
      home: "/Users/x",
      agentDir: "/Users/x/a",
      sessionRoot: "/Users/x/work",
      guardPaths: ["/Users/x/Guard", "/Users/x/Other"],
      reportedAgentDirs: [],
    });
  });

  it("keeps only reported agent directories the catalog does not already cover", () => {
    expect(
      parseRuntimeInputs({
        unverifiedInputs: {
          home: "/Users/x",
          agentDir: "/Users/x/a",
          sessionRoot: "/Users/x/work",
          guardPaths,
          reportedAgentDirs: [
            "/Users/x/b/",
            "/Users/x/./b",
            "/Users/x/a/",
            "/Users/x/.pi/agent",
          ],
        },
      }).reportedAgentDirs,
    ).toEqual(["/Users/x/b"]);
  });

  it("rejects a relative reported agent directory", () => {
    expect(() =>
      parseRuntimeInputs({
        unverifiedInputs: {
          home: "/home",
          agentDir: "/agent",
          sessionRoot: "/work",
          guardPaths,
          reportedAgentDirs: ["agent"],
        },
      }),
    ).toThrow(`${invalidRuntimeInputsMessage} at /reportedAgentDirs/0`);
  });

  it("Pi supplies its own home, agent directory and startup directory", () => {
    expect(piRuntimeInputs({})).toEqual({
      home: path.resolve(homedir()),
      agentDir: path.resolve(getAgentDir()),
      sessionRoot: path.resolve(process.cwd()),
      guardPaths: guardProtectedPaths({
        stateRoot: defaultStateRoot({ home: homedir() }),
      }),
      reportedAgentDirs: [],
    });
    expect(policyConfig).toBe(
      builtinPolicyConfig({ runtime: piRuntimeInputs({}) }),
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

  it("protects another agent dir's credentials when built for it", () => {
    const otherAgentDir = syntheticRuntime().agentDir;
    const other = builtinPolicyConfig({
      runtime: { ...runtime, agentDir: otherAgentDir },
    });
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

  // APFS folds case fully, so each of these spellings opens the same file.
  it.skipIf(process.platform !== "darwin")(
    "protects credentials spelled with characters APFS folds to ASCII",
    () => {
      const foldings = [
        ["ſ", "s"],
        ["ß", "ss"],
        ["ẞ", "ss"],
        ["\u212A", "k"],
        ["ﬀ", "ff"],
        ["ﬁ", "fi"],
        ["ﬂ", "fl"],
        ["ﬃ", "ffi"],
        ["ﬄ", "ffl"],
        ["ﬅ", "st"],
        ["ﬆ", "st"],
      ] as const;
      const parent = syntheticRuntime().agentDir;
      const agentDir = path.join(
        parent,
        foldings.map(([, ascii]) => ascii).join("-"),
      );
      fs.mkdirSync(agentDir);
      fs.writeFileSync(path.join(agentDir, "auth.json"), "{}");
      const { policy: folded } = builtinPolicyConfig({
        runtime: { ...runtime, agentDir },
      }).profiles["builtin:default"];

      // Control: the denies below come from the file, not its directory.
      expect(
        decide({
          policy: folded,
          context: "read",
          target: path.join(agentDir, "notes.json"),
        }),
      ).not.toBe("deny");
      for (const target of [
        path.join(agentDir, "auth.jſon"),
        path.join(
          parent,
          foldings.map(([variant]) => variant).join("-"),
          "auth.json",
        ),
      ]) {
        expect(fs.readFileSync(target, "utf8")).toBe("{}");
        expect(decide({ policy: folded, context: "read", target })).toBe(
          "deny",
        );
      }
    },
  );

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

  it("composes shipped profiles and rule sets for the loader's runtime in profile files", () => {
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
    const loaded = loadProfileConfig({ configPath, runtimeInputs: runtime });
    // The shipped profiles beside the file's are that runtime's catalog.
    expect(loaded.profiles["builtin:default"]).toBe(
      catalog.profiles["builtin:default"],
    );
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
});
