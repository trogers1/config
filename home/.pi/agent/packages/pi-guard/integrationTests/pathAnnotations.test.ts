import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { explainPiPermission } from "../modules/piToolOperations";
import { postureEnvironmentVariable } from "../modules/posture";
import {
  absentAnnotatedArgumentNotice,
  denialReasons,
  emptyPathPolicyState,
  explainPermission,
  loadPathPolicies,
  noPathProtectionNotice,
  noPathProtectionPrefix,
} from "../modules/core.lib";
import {
  loadProfileConfig,
  loadRawProfileConfig,
} from "../modules/profileConfig";
import { askPermissionChoices } from "../modules/profileUpdate";
import type { ProfileConfigFile } from "../modules/policyHelpers";
import {
  createExtensionHarness,
  lastCallArgument,
} from "./support/extensionHarness";
import { curlyName, straightName } from "./support/lookalikeNames";
import { otherExtensionTools } from "./support/otherExtensionTools";
import {
  allowOnceChoice,
  denyChoice,
  installProfileUpdateFixture,
  writeConfig,
} from "./support/profileUpdateTestSupport";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

installProfileUpdateFixture({});

// Phase 3 step 4, D15 (new behavior): policy can annotate a tool's
// arguments as read or write paths, and path and protected-path rules then
// apply to them exactly as to Pi's path tools. A tool with no annotation
// gets no path protection, and its ASK says so.
const workspace = process.cwd();
const [, , saveChoice] = askPermissionChoices;

/** A policy's path state, loaded as Guard loads it when the policy takes effect. */
function pathStateFor({
  policy,
}: {
  readonly policy: Parameters<typeof explainPermission>[0]["policy"];
}) {
  const runtime = piRuntimeInputs({});
  return loadPathPolicies({
    previous: emptyPathPolicyState(),
    policies: [policy],
    scopeRules: [],
    startupCwd: workspace,
    home: runtime.home,
    guardPaths: runtime.guardPaths,
  });
}

function useProfile({
  profile,
}: {
  readonly profile: ProfileConfigFile["profiles"][string];
}): string {
  const configPath = writeConfig({
    config: { defaultProfile: "current", profiles: { current: profile } },
  });
  process.env.PI_GUARD_PROFILE_CONFIG = configPath;
  return configPath;
}

const annotatedDeployer = {
  description: "Deploys from a manifest it reads and a log it writes",
  extends: ["builtin:default"],
  tools: { deploy: [{ decision: "allow" }] },
  toolPathArguments: { deploy: { manifest: "readPath", log: "writePath" } },
} satisfies ProfileConfigFile["profiles"][string];

async function startHarness({
  interactive,
}: {
  readonly interactive: boolean;
}) {
  const harness = createExtensionHarness({
    contextCwd: workspace,
    extensionTools: otherExtensionTools,
    ...(interactive ? { interactiveUi: true } : { hasUI: false }),
  });
  await harness.start();
  return harness;
}

