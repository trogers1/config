import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createExtensionHarness } from "./support/extensionHarness";
import {
  runtimeRequirementDefinition,
  xcodeCacheNamespace,
} from "../modules/runtimeRequirements";
import { expandHome } from "../modules/canonicalPath";
import {
  clearSandboxCaches,
  setSandboxBackendForTesting,
  type SandboxSpec,
} from "../modules/sandbox.lib";

const directories: string[] = [];
const workflow = "ruleset:xcode-development";
const networkModes: SandboxSpec["network"][] = ["deny", "allow"];
function setup({
  enabled = true,
  network = "deny",
}: { enabled?: boolean; network?: SandboxSpec["network"] } = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-xcode-")),
  );
  directories.push(root);
  const config = path.join(root, "profiles.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      defaultProfile: "xcode",
      profiles: {
        xcode: {
          description: "Xcode test",
          sandbox: { network },
          extends: ["builtin:default", ...(enabled ? [workflow] : [])],
          tools: {
            bash: [
              {
                pattern: "xcrun simctl list devices booted",
                decision: "allow",
              },
            ],
          },
        },
      },
    }),
  );
  process.env.PI_GUARD_PROFILE_CONFIG = config;
  const previous = process.cwd();
  try {
    process.chdir(root);
    return {
      root,
      harness: createExtensionHarness({ contextCwd: root, confirm: true }),
    };
  } finally {
    process.chdir(previous);
  }
}
afterEach(async () => {
  await clearSandboxCaches();
  setSandboxBackendForTesting(undefined);
  delete process.env.PI_GUARD_PROFILE_CONFIG;
  vi.unstubAllEnvs();
  for (const root of directories.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

// Commands are evaluated, not executed: tests must not mutate real simulators,
// sign apps or execute arbitrary project build scripts as routine verification.
test("opt-in Xcode commands allow build/test and common lifecycle but ask for destructive or unknown actions", async () => {
  const { harness } = setup();
  await harness.start();
  try {
    for (const command of [
      "xcodebuild -version",
      "xcodebuild -list -project App.xcodeproj",
      "xcodebuild build -scheme App -destination 'platform=iOS Simulator,name=iPhone'",
      "xcodebuild test -workspace App.xcworkspace -scheme App -quiet",
      "xcodebuild build -scheme App -destination 'platform=iOS Simulator,name=iPhone*'",
      "xcodebuild build -scheme App\\*",
      "xcodebuild build -scheme 'App?'",
      "xcrun simctl list devices booted",
      "xcrun simctl boot device-id",
      "xcrun simctl bootstatus device-id -b",
      "xcrun simctl shutdown device-id",
      "xcrun simctl install booted App.app",
      "xcrun simctl launch booted example.app",
    ])
      expect(
        (
          await harness.observeDecision({
            toolName: "bash",
            input: { command },
          })
        ).decision,
        command,
      ).toBe("allow");
    for (const command of [
      "xcrun simctl erase all",
      "xcrun simctl delete unavailable",
      "xcrun simctl runtime delete all",
      "xcrun simctl spawn booted sh",
      "xcodebuild clean",
      "xcodebuild archive -scheme App",
      "xcodebuild test-without-building clean",
      "xcodebuild build archive",
      "xcodebuild build -allowProvisioningUpdates",
      "xcodebuild build -downloadAllPlatforms",
      "xcodebuild test -scheme App clean",
      'xcodebuild build -project "$PROJECT"',
      "xcodebuild build -scheme *",
      "xcodebuild build -project App?.xcodeproj",
      "xcodebuild build -scheme App[1]",
      "cat args.txt | xargs xcodebuild build",
      "printf archive | xargs xcodebuild build -scheme App",
      "env xcodebuild build -allowProvisioningUpdates",
      "env xcodebuild build",
      "command xcodebuild build",
      "exec xcodebuild build",
      "echo 0101 | xargs date",
    ])
      expect(
        (
          await harness.observeDecision({
            toolName: "bash",
            input: { command },
          })
        ).decision,
        command,
      ).not.toBe("allow");
  } finally {
    await harness.shutdown();
  }
});

test.each(
  networkModes.flatMap((network) =>
    [true, false].map((enabled) => ({ enabled, network })),
  ),
)(
  "Xcode runtime grants are opt-in (enabled=$enabled, network=$network) and do not open HOME or signing state",
  async ({ enabled, network }) => {
    const specs: SandboxSpec[] = [];
    // Only inspect compiler output here: the recording backend bypasses SRT
    // translation. The opt-in test below exercises real SRT/Seatbelt in both
    // network modes. Fake output does not establish CoreSimulator access.
    setSandboxBackendForTesting({
      dispose: async () => {},
      probe: () => Promise.resolve({ supported: true }),
      prepare: (spec) => {
        specs.push(spec);
        return Promise.resolve({
          backend: "fake",
          report: {
            uncoveredRestrictions: [],
            waivedRestrictions: [],
            untranslatedAllows: [],
            noKernelMeaning: [],
          },
          denialSignatures: [],
          operations: { exec: () => Promise.resolve({ exitCode: 0 }) },
        });
      },
    });
    const { harness } = setup({ enabled, network });
    await harness.start();
    try {
      await harness.callTool({ toolName: "bash", input: { command: "pwd" } });
      expect(specs).toHaveLength(1);
      const spec = specs[0];
      if (!spec) throw new Error("Sandbox spec missing");
      const requirement = runtimeRequirementDefinition({
        name: "xcode-development",
      });
      expect(spec.network).toBe(network);
      expect(spec.allowMachLookup ?? []).toEqual(
        enabled ? requirement.sandboxMachServices : [],
      );
      for (const configured of requirement.sandboxWritePaths) {
        expect(
          spec.filesystem.writeAllowRoots.includes(
            expandHome({
              value: configured.endsWith("*/**")
                ? `${configured}/*`
                : configured,
            }),
          ),
        ).toBe(enabled);
      }
      // Resolve the expected root from the OS, not the private sandbox helper.
      const userTemp =
        process.platform === "darwin"
          ? fs.realpathSync(
              execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
                encoding: "utf8",
              }).trim(),
            )
          : undefined;
      const tempPaths = userTemp
        ? (requirement.sandboxUserTemporaryFilePatterns ?? []).flatMap(
            (pattern) => {
              const canonical = path.join(userTemp, pattern);
              return [
                canonical,
                canonical.replace(/^\/private\/var\//, "/var/"),
              ];
            },
          )
        : [];
      for (const tempPath of tempPaths)
        expect(
          spec.filesystem.writeAllowRoots.includes(tempPath),
          tempPath,
        ).toBe(enabled);
      for (const relative of [
        "Library/Keychains",
        "Library/MobileDevice/Provisioning Profiles",
        "Library/Developer/Xcode/UserData",
        ".ssh",
      ]) {
        const candidate = path.join(os.homedir(), relative);
        expect(
          spec.filesystem.writeAllowRoots.some(
            (root) =>
              candidate === root || candidate.startsWith(root + path.sep),
          ),
          candidate,
        ).toBe(false);
      }
    } finally {
      await harness.shutdown();
    }
  },
);

// Exercise the real kernel boundary without launching Xcode or touching operator caches.
test.skipIf(process.platform !== "darwin").each([true, false])(
  "sandboxed Bash limits Xcode caches and advises on real denials (enabled=%s)",
  async (enabled) => {
    const home = fs.realpathSync(
      fs.mkdtempSync(path.join(import.meta.dirname, ".xcode-home-")),
    );
    directories.push(home);
    vi.stubEnv("HOME", home);
    const cacheRoot = expandHome({ value: xcodeCacheNamespace.root });
    fs.mkdirSync(cacheRoot, { recursive: true });
    const { harness } = setup({ enabled });
    await harness.start();
    async function bash({ command }: { command: string }) {
      const call = harness.createToolCall({
        toolName: "bash",
        input: { command },
      });
      const gate = await harness.callTool(call);
      expect(gate?.block, gate?.reason).not.toBe(true);
      return await harness.executeTool({
        name: "bash",
        params: call.input,
        toolCallId: call.toolCallId,
      });
    }
    try {
      const allowed = `${xcodeCacheNamespace.root}/${xcodeCacheNamespace.prefix}probe`;
      const allowedResult = await bash({
        command: `mkdir -p ${allowed}/build/lock`,
      });
      expect(
        fs.existsSync(expandHome({ value: `${allowed}/build/lock` })),
      ).toBe(enabled);
      if (enabled) {
        expect(allowedResult).toMatchObject({ details: { exitCode: 0 } });
      } else {
        expect(allowedResult).toMatchObject({
          details: { exitCode: 1 },
          isError: true,
        });
      }
      const other = `${xcodeCacheNamespace.root}/unrelated-probe`;
      const result = await bash({ command: `mkdir ${other}` });
      expect(result).toMatchObject({
        details: { exitCode: 1 },
        structuredContent: { exit_code: 1 },
        isError: true,
      });
      expect(fs.existsSync(expandHome({ value: other }))).toBe(false);
      const output = JSON.stringify(result);
      expect(output).toMatch(/Operation not permitted|EPERM/);
      const hint = `${xcodeCacheNamespace.root}/${xcodeCacheNamespace.prefix}*`;
      if (enabled) {
        expect(output).toContain(hint);
        expect(output).toContain("or at a folder in the workspace");
      } else {
        expect(output).not.toContain("pi-guard hint:");
      }
      expect(JSON.stringify(await bash({ command: "false" }))).not.toContain(
        "pi-guard hint:",
      );
    } finally {
      await harness.shutdown();
    }
  },
);

// Requires macOS + installed Xcode and explicit local-service opt-in; only
// metadata is queried, never boot/install/erase/build against operator state.
test.skipIf(process.env.PI_GUARD_XCODE_ACCEPTANCE !== "1").each(networkModes)(
  "real sandbox permits simulator discovery and Xcode version queries (network=%s)",
  async (network) => {
    if (process.platform !== "darwin")
      throw new Error("Xcode acceptance requires macOS");
    const baseline = setup({ enabled: false, network }).harness;
    await baseline.start();
    try {
      const command = "xcrun simctl list devices booted";
      const call = baseline.createToolCall({
        toolName: "bash",
        input: { command, timeout: 30 },
      });
      expect((await baseline.callTool(call))?.block).not.toBe(true);
      const result = await baseline.executeTool({
        name: "bash",
        params: call.input,
        toolCallId: call.toolCallId,
      });
      expect(result).not.toMatchObject({ details: { exitCode: 0 } });
      expect(JSON.stringify(result)).toMatch(
        /Operation not permitted|Connection invalid|Connection refused/,
      );
    } finally {
      await baseline.shutdown();
    }
    const { harness } = setup({ network });
    await harness.start();
    try {
      const installedRuntimes = execFileSync(
        "xcrun",
        ["simctl", "list", "runtimes"],
        { encoding: "utf8" },
      )
        .split("\n")
        .filter(
          (line) =>
            line.includes("com.apple.CoreSimulator.SimRuntime.") &&
            !line.includes("unavailable"),
        );
      expect(
        installedRuntimes.length,
        "Xcode acceptance requires an available runtime",
      ).toBeGreaterThan(0);
      for (const [command, marker] of [
        ["xcrun simctl list devices booted", "Devices"],
        ["xcrun simctl list runtimes", "Runtimes"],
        ["xcodebuild -version", "Xcode"],
      ]) {
        const call = harness.createToolCall({
          toolName: "bash",
          input: { command, timeout: 30 },
        });
        const gate = await harness.callTool(call);
        expect(gate?.block, gate?.reason).not.toBe(true);
        const result = await harness.executeTool({
          name: "bash",
          params: call.input,
          toolCallId: call.toolCallId,
        });
        expect(result).toMatchObject({ details: { exitCode: 0 } });
        const output = JSON.stringify(result);
        expect(output).not.toMatch(
          /Command exited with code [1-9]|Operation not permitted|Connection invalid|Connection refused/,
        );
        expect(output).toContain(marker);
        if (marker === "Runtimes") {
          for (const runtime of installedRuntimes)
            expect(output).toContain(runtime);
          expect(output).not.toContain(
            "liblaunch_sim.dylib could not be opened",
          );
        }
      }
    } finally {
      await harness.shutdown();
    }
  },
  70000,
);
