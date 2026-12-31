import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decideBashCommand } from "./support/decideBashCommand";
import { policyConfig as genericPolicyConfig } from "../modules/policy";
import { Value } from "typebox/value";
import {
  formatPolicyRuleConflictSummary,
  policyReferencePrefix,
  ProfileNameTooLongError,
  type ProfileConfigFile,
} from "../modules/policyHelpers";
import {
  charactersPerEntry,
  profileResolutionLimits,
} from "../modules/profileResolutionLimits";
import {
  maxSoftwareFieldLength,
  protocolEvents,
} from "../modules/protocol.lib";
import { thrownBy } from "./support/thrownBy";
import {
  ProfileConfigLoadError,
  ProfileConfigMalformedError,
  ProfileConfigMissingError,
  ProfileConfigSchemaInvalidError,
  ProfileConfigUnreadableError,
  loadDirectoryGlobDeclarations,
  loadProfileConfig,
  loadProfileConfigSnapshot,
  loadRawProfileConfig,
  loadRawProfileDeclarations,
} from "../modules/profileConfig";
import { createExtensionHarness } from "./support/extensionHarness";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.PI_GUARD_PROFILE_CONFIG;
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function writeConfig(contents: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-"));
  temporaryDirectories.push(directory);
  const configPath = path.join(directory, "profiles.jsonc");
  fs.writeFileSync(configPath, contents);
  return configPath;
}