describe("annotated custom-tool arguments get path rules (D15)", () => {
  it("allows annotated paths the profile allows", async () => {
    useProfile({ profile: annotatedDeployer });
    const harness = await startHarness({ interactive: false });
    expect(
      await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input: { manifest: "package.json", log: "deploy.log" },
      }),
    ).toBeUndefined();
  });

  it.each([
    { argument: "manifest", value: ".env" },
    { argument: "log", value: ".git/config" },
    { argument: "manifest", value: ["package.json", ".env.local"] },
  ])(
    "denies a protected $argument path, as the read and write tools do",
    async ({ argument, value }) => {
      useProfile({ profile: annotatedDeployer });
      const harness = await startHarness({ interactive: false });
      const result = await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input: { [argument]: value },
      });
      expect(result?.block).toBe(true);
      const denied = Array.isArray(value) ? value[1] : value;
      expect(result?.reason).toContain(
        denialReasons.annotatedPathPolicy({
          toolName: "deploy",
          argument,
          displayedPath: denied,
        }),
      );
    },
  );

  it("follows a link to a protected path, as the path tools do", async () => {
    const directory = fs.mkdtempSync(path.join(workspace, ".tmp-d15-"));
    try {
      const link = path.join(directory, "notes.txt");
      fs.symlinkSync(path.join(workspace, ".env"), link);
      useProfile({ profile: annotatedDeployer });
      const harness = await startHarness({ interactive: false });
      const result = await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input: { manifest: link },
      });
      expect(result?.block).toBe(true);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  // Pi told custom tools to drop a leading @ before 1.11, so one still may.
  it.each(["manifest", "log"])(
    "denies @ before a protected %s path, which the tool may drop",
    async (argument) => {
      useProfile({ profile: annotatedDeployer });
      const harness = await startHarness({ interactive: false });
      const result = await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input: { [argument]: "@.git/config" },
      });
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain(
        denialReasons.annotatedPathPolicy({
          toolName: "deploy",
          argument,
          displayedPath: ".git/config",
        }),
      );
    },
  );

  // A tool may open its argument through Pi's own read or edit tool.
  it.each(["manifest", "log"])(
    "denies a protected file another spelling of %s finds",
    async (argument) => {
      const directory = fs.mkdtempSync(path.join(workspace, ".tmp-d15-"));
      onTestFinished(() => fs.rmSync(directory, { recursive: true }));
      fs.symlinkSync(
        path.join(workspace, ".env"),
        path.join(directory, curlyName),
      );
      useProfile({ profile: annotatedDeployer });
      const harness = await startHarness({ interactive: false });
      const result = await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input: { [argument]: path.join(directory, straightName) },
      });
      expect(result?.block).toBe(true);
    },
  );

  it("denies an annotated argument that is not a path", async () => {
    useProfile({ profile: annotatedDeployer });
    const harness = await startHarness({ interactive: false });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "deploy",
      input: { manifest: { path: "package.json" } },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(
      denialReasons.annotatedArgumentNotPath({
        toolName: "deploy",
        argument: "manifest",
        role: "readPath",
      }),
    );
  });

  it("asks for an annotated path its rules ask about, without offering Save", async () => {
    useProfile({ profile: annotatedDeployer });
    const harness = await startHarness({ interactive: true });
    const outside = path.resolve(workspace, "..", "outside.yaml");
    const pending = harness.callTool({
      toolName: "deploy",
      input: { manifest: "../outside.yaml" },
    });
    const picker = await harness.ui.waitForPermissionChoice();
    const rendered = picker.render().join("\n");
    picker.choose(allowOnceChoice);
    expect(await pending).toBeUndefined();
    expect(rendered).toContain(
      `Path argument 'manifest' (readPath): ${outside}`,
    );
    expect(rendered).not.toContain("No path protection");
    // A saved custom-tool rule cannot satisfy a path rule's ASK.
    expect(rendered).not.toContain(saveChoice);
  });

  it("applies write rules to a writePath argument: harness config asks", async () => {
    useProfile({ profile: annotatedDeployer });
    const harness = await startHarness({ interactive: true });
    const pending = harness.callTool({
      toolName: "deploy",
      input: { log: ".mcp.json" },
    });
    const picker = await harness.ui.waitForPermissionChoice();
    const rendered = picker.render().join("\n");
    picker.choose(denyChoice);
    expect((await pending)?.block).toBe(true);
    expect(rendered).toContain("Path argument 'log' (writePath)");
  });

  it("composes annotations through extends, a child changing a role", () => {
    const configPath = writeConfig({
      config: {
        defaultProfile: "current",
        profiles: {
          parent: annotatedDeployer,
          current: {
            description: "Writes the manifest",
            extends: ["parent"],
            toolPathArguments: { deploy: { manifest: "writePath" } },
          },
        },
      },
    });
    const loaded = loadProfileConfig({
      configPath,
      runtimeInputs: piRuntimeInputs({}),
    });
    expect(loaded.profiles.current?.policy.toolPathArguments).toEqual({
      deploy: { manifest: "writePath", log: "writePath" },
    });
  });

  it("reports the same decision through /permissions explain", () => {
    const configPath = useProfile({ profile: annotatedDeployer });
    const loaded = loadProfileConfig({
      configPath,
      runtimeInputs: piRuntimeInputs({}),
    });
    const resolved = loaded.profiles.current;
    if (resolved === undefined) throw new Error("profile did not load");
    const explained = explainPiPermission({
      pathState: pathStateFor({ policy: resolved.policy }),
      policy: resolved.policy,
      profileName: "current",
      rawConfig: loadRawProfileConfig({ configPath }),
      tool: "deploy",
      input: JSON.stringify({ manifest: ".env" }),
      cwd: workspace,
      startupCwd: workspace,
      implicitAskDecision: resolved.runtime.implicitAskDecision,
    });
    expect(explained.decision).toBe("deny");
    expect(explained.notes.join("\n")).toContain("path argument 'manifest'");
  });
});

