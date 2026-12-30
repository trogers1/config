import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  migrateProfileConfig,
  profileConfigMigrations,
} from "../modules/core.lib";
import { loadProfileConfig } from "../modules/profileConfig";
import { currentProfileConfigVersion } from "../modules/policyHelpers";
import { createExtensionHarness } from "./support/extensionHarness";
import {
  installProfileUpdateFixture,
  writeConfig,
} from "./support/profileUpdateTestSupport";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

installProfileUpdateFixture({});

// Phase 3 step 5 (D22): the profile file has a schema version and a
// migration registry. A file without a version is current, so existing
// files are unaffected. The `alternatives` fold is the first migration:
// version 1 files still carry `alternatives`.
const directories: string[] = [];
afterAll(() => {
  for (const directory of directories)
    fs.rmSync(directory, { recursive: true, force: true });
});

function writeRaw({ source }: { readonly source: unknown }): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-ver-"));
  directories.push(directory);
  const configPath = path.join(directory, "profiles.jsonc");
  fs.writeFileSync(configPath, JSON.stringify(source));
  return configPath;
}

const steering = "Run the test script instead.";
const versionOne = {
  version: 1,
  defaultProfile: "legacy",
  rulesets: {
    "no-curl": {
      tools: {
        bash: [
          {
            pattern: "curl *",
            decision: "deny",
            alternatives: ["Use webfetch"],
          },
        ],
      },
    },
  },
  profiles: {
    legacy: {
      description: "Written before alternatives were folded",
      extends: ["builtin:default", "customruleset:no-curl"],
      tools: {
        bash: [
          {
            pattern: "npm test",
            decision: "deny",
            guidance: steering,
            alternatives: ["npm run test:unit", "npm run test:e2e"],
          },
        ],
        deploy: [{ decision: "ask", alternatives: ["Use the pipeline"] }],
      },
      protectedPathRules: [
        {
          pattern: "secrets/**",
          decision: "deny",
          guidance: "   ",
          alternatives: ["Ask for a redacted copy"],
        },
      ],
    },
  },
};

const migratedLegacy = {
  description: "Written before alternatives were folded",
  extends: ["builtin:default", "customruleset:no-curl"],
  tools: {
    bash: [
      {
        pattern: "npm test",
        decision: "deny",
        guidance: `${steering}\n\nSuggested alternatives:\n- npm run test:unit\n- npm run test:e2e`,
      },
    ],
    deploy: [
      {
        decision: "ask",
        guidance: "Suggested alternatives:\n- Use the pipeline",
      },
    ],
  },
  protectedPathRules: [
    {
      pattern: "secrets/**",
      decision: "deny",
      guidance: "Suggested alternatives:\n- Ask for a redacted copy",
    },
  ],
};

describe("profile schema version", () => {
  it("reads a file without a version as current", () => {
    const configPath = writeRaw({
      source: {
        profiles: {
          plain: { description: "Unversioned", extends: ["builtin:default"] },
        },
      },
    });
    expect(
      loadProfileConfig({ configPath, runtimeInputs: piRuntimeInputs({}) })
        .profiles.plain,
    ).toBeDefined();
  });

  it("reads a file that declares the current version", () => {
    const configPath = writeRaw({
      source: {
        version: currentProfileConfigVersion,
        profiles: {
          plain: { description: "Versioned", extends: ["builtin:default"] },
        },
      },
    });
    expect(
      loadProfileConfig({ configPath, runtimeInputs: piRuntimeInputs({}) })
        .profiles.plain,
    ).toBeDefined();
  });

  it.each([
    {
      version: currentProfileConfigVersion + 1,
      message: /newer than this Guard supports/,
    },
    { version: 1, message: /needs migration to 2.*alternatives/ },
    { version: "2", message: /must be a positive integer/ },
    { version: 0, message: /must be a positive integer/ },
    { version: 1.5, message: /must be a positive integer/ },
  ])(
    "fails closed for version $version with a specific diagnostic",
    ({ version, message }) => {
      const configPath = writeRaw({
        source: { version, profiles: { plain: { description: "x" } } },
      });
      expect(() =>
        loadProfileConfig({ configPath, runtimeInputs: piRuntimeInputs({}) }),
      ).toThrow(message);
    },
  );

  it("blocks every tool call while the file is at a future version", async () => {
    process.env.PI_GUARD_PROFILE_CONFIG = writeRaw({
      source: {
        version: currentProfileConfigVersion + 1,
        profiles: { plain: { description: "From a newer Guard" } },
      },
    });
    const harness = createExtensionHarness({ hasUI: false });
    await harness.start();
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "read",
      input: { path: "package.json" },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("newer than this Guard supports");
  });
});

describe("profile migrations", () => {
  it("registers one contiguous step per version up to the current one", () => {
    expect(profileConfigMigrations.map(({ from, to }) => [from, to])).toEqual(
      Array.from({ length: currentProfileConfigVersion - 1 }, (_, index) => [
        index + 1,
        index + 2,
      ]),
    );
  });

  it("folds version 1 alternatives into guidance, as the 2026-11-02 removal did", () => {
    const { config, applied } = migrateProfileConfig({
      unverifiedConfig: versionOne,
    });
    expect(applied).toHaveLength(1);
    expect(config.version).toBe(currentProfileConfigVersion);
    expect(config.profiles.legacy).toEqual(migratedLegacy);
    expect(config.rulesets?.["no-curl"]).toEqual({
      tools: {
        bash: [
          {
            pattern: "curl *",
            decision: "deny",
            guidance: "Suggested alternatives:\n- Use webfetch",
          },
        ],
      },
    });
  });

  it("produces a file Guard enforces, with the folded steering", async () => {
    const { config } = migrateProfileConfig({ unverifiedConfig: versionOne });
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({ config });
    const harness = createExtensionHarness({ hasUI: false });
    await harness.start();
    const result = await harness.callToolDecisivelyWithoutPrompt({
      toolName: "bash",
      input: { command: "npm test" },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("- npm run test:unit");
  });

  it("leaves a current file unchanged", () => {
    const current = { profiles: { plain: { description: "Current" } } };
    expect(migrateProfileConfig({ unverifiedConfig: current })).toEqual({
      config: current,
      applied: [],
    });
  });

  it.each([
    { alternatives: "Use webfetch", message: /must be an array of strings/ },
    { alternatives: [1], message: /must be an array of strings/ },
  ])(
    "refuses to migrate malformed alternatives: $alternatives",
    ({ alternatives, message }) => {
      expect(() =>
        migrateProfileConfig({
          unverifiedConfig: {
            version: 1,
            profiles: {
              legacy: {
                description: "x",
                tools: {
                  bash: [{ pattern: "x", decision: "deny", alternatives }],
                },
              },
            },
          },
        }),
      ).toThrow(message);
    },
  );

  it("refuses to migrate a file from a newer Guard", () => {
    expect(() =>
      migrateProfileConfig({
        unverifiedConfig: {
          version: currentProfileConfigVersion + 1,
          profiles: {},
        },
      }),
    ).toThrow(/newer than this Guard supports/);
  });
});