describe("profile configuration", () => {
  it("uses the shipped profiles when a guaranteed-missing user configuration is absent", () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-guard-missing-"),
    );
    temporaryDirectories.push(directory);
    const config = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: path.join(directory, "does-not-exist.jsonc"),
    });

    expect(config).toBe(genericPolicyConfig);
  });

  it("lints a from-scratch profile after loading and names it in warnings", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: writeConfig(`{
        "profiles": {
          "standalone": {
            "description": "Standalone profile for deployment conflict linting and rule diagnostics.",
            "tools": {
              "bash": [
                { "pattern": "deploy *", "decision": "allow" },
                { "pattern": "deploy *", "decision": "deny" }
              ]
            },
            "readPaths": [{ "pattern": "*", "decision": "allow" }],
            "writePaths": [{ "pattern": "*", "decision": "allow" }]
          }
        }
      }`),
    });

    expect(warnSpy).toHaveBeenCalledWith(
      formatPolicyRuleConflictSummary({ profileNames: ["standalone"] }),
    );
  });

  it("rejects transforms on a profile without inherited policy", () => {
    const configPath = writeConfig(
      JSON.stringify({
        profiles: {
          standalone: {
            description:
              "Standalone profile used to verify transform inheritance requirements.",
            transforms: ["transform:deny-all"],
            tools: { bash: [{ pattern: "*", decision: "allow" }] },
            readPaths: [{ pattern: "**", decision: "allow" }],
            writePaths: [{ pattern: "**", decision: "allow" }],
          },
        },
      }),
    );

    try {
      loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: configPath,
      });
      throw new Error("expected loadProfileConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileConfigLoadError);
      if (!(error instanceof ProfileConfigLoadError)) throw error;
      expect(error.configPath).toBe(configPath);
      expect(error.details).toBe(
        "/profiles/standalone/transforms: transforms require at least one extends target",
      );
    }
  });

  describe("bounds a custom profile name at the protocol's length", () => {
    const configFor = ({ name }: { readonly name: string }) =>
      writeConfig(
        JSON.stringify({
          profiles: {
            [name]: { description: "Bounded.", extends: ["builtin:default"] },
          },
        }),
      );

    it("loads a name of the longest allowed length", () => {
      const name = "n".repeat(maxSoftwareFieldLength);

      const config = loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: configFor({ name }),
      });

      expect(Object.keys(config.profiles)).toContain(name);
    });

    it("refuses a longer name, saying it is too long and what the bound is", () => {
      const length = maxSoftwareFieldLength + 1;
      const name = "n".repeat(length);
      const configPath = configFor({ name });

      const error = thrownBy({
        run: () =>
          loadProfileConfig({ runtimeInputs: piRuntimeInputs({}), configPath }),
      });

      expect(error).toBeInstanceOf(ProfileConfigLoadError);
      if (!(error instanceof ProfileConfigLoadError)) throw error;
      expect(error.details).toBe(
        `/profiles/${name}: ${new ProfileNameTooLongError({ length }).message}`,
      );
      expect(error.details).toContain(String(maxSoftwareFieldLength));
    });

    it("counts code points, as the protocol's schema never counts more", () => {
      const name = "🙂".repeat(maxSoftwareFieldLength);

      const config = loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: configFor({ name }),
      });

      expect(Object.keys(config.profiles)).toContain(name);
      expect(
        Value.Check(protocolEvents["session.changed"].data, {
          profile: name,
          posture: null,
          revisions: { policy: null, posture: "0" },
        }),
      ).toBe(true);
    });
  });

  it("lints inherited conflicts against the fully resolved child profile", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: writeConfig(`{
        "profiles": {
          "base": {
            "description": "Base deployment profile for inherited Bash rule conflict testing.",
            "tools": {
              "bash": [{ "pattern": "deploy *", "decision": "allow" }]
            },
            "readPaths": [{ "pattern": "*", "decision": "allow" }],
            "writePaths": [{ "pattern": "*", "decision": "allow" }]
          },
          "child": {
            "description": "Child deployment profile that overrides inherited Bash permissions.",
            "extends": ["base"],
            "tools": {
              "bash": [{ "pattern": "deploy *", "decision": "deny" }]
            }
          }
        }
      }`),
    });

    expect(warnSpy).toHaveBeenCalledWith(
      formatPolicyRuleConflictSummary({ profileNames: ["child"] }),
    );
  });

  it("lints a profile whose rules all contradict each other, at the resolution limits", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const everyPath = [{ pattern: "*", decision: "allow" as const }];
    const spareEntries = 100;
    const ruleCount = profileResolutionLimits.profileEntries - spareEntries;
    const profiles: ProfileConfigFile["profiles"] = {
      torn: {
        description: "Allows and denies one command by turns.",
        tools: {
          bash: Array.from({ length: ruleCount }, (_, index) => ({
            pattern: "deploy *",
            decision: index % 2 === 0 ? ("allow" as const) : ("deny" as const),
          })),
        },
        readPaths: everyPath,
        writePaths: everyPath,
      },
    };

    const configPath = writeConfig(JSON.stringify({ profiles }));
    const runtimeInputs = piRuntimeInputs({});

    // CPU time, as below. Describing all 15 million pairs takes seconds and
    // gigabytes; the warning needs one.
    const before = process.cpuUsage();
    loadProfileConfig({ runtimeInputs, configPath });
    const { user, system } = process.cpuUsage(before);

    expect(warnSpy.mock.calls).toEqual([
      [formatPolicyRuleConflictSummary({ profileNames: ["torn"] })],
    ]);
    expect((user + system) / 1_000_000).toBeLessThan(1);
  }, 120_000);

  it("loads and lints a file at the resolution limits in a moment", () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const spareEntries = 100;
    const ruleCount = profileResolutionLimits.profileEntries - spareEntries;
    const childNames = Array.from(
      {
        length:
          Math.floor(
            profileResolutionLimits.resolvedEntries /
              profileResolutionLimits.profileEntries,
          ) - 1,
      },
      (_, index) => `child-${index}`,
    );
    const everyPath = [{ pattern: "*", decision: "allow" }] as const;
    const profiles: ProfileConfigFile["profiles"] = {
      base: {
        description: "Declares as many Bash rules as one profile may.",
        tools: {
          bash: Array.from({ length: ruleCount }, (_, index) => ({
            pattern: `tool-${index} *`,
            decision: "allow" as const,
          })),
        },
        readPaths: [...everyPath],
        writePaths: [...everyPath],
      },
      ...Object.fromEntries(
        childNames.map((name) => [
          name,
          {
            description: "Contradicts the first rule it inherits.",
            extends: ["base"],
            tools: {
              bash: [{ pattern: "tool-0 *", decision: "deny" as const }],
            },
          },
        ]),
      ),
    };
    const configPath = writeConfig(JSON.stringify({ profiles }));
    const runtimeInputs = piRuntimeInputs({});

    // CPU time, so neither a busy machine nor one that sleeps fails this. A
    // load takes about 0.3 s; checking each rule by walking the schema takes
    // about 8 s, and linting by comparing every two rules over 30 s.
    const before = process.cpuUsage();
    loadProfileConfig({ runtimeInputs, configPath });
    const { user, system } = process.cpuUsage(before);

    expect(warnSpy.mock.calls).toEqual([
      [formatPolicyRuleConflictSummary({ profileNames: childNames })],
    ]);
    expect((user + system) / 1_000_000).toBeLessThan(2.5);
  }, 120_000);

  it("parses JSONC and extends a shipped profile", () => {
    const config = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: writeConfig(`{
        // Editor JSON Schema directives, comments, and trailing commas are supported.
        "$schema": "https://example.test/profiles.schema.json",
        "profiles": {
          "client-work": {
            "description": "Client workspace profile for editor and vendor access rules.",
            "extends": ["builtin:default"],
            "directoryGlobs": ["/workspace/client/**",],
            "tools": {
              "bash": [{ "pattern": "client-cli *", "decision": "allow" }],
            },
            "readPaths": [
              {
                "pattern": "vendor/**",
                "decision": "deny",
                "contexts": ["grep"]
              }
            ],
          },
        },
      }`),
    });

    const clientWork = config.profiles["client-work"].policy;
    expect("directoryGlobs" in clientWork).toBe(false);
    expect(clientWork.tools.bash).toEqual(
      expect.arrayContaining([{ pattern: "client-cli *", decision: "allow" }]),
    );
    expect(clientWork.tools.bash?.length).toBeGreaterThan(
      genericPolicyConfig.profiles["builtin:default"].policy.tools.bash
        ?.length ?? 0,
    );
    expect(clientWork.readPaths).toEqual([
      ...genericPolicyConfig.profiles["builtin:default"].policy.readPaths,
      { pattern: "vendor/**", decision: "deny", contexts: ["grep"] },
    ]);
  });

  it("appends non-empty custom tool overrides to inherited rules", () => {
    const config = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: writeConfig(`{
        "profiles": {
          "deployment-base": {
            "description": "Base deployment profile for production tool restrictions.",
            "extends": ["builtin:default"],
            "tools": {
              "deploy": [
                { "decision": "ask" },
                { "decision": "deny", "match": { "environment": "production" } }
              ]
            }
          },
          "deployment-child": {
            "description": "Staging deployment profile extending the production tool policy.",
            "extends": ["deployment-base"],
            "tools": {
              "deploy": [
                { "decision": "allow", "match": { "environment": "staging" } }
              ]
            }
          }
        }
      }`),
    });

    expect(config.profiles["deployment-child"].policy.tools.deploy).toEqual([
      { decision: "ask" },
      { decision: "deny", match: { environment: "production" } },
      { decision: "allow", match: { environment: "staging" } },
    ]);
  });

  it("preserves inherited custom tool rules when a child appends an empty list", () => {
    const config = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: writeConfig(`{
        "profiles": {
          "deployment-base": {
            "description": "Base deployment profile preserving inherited custom tool rules.",
            "extends": ["builtin:default"],
            "tools": {
              "deploy": [
                { "decision": "deny", "match": { "environment": "production" } }
              ]
            }
          },
          "deployment-child": {
            "description": "Child deployment profile preserving an empty custom tool override.",
            "extends": ["deployment-base"],
            "tools": {
              "deploy": []
            }
          }
        }
      }`),
    });

    expect(config.profiles["deployment-child"].policy.tools.deploy).toEqual([
      { decision: "deny", match: { environment: "production" } },
    ]);
  });

  it("preserves inherited Bash rules when a child appends an empty list", () => {
    const config = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: writeConfig(
        JSON.stringify({
          profiles: {
            "quiet-bash": {
              description:
                "Quiet Bash profile retaining inherited command permissions.",
              extends: ["builtin:default"],
              tools: { bash: [] },
            },
          },
        }),
      ),
    });

    const quietBash = config.profiles["quiet-bash"].policy;
    expect(quietBash.tools.bash).toEqual(
      genericPolicyConfig.profiles["builtin:default"].policy.tools.bash,
    );
    expect(
      decideBashCommand({ command: "git status --short", policy: quietBash }),
    ).toBe(
      decideBashCommand({
        command: "git status --short",
        policy: genericPolicyConfig.profiles["builtin:default"].policy,
      }),
    );
    expect(decideBashCommand({ command: "npm test", policy: quietBash })).toBe(
      decideBashCommand({
        command: "npm test",
        policy: genericPolicyConfig.profiles["builtin:default"].policy,
      }),
    );
  });

  it("accepts a fully custom profile without extends", () => {
    const standaloneProfile = {
      ...genericPolicyConfig.profiles["builtin:default"].policy,
      description:
        "Standalone experimental profile for custom configuration loading.",
      emoji: "🧪",
    };
    const config = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: writeConfig(
        JSON.stringify({
          profiles: { standalone: standaloneProfile },
        }),
      ),
    });

    expect(config.profiles.standalone.policy).toMatchObject({ emoji: "🧪" });
  });

  it("retains directoryGlobs in raw declarations but strips them from resolved policy", () => {
    const configPath = writeConfig(
      JSON.stringify({
        profiles: {
          standalone: {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            directoryGlobs: ["/workspace/project/**"],
          },
        },
      }),
    );

    const raw = loadRawProfileDeclarations({ configPath: configPath });
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({
      profile: "standalone",
      definition: { directoryGlobs: ["/workspace/project/**"] },
    });

    const resolved = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: configPath,
    });
    expect("directoryGlobs" in resolved.profiles.standalone).toBe(false);
  });

  it("resolves a standalone complete profile with directoryGlobs", () => {
    const config = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: writeConfig(
        JSON.stringify({
          profiles: {
            standalone: {
              ...genericPolicyConfig.profiles["builtin:default"].policy,
              description:
                "Standalone complete profile with directory selection metadata.",
              directoryGlobs: ["~/workspace/**"],
            },
          },
        }),
      ),
    });

    expect(config.profiles.standalone.policy.description).toContain(
      "directory selection",
    );
    expect("directoryGlobs" in config.profiles.standalone).toBe(false);
  });

  it("returns directory glob declarations in source order", () => {
    const configPath = writeConfig(
      JSON.stringify({
        profiles: {
          first: {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            directoryGlobs: ["/workspace/first/**"],
          },
          second: {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            directoryGlobs: ["/workspace/second/**", "/workspace/shared/**"],
          },
          omitted: genericPolicyConfig.profiles["builtin:default"].policy,
        },
      }),
    );

    expect(loadDirectoryGlobDeclarations({ configPath: configPath })).toEqual([
      ["first", ["/workspace/first/**"]],
      ["second", ["/workspace/second/**", "/workspace/shared/**"]],
    ]);
  });

  it("preserves JSONC source order for integer-like profile names", () => {
    const complete = JSON.stringify(
      genericPolicyConfig.profiles["builtin:default"].policy,
    );
    const configPath = writeConfig(
      `{"profiles":{"2":${complete},"1":${complete}}}`,
    );

    expect(
      loadRawProfileDeclarations({ configPath: configPath }).map(
        ({ profile }) => profile,
      ),
    ).toEqual(["2", "1"]);
  });

  it.each([
    {
      label: "missing",
      makePath: () => {
        const directory = fs.mkdtempSync(
          path.join(os.tmpdir(), "pi-guard-missing-strict-"),
        );
        temporaryDirectories.push(directory);
        return path.join(directory, "does-not-exist.jsonc");
      },
      error: ProfileConfigMissingError,
      detail: undefined,
    },
    {
      label: "malformed",
      makePath: () => writeConfig('{ "profiles": '),
      error: ProfileConfigMalformedError,
      detail: "JSONC parse error",
    },
    {
      label: "schema-invalid",
      makePath: () =>
        writeConfig(
          JSON.stringify({ profiles: { standalone: { description: 42 } } }),
        ),
      error: ProfileConfigSchemaInvalidError,
      detail: "schema validation failed",
    },
  ])(
    "distinguishes strict loader $label files",
    ({ makePath, error, detail }) => {
      const configPath = makePath();
      try {
        loadRawProfileDeclarations({ configPath: configPath });
        throw new Error("expected loadRawProfileDeclarations to throw");
      } catch (caught) {
        expect(caught).toBeInstanceOf(error);
        if (!(caught instanceof Error) || !("configPath" in caught))
          throw caught;
        expect(caught.configPath).toBe(configPath);
        if (detail) expect(caught.message).toContain(detail);
      }
    },
  );

  it("refuses a file that repeats a key at any depth, naming it, in every loader", () => {
    const configPath = writeConfig(`{
      "profiles": {
        "team": {
          "description": "Repeats a key.",
          "tools": {
            "bash": [
              { "pattern": "a", "decision": "allow" },
              { "pattern": "b", "decision": "deny", "decision": "allow" }
            ]
          }
        }
      }
    }`);

    for (const load of [
      () =>
        loadProfileConfig({ runtimeInputs: piRuntimeInputs({}), configPath }),
      () =>
        loadProfileConfigSnapshot({
          runtimeInputs: piRuntimeInputs({}),
          configPath,
        }),
      () => loadRawProfileDeclarations({ configPath }),
    ]) {
      const error = thrownBy({ run: load });
      expect(error).toBeInstanceOf(ProfileConfigMalformedError);
      if (!(error instanceof ProfileConfigMalformedError)) throw error;
      expect(error.details).toContain("'/profiles/team/tools/bash/1/decision'");
    }
    // By contract a malformed file is no raw configuration, not an error.
    expect(loadRawProfileConfig({ configPath })).toBeUndefined();
  });

  describe("bounds what a file may resolve to", () => {
    const { profileEntries, profileProtectedRules, directoryGlobCharacters } =
      profileResolutionLimits;
    const rule = { pattern: "*", decision: "deny" } as const;
    const own = {
      description: "Declares its own rules.",
      tools: { bash: [rule] },
      readPaths: [rule],
      writePaths: [rule],
    };
    const load = ({ profiles }: Pick<ProfileConfigFile, "profiles">) =>
      loadProfileConfigSnapshot({
        runtimeInputs: piRuntimeInputs({}),
        configPath: writeConfig(JSON.stringify({ profiles })),
        lintConflicts: false,
      });
    /** The refusal, which must be a load error. */
    const refusal = (input: Parameters<typeof load>[0]) => {
      const error = thrownBy({ run: () => load(input) });
      expect(error).toBeInstanceOf(ProfileConfigLoadError);
      if (!(error instanceof ProfileConfigLoadError)) throw error;
      return error;
    };

    describe("counting long text", () => {
      // As many entries as one profile may hold: a tool name, one read and one
      // write rule, and the rest Bash rules.
      const full = {
        ...own,
        tools: { bash: Array.from({ length: profileEntries - 3 }, () => rule) },
      };

      it("does not count text of an ordinary length", () => {
        expect(() =>
          load({
            profiles: {
              team: {
                ...full,
                description: "x".repeat(charactersPerEntry),
                emoji: "x",
                promptFile: "/team.md",
              },
            },
          }),
        ).not.toThrow();
      });

      it.each(["description", "emoji", "promptFile"] as const)(
        "counts a longer %s",
        (field) => {
          expect(
            refusal({
              profiles: {
                team: {
                  ...full,
                  [field]: `/${"x".repeat(charactersPerEntry)}`,
                },
              },
            }).details,
          ).toContain(String(profileEntries));
        },
      );
    });

    it("points at the profile, which may inherit nothing", () => {
      const { details, instancePath } = refusal({
        profiles: {
          "a/b": {
            ...own,
            protectedPathRules: Array.from(
              { length: profileProtectedRules + 1 },
              () => rule,
            ),
          },
        },
      });
      expect(details).toContain(String(profileProtectedRules));
      expect(instancePath).toBe("/profiles/a~1b");
    });

    it("limits the characters of all its directory globs together", () => {
      const half = directoryGlobCharacters / 2;
      /** Distinct globs of `characters` in all, none over the length of one. */
      const globs = ({ characters }: { readonly characters: number }) =>
        Array.from({ length: Math.ceil(characters / 1000) }, (_unused, index) =>
          `/${index}`.padEnd(Math.min(1000, characters - index * 1000), "d"),
        );
      const profiles = ({ characters }: { readonly characters: number }) => ({
        first: { ...own, directoryGlobs: globs({ characters: half }) },
        second: { ...own, directoryGlobs: globs({ characters }) },
      });

      expect(() =>
        load({ profiles: profiles({ characters: half }) }),
      ).not.toThrow();
      const { details, instancePath } = refusal({
        profiles: profiles({ characters: half + 1 }),
      });
      expect(details).toContain(String(directoryGlobCharacters));
      expect(instancePath).toBe("/profiles/second/directoryGlobs");
    });
  });

  it("distinguishes an unreadable strict-loader path", () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-guard-unreadable-"),
    );
    temporaryDirectories.push(directory);

    expect(() => loadRawProfileDeclarations({ configPath: directory })).toThrow(
      ProfileConfigUnreadableError,
    );
  });

  it("rejects the legacy directories declaration", () => {
    const configPath = writeConfig(
      JSON.stringify({
        profiles: {
          standalone: {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            directories: ["/workspace/project"],
          },
        },
      }),
    );

    expect(() =>
      loadRawProfileDeclarations({ configPath: configPath }),
    ).toThrow(ProfileConfigSchemaInvalidError);
  });

  it("rejects a semantically invalid directory glob", () => {
    const semanticInvalidGlob = `/${Array.from({ length: 33 }, () => "*?").join(
      "/",
    )}`;
    const configPath = writeConfig(
      JSON.stringify({
        profiles: {
          standalone: {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            directoryGlobs: [semanticInvalidGlob],
          },
        },
      }),
    );

    expect(() =>
      loadRawProfileDeclarations({ configPath: configPath }),
    ).toThrowError(/directoryGlobs.*too-many-wildcards/);
    expect(() =>
      loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: configPath,
      }),
    ).toThrowError(/directoryGlobs.*too-many-wildcards/);
  });

  it("rejects a valid profile when its description is omitted", () => {
    const configPath = writeConfig(
      JSON.stringify({
        profiles: {
          standalone: {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            description: undefined,
          },
        },
      }),
    );

    expect(() =>
      loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: configPath,
      }),
    ).toThrow("schema validation failed");
  });

  it("throws a typed error for invalid JSONC in an existing file", () => {
    const configPath = writeConfig('{ "profiles": ');

    try {
      loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: configPath,
      });
      throw new Error("expected loadProfileConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileConfigMalformedError);
      if (!(error instanceof ProfileConfigMalformedError)) throw error;
      expect(error.configPath).toBe(configPath);
      expect(error.message).toContain(configPath);
      expect(error.details).toContain("JSONC parse error: ValueExpected");
    }
  });

  it("throws a typed error for a schema-invalid legacy field", () => {
    const configPath = writeConfig(
      JSON.stringify({
        profiles: {
          default: {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            bashPathReferences: [],
          },
        },
      }),
    );

    try {
      loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: configPath,
      });
      throw new Error("expected loadProfileConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileConfigLoadError);
      if (!(error instanceof ProfileConfigLoadError)) throw error;
      expect(error.configPath).toBe(configPath);
      expect(error.message).toContain(configPath);
      expect(error.message).toContain("schema validation failed");
    }
  });

  it.each([
    {
      label: "unknown parent",
      contents: {
        profiles: {
          default: {
            description:
              "Default profile used to verify unknown inheritance handling.",
            extends: ["missing"],
          },
        },
      },
      message: "unknown inherited profile",
    },
    {
      label: "cycle",
      contents: {
        profiles: {
          default: {
            description:
              "Default profile participating in an inheritance cycle test.",
            extends: ["worker"],
          },
          worker: {
            description:
              "Worker profile participating in an inheritance cycle test.",
            extends: ["default"],
          },
        },
      },
      message: "cyclic profile inheritance detected",
    },
  ])(
    "rejects an invalid $label definition with custom names resembling former built-ins",
    ({ contents, message }) => {
      const configPath = writeConfig(JSON.stringify(contents));
      expect(() =>
        loadProfileConfig({
          runtimeInputs: piRuntimeInputs({}),
          configPath: configPath,
        }),
      ).toThrowError(message);
    },
  );

  it.each([
    { name: "builtin:default" },
    { name: "builtin:worker" },
    { name: "builtin:future" },
    { name: "transform:evil" },
  ])(
    "rejects a user definition named $name as a reserved prefix definition",
    ({ name }) => {
      const configPath = writeConfig(
        JSON.stringify({
          profiles: {
            [name]: {
              description:
                "Reserved-name profile used to verify prefix validation.",
              extends: ["builtin:default"],
            },
          },
        }),
      );

      try {
        loadProfileConfig({
          runtimeInputs: piRuntimeInputs({}),
          configPath: configPath,
        });
        throw new Error("expected loadProfileConfig to throw");
      } catch (error) {
        expect(error).toBeInstanceOf(ProfileConfigLoadError);
        if (!(error instanceof ProfileConfigLoadError)) throw error;
        expect(error.configPath).toBe(configPath);
        expect(error.message).toContain(configPath);
        expect(error.message).toContain(name);
        expect(error.message).toContain(
          name.startsWith(policyReferencePrefix({ kind: "transform" }))
            ? policyReferencePrefix({ kind: "transform" })
            : policyReferencePrefix({ kind: "builtinProfile" }),
        );
      }
    },
  );

  it("resolves builtin:* extends to the shipped profile and custom names to user definitions", () => {
    const config = loadProfileConfig({
      runtimeInputs: piRuntimeInputs({}),
      configPath: writeConfig(
        JSON.stringify({
          profiles: {
            "builtin-extends": {
              description: "Profile extending the shipped default policy.",
              extends: ["builtin:default"],
            },
            default: {
              description:
                "Custom default profile for inheritance resolution tests.",
              tools: { bash: [] },
              readPaths: [{ pattern: "*", decision: "allow" }],
              writePaths: [{ pattern: "*", decision: "allow" }],
            },
            "custom-extends": {
              description: "Profile extending a user-defined custom parent.",
              extends: ["default"],
            },
          },
        }),
      ),
    });

    expect(config.profiles["builtin-extends"].policy.tools.bash).toEqual(
      genericPolicyConfig.profiles["builtin:default"].policy.tools.bash,
    );
    expect(config.profiles["custom-extends"].policy.tools.bash).toEqual([]);

    const unknownBuiltinPath = writeConfig(
      JSON.stringify({
        profiles: {
          custom: {
            description:
              "Profile used to verify unknown built-in inheritance handling.",
            extends: ["builtin:missing"],
          },
        },
      }),
    );
    expect(() =>
      loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: unknownBuiltinPath,
      }),
    ).toThrowError("unknown built-in profile 'builtin:missing'");
  });

  it("rejects a custom extends target when no custom profile with that name exists", () => {
    const configPath = writeConfig(
      JSON.stringify({
        profiles: {
          custom: {
            description:
              "Profile referencing a missing custom inheritance target.",
            extends: ["default"],
          },
        },
      }),
    );

    expect(() =>
      loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: configPath,
      }),
    ).toThrowError("unknown inherited profile 'default'");
  });

  it.each([
    {
      label: "unknown inherited profile",
      contents: JSON.stringify({
        defaultProfile: "client-work",
        profiles: {
          "client-work": {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            extends: ["missing"],
          },
        },
      }),
      messageFragment: "unknown inherited profile",
    },
    {
      label: "cyclic inheritance",
      contents: JSON.stringify({
        defaultProfile: "first",
        profiles: {
          first: {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            extends: ["second"],
          },
          second: {
            ...genericPolicyConfig.profiles["builtin:default"].policy,
            extends: ["first"],
          },
        },
      }),
      messageFragment: "cyclic profile inheritance detected",
    },
    {
      label: "missing default profile",
      contents: JSON.stringify({
        defaultProfile: "missing",
        profiles: {
          default: genericPolicyConfig.profiles["builtin:default"].policy,
        },
      }),
      messageFragment: "profile 'missing' is not configured",
    },
    {
      label: "inherited constructor property",
      contents: JSON.stringify({
        defaultProfile: "constructor",
        profiles: {},
      }),
      messageFragment: "profile 'constructor' is not configured",
    },
    {
      label: "__proto__ profile",
      contents: JSON.stringify({
        defaultProfile: "__proto__",
        profiles: Object.fromEntries([
          ["__proto__", genericPolicyConfig.profiles["builtin:default"]],
        ]),
      }),
      messageFragment: "profile name '__proto__' is reserved",
    },
    {
      label: "__proto__ custom tool",
      contents: JSON.stringify({
        profiles: {
          tools: {
            description: "Prototype-named custom tool.",
            extends: ["builtin:default"],
            tools: Object.fromEntries([["__proto__", [{ decision: "deny" }]]]),
          },
        },
      }),
      messageFragment: "/profiles/tools/tools/__proto__",
    },
  ])("throws a typed error for $label", ({ contents, messageFragment }) => {
    const configPath = writeConfig(contents);

    try {
      loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: configPath,
      });
      throw new Error("expected loadProfileConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileConfigLoadError);
      if (!(error instanceof ProfileConfigLoadError)) throw error;
      expect(error.configPath).toBe(configPath);
      expect(error.message).toContain(configPath);
      expect(error.message).toContain(messageFragment);
    }
  });
});