describe("tools without path annotations", () => {
  it.each(["webfetch", "powershell"])(
    "%s's ASK states that it has no path protection",
    async (toolName) => {
      useProfile({ profile: annotatedDeployer });
      const harness = createExtensionHarness({
        contextCwd: workspace,
        extensionTools: [...otherExtensionTools, { name: "powershell" }],
        interactiveUi: true,
      });
      await harness.start();
      const pending = harness.callTool({
        toolName,
        input: { path: ".env" },
      });
      const picker = await harness.ui.waitForPermissionChoice();
      const rendered = picker.render().join("\n");
      picker.choose(denyChoice);
      await pending;
      // Unannotated, a path-like argument is only data: no path rule ran.
      expect(rendered.replace(/\s+/g, " ")).toContain(
        noPathProtectionNotice({ toolName }),
      );
    },
  );

  it("leaves Pi's native path tools protected and without the notice", async () => {
    useProfile({ profile: annotatedDeployer });
    const harness = await startHarness({ interactive: true });
    const pending = harness.callTool({
      toolName: "read",
      input: { path: "../outside.yaml" },
    });
    const picker = await harness.ui.waitForPermissionChoice();
    const rendered = picker.render().join("\n");
    picker.choose(denyChoice);
    await pending;
    expect(rendered).not.toContain("No path protection");
  });
});

describe("annotation schema", () => {
  it.each([
    { toolPathArguments: { read: { path: "readPath" } } },
    { toolPathArguments: { deploy: { manifest: "execPath" } } },
    { toolPathArguments: { deploy: {} } },
    {
      toolPathArguments: Object.fromEntries([
        ["deploy", JSON.parse('{"__proto__": "readPath"}')],
      ]),
    },
  ])("refuses an invalid annotation: %j", (annotation) => {
    const configPath = writeConfig({
      config: {
        defaultProfile: "current",
        profiles: {
          current: {
            description: "Invalid annotation",
            extends: ["builtin:default"],
            ...annotation,
          },
        },
      },
    });
    expect(() =>
      loadProfileConfig({ configPath, runtimeInputs: piRuntimeInputs({}) }),
    ).toThrow();
  });
});

// A subagent's write scope bounds annotated write paths exactly as it bounds
// Pi's write tools; reads stay unscoped, as for Pi's read tools.
describe("the subagent write scope covers annotated write paths (D15)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function scopedHarness() {
    useProfile({ profile: annotatedDeployer });
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "src/**");
    return await startHarness({ interactive: false });
  }

  it.each([
    { toolName: "deploy", input: { log: "../elsewhere/deploy.log" } },
    {
      toolName: "write",
      input: { path: "../elsewhere/deploy.log", content: "" },
    },
  ])(
    "denies a $toolName write outside the scope",
    async ({ toolName, input }) => {
      const harness = await scopedHarness();
      const result = await harness.callToolDecisivelyWithoutPrompt({
        toolName,
        input,
      });
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain(
        denialReasons.outsideSubagentScope({
          toolName,
          displayedPath: path.resolve(workspace, "../elsewhere/deploy.log"),
        }),
      );
    },
  );

  it("denies an annotated write another spelling takes out of the scope", async () => {
    const directory = fs.mkdtempSync(path.join(workspace, ".tmp-d15-"));
    onTestFinished(() => fs.rmSync(directory, { recursive: true }));
    const scope = path.join(directory, "scope");
    fs.mkdirSync(scope);
    fs.writeFileSync(path.join(directory, "outside.txt"), "");
    fs.symlinkSync("../outside.txt", path.join(scope, curlyName));
    useProfile({ profile: annotatedDeployer });
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", `${scope}/**`);
    const harness = await startHarness({ interactive: false });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "deploy",
      input: { log: path.join(scope, straightName) },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
  });

  it("reports the scope deny through /permissions explain", async () => {
    const harness = await scopedHarness();
    await harness.runCommand({
      name: "permissions",
      args: `explain deploy ${JSON.stringify({ log: "../elsewhere/deploy.log" })}`,
    });
    const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(report).toContain("Decision: deny");
    expect(report).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
    expect(report).toContain(
      absentAnnotatedArgumentNotice({ argument: "manifest", role: "readPath" }),
    );
  });

  it("allows a null annotated write as omitted under the scope", async () => {
    const harness = await scopedHarness();
    expect(
      await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input: { log: null, manifest: "package.json" },
      }),
    ).toBeUndefined();
  });

  it("allows an annotated write inside the scope and an unscoped read", async () => {
    const harness = await scopedHarness();
    expect(
      await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input: { log: "src/deploy.log", manifest: "package.json" },
      }),
    ).toBeUndefined();
  });
});

