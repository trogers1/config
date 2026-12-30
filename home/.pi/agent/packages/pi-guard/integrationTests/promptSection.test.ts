import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  setSandboxBackendForTesting,
  type SandboxBackend,
} from "../modules/sandbox.lib";
import {
  parseOrThrow,
  profileConfigFileSchema,
} from "../modules/policyHelpers";
import { ProfilePromptFileError } from "../modules/profilePromptFile";
import { guardPromptLines } from "../extensions/guard";
import {
  createExtensionHarness,
  harnessBaseSystemPrompt,
} from "./support/extensionHarness";

// Guard's additive `pi_guard` system-prompt section, as the agent receives
// it on each turn (backlog 6). PI owns where it is placed; the rendered
// content is the shared expectation for every adapter.

const fakeBackendName = "fake";
const promptGuidance = "Guidance from this profile's prompt file.";
/** The fixture's profiles. */
const profileNames = {
  sandboxed: "sandboxed",
  sandboxedWarn: "sandboxed-warn",
  unsandboxed: "unsandboxed",
} as const;
/** The network the sandboxed fixture profiles declare. */
const sandboxNetwork = "deny";

function availableBackend(): SandboxBackend {
  return {
    probe: () => Promise.resolve({ supported: true }),
    prepare: () =>
      Promise.resolve({
        backend: fakeBackendName,
        report: {
          uncoveredRestrictions: [],
          waivedRestrictions: [],
          untranslatedAllows: [],
          noKernelMeaning: [],
        },
        denialSignatures: [],
        operations: { exec: () => Promise.resolve({ exitCode: 0 }) },
        dispose: () => Promise.resolve(),
      }),
    dispose: () => Promise.resolve(),
  };
}

function unavailableBackend(): SandboxBackend {
  return {
    probe: () =>
      Promise.resolve({ supported: false, reason: "no kernel sandbox" }),
    prepare: () => {
      throw new Error("Unavailable backend must not prepare a sandbox");
    },
    dispose: () => Promise.resolve(),
  };
}

let directory: string;
let configPath: string;
let promptPath: string;

/** Write the fixture config; `defaultProfile` selects the profile under test. */
function writeConfig({
  defaultProfile = profileNames.sandboxed,
}: {
  readonly defaultProfile?: Exclude<
    (typeof profileNames)[keyof typeof profileNames],
    typeof profileNames.unsandboxed
  >;
} = {}): void {
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      parseOrThrow({
        unverifiedData: {
          defaultProfile,
          profiles: {
            [profileNames.sandboxed]: {
              description: "Sandboxed Bash, deny network.",
              extends: ["builtin:default"],
              sandbox: { network: sandboxNetwork },
            },
            [profileNames.sandboxedWarn]: {
              description: "Sandboxed Bash with the visible fallback.",
              extends: ["builtin:default"],
              sandbox: { network: sandboxNetwork, onUnavailable: "warn" },
            },
            [profileNames.unsandboxed]: {
              description: "No Bash sandbox.",
              extends: ["builtin:default"],
              sandbox: false,
              promptFile: promptPath,
            },
          },
        },
        schema: profileConfigFileSchema,
        message: "Invalid prompt-section fixture",
      }),
    ),
  );
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-prompt-"));
  configPath = path.join(directory, "profiles.jsonc");
  promptPath = path.join(directory, "unsandboxed.md");
  fs.writeFileSync(promptPath, `${promptGuidance}\n`);
  writeConfig();
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
  vi.stubEnv("PI_SUBAGENT_PROFILE", undefined);
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", undefined);
});