/** The session working directory the configuration-failure harnesses use. */
const harnessCwd = path.join(os.tmpdir(), "pi-guard-cwd");

async function startConfiguredHarness({ hasUI }: { readonly hasUI: boolean }) {
  const harness = createExtensionHarness({ hasUI, contextCwd: harnessCwd });
  await harness.start();
  return harness;
}

async function readReadme({
  harness,
}: {
  readonly harness: ReturnType<typeof createExtensionHarness>;
}) {
  return await harness.callTool({
    toolName: "read",
    input: { path: "README.md" },
  });
}

const invalidExtensionConfigCases = [
  {
    label: "invalid JSONC",
    contents: '{ "profiles": ',
    messageFragment: "JSONC parse error",
  },
  {
    label: "schema-invalid legacy field",
    contents: JSON.stringify({
      profiles: {
        default: {
          ...genericPolicyConfig.profiles["builtin:default"].policy,
          bashPathReferences: [],
        },
      },
    }),
    messageFragment: "schema validation failed",
  },
  {
    label: "unknown inherited profile",
    contents: JSON.stringify({
      defaultProfile: "default",
      profiles: {
        "client-work": {
          ...genericPolicyConfig.profiles["builtin:default"].policy,
          extends: ["missing"],
        },
      },
    }),
    messageFragment: "unknown inherited profile",
  },
  {
    label: "reserved-name definition overrides a shipped profile",
    contents: JSON.stringify({
      defaultProfile: "builtin:default",
      profiles: {
        "builtin:default": {
          description:
            "Reserved profile used to verify extension failure handling.",
          extends: ["missing"],
        },
      },
    }),
    messageFragment: "reserved profile name",
  },
  {
    label: "cyclic inheritance",
    contents: JSON.stringify({
      defaultProfile: "first",
      profiles: {
        first: {
          ...genericPolicyConfig.profiles["builtin:default"].policy,
          extends: ["second"],
        },
        second: {
          ...genericPolicyConfig.profiles["builtin:default"].policy,
          extends: ["first"],
        },
      },
    }),
    messageFragment: "cyclic profile inheritance detected",
  },
  {
    label: "invalid default profile",
    contents: JSON.stringify({
      defaultProfile: "missing",
      profiles: {
        default: genericPolicyConfig.profiles["builtin:default"].policy,
      },
    }),
    messageFragment: "profile 'missing' is not configured",
  },
] as const;