describe("annotation keys, absent arguments and ASK transforms (D15)", () => {
  it("resolves a dotted key as a property path, as custom-tool match does", async () => {
    useProfile({
      profile: {
        ...annotatedDeployer,
        toolPathArguments: { deploy: { "options.manifest": "readPath" } },
      },
    });
    const harness = await startHarness({ interactive: false });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "deploy",
      input: { options: { manifest: ".env" } },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(
      denialReasons.annotatedPathPolicy({
        toolName: "deploy",
        argument: "options.manifest",
        displayedPath: ".env",
      }),
    );
  });

  // A dotted key names a nested argument. A value the call passes where an
  // object must be cannot hold it, so it is not a path; a missing or null
  // step means the tool's own default.
  it.each([
    { form: "a string", options: "package.json" },
    { form: "an array", options: ["package.json"] },
  ])("denies $form where a dotted key needs an object", async ({ options }) => {
    useProfile({
      profile: {
        ...annotatedDeployer,
        toolPathArguments: { deploy: { "options.manifest": "readPath" } },
      },
    });
    const harness = await startHarness({ interactive: false });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "deploy",
      input: { options },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(
      denialReasons.annotatedArgumentNotPath({
        toolName: "deploy",
        argument: "options.manifest",
        role: "readPath",
      }),
    );
  });

  // A numeric segment indexes an array, as the rule editor writes array
  // clauses, in rule matching and in annotations alike.
  it("matches a rule key through an array index", async () => {
    useProfile({
      profile: {
        ...annotatedDeployer,
        tools: {
          deploy: [
            { decision: "allow" },
            { decision: "deny", match: { "targets.0": ".env*" } },
          ],
        },
      },
    });
    const harness = await startHarness({ interactive: false });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "deploy",
      input: { targets: [".env"] },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(
      denialReasons.customToolPolicy({ toolName: "deploy" }),
    );
  });

  it("path-checks an annotation key through an array index", async () => {
    useProfile({
      profile: {
        ...annotatedDeployer,
        toolPathArguments: { deploy: { "files.0": "readPath" } },
      },
    });
    const harness = await startHarness({ interactive: false });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "deploy",
      input: { files: [".env"] },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(
      denialReasons.annotatedPathPolicy({
        toolName: "deploy",
        argument: "files.0",
        displayedPath: ".env",
      }),
    );
  });

  it.each([
    { form: "a null parent", input: { options: null } },
    { form: "a null value", input: { options: { manifest: null } } },
  ])("treats a dotted key with $form as omitted", async ({ input }) => {
    useProfile({
      profile: {
        ...annotatedDeployer,
        toolPathArguments: { deploy: { "options.manifest": "readPath" } },
      },
    });
    const harness = await startHarness({ interactive: false });
    expect(
      await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input,
      }),
    ).toBeUndefined();
    await harness.runCommand({
      name: "permissions",
      args: `explain deploy ${JSON.stringify(input)}`,
    });
    const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(report).toContain(
      absentAnnotatedArgumentNotice({
        argument: "options.manifest",
        role: "readPath",
      }),
    );
  });

  // Best-effort: an omitted or null argument means the tool's own default,
  // which the agent cannot choose, so no path rule runs and Guard says so.
  it.each([
    { form: "omitted", input: { manifest: "../outside.yaml" } },
    { form: "null", input: { manifest: "../outside.yaml", log: null } },
  ])("names a $form annotated argument in the ASK", async ({ input }) => {
    useProfile({ profile: annotatedDeployer });
    const harness = await startHarness({ interactive: true });
    const pending = harness.callTool({ toolName: "deploy", input });
    const picker = await harness.ui.waitForPermissionChoice();
    const rendered = picker.render().join("\n");
    picker.choose(denyChoice);
    await pending;
    expect(rendered.replace(/\s+/g, " ")).toContain(
      absentAnnotatedArgumentNotice({ argument: "log", role: "writePath" }),
    );
  });

  it("allows a null annotated argument as omitted", async () => {
    useProfile({ profile: annotatedDeployer });
    const harness = await startHarness({ interactive: false });
    expect(
      await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input: { manifest: "package.json", log: null },
      }),
    ).toBeUndefined();
  });

  it("denies null inside an annotated array", async () => {
    useProfile({ profile: annotatedDeployer });
    const harness = await startHarness({ interactive: false });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "deploy",
      input: { manifest: ["package.json", null] },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(
      denialReasons.annotatedArgumentNotPath({
        toolName: "deploy",
        argument: "manifest",
        role: "readPath",
      }),
    );
  });

  // Explain names an absent argument whatever the decision.
  it.each([
    { decision: "allow", input: { manifest: "package.json" } },
    { decision: "allow", input: { manifest: "package.json", log: null } },
    { decision: "ask", input: { manifest: "../outside.yaml" } },
    { decision: "deny", input: { manifest: ".env" } },
    { decision: "deny", input: { manifest: { path: "package.json" } } },
  ])(
    "names an omitted annotated argument when explain decides $decision",
    async ({ decision, input }) => {
      useProfile({ profile: annotatedDeployer });
      const harness = await startHarness({ interactive: false });
      await harness.runCommand({
        name: "permissions",
        args: `explain deploy ${JSON.stringify(input)}`,
      });
      const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
      expect(report).toContain(`Decision: ${decision}`);
      expect(report).toContain(
        absentAnnotatedArgumentNotice({ argument: "log", role: "writePath" }),
      );
    },
  );

  it.each([
    { transform: "transform:allow-asks", blocked: false },
    { transform: "transform:deny-asks", blocked: true },
  ] as const)(
    "resolves an annotated path ASK under $transform like any ASK",
    async ({ transform, blocked }) => {
      useProfile({
        profile: { ...annotatedDeployer, transforms: [transform] },
      });
      const harness = await startHarness({ interactive: false });
      const result = await harness.callToolDecisivelyWithoutPrompt({
        toolName: "deploy",
        input: { manifest: "../outside.yaml" },
      });
      expect(result?.block === true).toBe(blocked);
    },
  );

  it("protects Pi's unmapped native powershell once annotated", async () => {
    useProfile({
      profile: {
        ...annotatedDeployer,
        tools: {
          ...annotatedDeployer.tools,
          powershell: [{ decision: "allow" }],
        },
        toolPathArguments: { powershell: { path: "readPath" } },
      },
    });
    const harness = createExtensionHarness({
      contextCwd: workspace,
      extensionTools: [...otherExtensionTools, { name: "powershell" }],
      hasUI: false,
    });
    await harness.start();
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "powershell",
      input: { command: "Get-Content", path: ".env" },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(
      denialReasons.annotatedPathPolicy({
        toolName: "powershell",
        argument: "path",
        displayedPath: ".env",
      }),
    );
  });
});