afterEach(() => {
  setSandboxBackendForTesting(undefined);
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function startedHarness() {
  const harness = createExtensionHarness({ hasUI: false });
  await harness.start();
  return harness;
}

async function guardSection({
  harness,
}: {
  readonly harness: Awaited<ReturnType<typeof startedHarness>>;
}) {
  const prompt = await harness.beforeAgent();
  // Additive: Guard never replaces the system prompt itself.
  expect(prompt.systemPrompt).toBe(harnessBaseSystemPrompt);
  return prompt.systemPromptOptions.sections.pi_guard;
}

describe("the pi_guard prompt section", () => {
  it("names the profile and an active kernel sandbox with its network", async () => {
    setSandboxBackendForTesting(availableBackend());
    const harness = await startedHarness();
    expect(await guardSection({ harness })).toBe(
      [
        guardPromptLines.activeProfile({ profile: profileNames.sandboxed }),
        guardPromptLines.searchTool,
        guardPromptLines.sandboxActive({
          backend: fakeBackendName,
          network: sandboxNetwork,
        }),
      ].join("\n\n"),
    );
  });

  it("says Bash is blocked when the sandbox is unavailable and the profile fails closed", async () => {
    setSandboxBackendForTesting(unavailableBackend());
    const harness = await startedHarness();
    expect(await guardSection({ harness })).toContain(
      guardPromptLines.sandboxUnavailableBlocked,
    );
  });

  // RPL (Phase 4 step 11): `onUnavailable: "warn"` becomes an explicit
  // diagnostic instead of a silent unsandboxed fallback.
  it("RPL: names the visible unsandboxed fallback for an onUnavailable warn profile", async () => {
    setSandboxBackendForTesting(unavailableBackend());
    writeConfig({ defaultProfile: profileNames.sandboxedWarn });
    const harness = await startedHarness();
    expect(await guardSection({ harness })).toContain(
      guardPromptLines.sandboxUnavailableFallback,
    );
  });

  it("follows /profile-select within the session, prompt file included", async () => {
    setSandboxBackendForTesting(availableBackend());
    const harness = await startedHarness();
    expect(await guardSection({ harness })).not.toContain(promptGuidance);

    await harness.runCommand({
      name: "profile-select",
      args: profileNames.unsandboxed,
    });
    expect(await guardSection({ harness })).toBe(
      [
        guardPromptLines.activeProfile({ profile: profileNames.unsandboxed }),
        guardPromptLines.searchTool,
        guardPromptLines.sandboxDisabled,
        promptGuidance,
      ].join("\n\n"),
    );

    // The prompt file is read per turn, not cached at selection.
    const editedGuidance = "Edited guidance.";
    fs.writeFileSync(promptPath, `${editedGuidance}\n`);
    expect(await guardSection({ harness })).toContain(editedGuidance);
  });

  // Pi shows a handler's error to the user; the daemon's engine says the file
  // is unavailable instead (daemonSessionQueries.process.test.ts).
  it("omits the section and reports the error when the profile's prompt file is missing", async () => {
    setSandboxBackendForTesting(availableBackend());
    const harness = await startedHarness();
    await harness.runCommand({
      name: "profile-select",
      args: profileNames.unsandboxed,
    });
    fs.rmSync(promptPath);

    expect(await guardSection({ harness })).toBeUndefined();
    const promptFileError: unknown = expect.any(ProfilePromptFileError);
    expect(harness.errors).toEqual([
      { event: "before_agent_start", error: promptFileError },
    ]);
    expect(String(harness.errors[0]?.error)).toContain(promptPath);
  });

  it("follows /sandbox-off and /sandbox-on within the session", async () => {
    setSandboxBackendForTesting(availableBackend());
    const harness = await startedHarness();
    await harness.runCommand("sandbox-off");
    expect(await guardSection({ harness })).toContain(
      guardPromptLines.sandboxDisabled,
    );
    await harness.runCommand("sandbox-on");
    expect(await guardSection({ harness })).toContain(
      guardPromptLines.sandboxActive({
        backend: fakeBackendName,
        network: sandboxNetwork,
      }),
    );
  });

  it("omits the section, without replacing the prompt, when the config becomes invalid", async () => {
    setSandboxBackendForTesting(availableBackend());
    const harness = await startedHarness();
    expect(await guardSection({ harness })).toContain(
      guardPromptLines.activeProfile({ profile: profileNames.sandboxed }),
    );

    fs.writeFileSync(configPath, "{ not valid jsonc");
    const prompt = await harness.beforeAgent();
    expect(prompt.systemPrompt).toBe(harnessBaseSystemPrompt);
    expect(prompt.systemPromptOptions.sections.pi_guard).toBeUndefined();
    // The gate fails closed meanwhile.
    expect(
      await harness.callTool({
        toolName: "read",
        input: { path: "README.md" },
      }),
    ).toMatchObject({ block: true });
  });
});