describe("extension harness profile configuration failures", () => {
  it.each(invalidExtensionConfigCases)(
    "keeps registration operational and blocks $label in both UI and non-UI contexts",
    async (testCase) => {
      const configPath = writeConfig(testCase.contents);
      process.env.PI_GUARD_PROFILE_CONFIG = configPath;

      const uiHarness = await startConfiguredHarness({ hasUI: true });
      // The commands a user needs to inspect, repair, or narrow the session
      // stay registered even though the configuration failed to load.
      for (const name of [
        "profile-warnings",
        "profile-edit",
        "profile-select",
        "posture",
        "read-only",
        "sandbox-off",
      ])
        expect(uiHarness.command({ name }).handler).toBeTypeOf("function");
      expect(uiHarness.ui.setStatus).toHaveBeenLastCalledWith(
        "permissions",
        "invalid-permissions",
      );
      // Every notification the UI session shows is this load error.
      const notifications = uiHarness.ui.notify.mock.calls;
      expect(notifications).not.toEqual([]);
      for (const [message, type] of notifications) {
        expect(type).toBe("error");
        expect(message).toContain(configPath);
        expect(message).toContain(testCase.messageFragment);
      }

      const uiToolResult = await readReadme({ harness: uiHarness });
      expect(uiToolResult?.block).toBe(true);
      expect(uiToolResult?.reason).toContain(configPath);
      expect(uiToolResult?.reason).toContain(testCase.messageFragment);

      const nonUiHarness = await startConfiguredHarness({ hasUI: false });
      expect(nonUiHarness.ui.notify).not.toHaveBeenCalled();
      expect(nonUiHarness.ui.setStatus).toHaveBeenLastCalledWith(
        "permissions",
        "invalid-permissions",
      );

      const nonUiToolResult = await readReadme({ harness: nonUiHarness });
      expect(nonUiToolResult?.block).toBe(true);
      expect(nonUiToolResult?.reason).toContain(configPath);
      expect(nonUiToolResult?.reason).toContain(testCase.messageFragment);
    },
  );

  it("keeps the shipped profiles active when the profile config file is missing", async () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-guard-missing-harness-"),
    );
    temporaryDirectories.push(directory);
    const missingConfigPath = path.join(directory, "does-not-exist.jsonc");
    process.env.PI_GUARD_PROFILE_CONFIG = missingConfigPath;

    const harness = await startConfiguredHarness({ hasUI: true });

    expect(harness.ui.notify).not.toHaveBeenCalled();
    expect(harness.ui.setStatus).not.toHaveBeenLastCalledWith(
      "permissions",
      "invalid-permissions",
    );
    expect(harness.ui.setStatus).toHaveBeenCalled();
  });
});