describe("what blocks saving a custom-tool rule (D15)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gives the asking path rule's guidance when a deny posture refuses the call", async () => {
    const guidance = "Keep deploy manifests inside the workspace.";
    useProfile({
      profile: {
        ...annotatedDeployer,
        readPaths: [{ pattern: "../outside.yaml", decision: "ask", guidance }],
      },
    });
    vi.stubEnv(postureEnvironmentVariable, "deny");
    const harness = await startHarness({ interactive: true });
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "deploy",
      input: { manifest: "../outside.yaml" },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(guidance);
  });

  function explainUnderLabel({
    toolName,
    input,
  }: {
    readonly toolName: string;
    readonly input: Readonly<Record<string, string>>;
  }) {
    const configPath = useProfile({ profile: annotatedDeployer });
    const resolved = loadProfileConfig({
      configPath,
      runtimeInputs: piRuntimeInputs({}),
    }).profiles.current;
    if (resolved === undefined) throw new Error("profile did not load");
    return explainPermission({
      pathState: pathStateFor({ policy: resolved.policy }),
      policy: resolved.policy,
      profileName: "current",
      rawConfig: loadRawProfileConfig({ configPath }),
      operation: { kind: "customTool", toolName, input },
      tool: `${toolName} (another harness's label)`,
      input: JSON.stringify(input),
      cwd: workspace,
      startupCwd: workspace,
      implicitAskDecision: resolved.runtime.implicitAskDecision,
    });
  }

  it("keys explain's path protection on the operation's tool, not the name shown", () => {
    const explained = explainUnderLabel({
      toolName: "deploy",
      input: { manifest: "package.json" },
    });
    expect(explained.decision).toBe("allow");
    expect(
      explained.notes.filter((note) => note.startsWith(noPathProtectionPrefix)),
    ).toEqual([]);
  });

  it("names the operation's tool, not the name shown, when it has no path protection", () => {
    const toolName = "inspect";
    const explained = explainUnderLabel({
      toolName,
      input: { target: "package.json" },
    });
    expect(
      explained.notes.filter((note) => note.startsWith(noPathProtectionPrefix)),
    ).toEqual([noPathProtectionNotice({ toolName })]);
  });
});
