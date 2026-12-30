import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { policyConfig } from "../modules/policy";
import {
  parsePolicyConfig,
  customToolNamePattern,
  builtinProfileNames,
  emptyResolvedRuntime,
  extendProfile,
  finalizeResolvedProfile,
  maxCustomProfileNameLength,
  profileConfigFileSchema,
  withProtectedPathRules,
  type ProfilePolicy,
} from "../modules/policyHelpers";
import { evaluatePathByPattern } from "../modules/shell/pathPolicy";
import { loadGuardFloor } from "./support/loadGuardFloor";

const pathState = loadGuardFloor();
import type {
  CustomToolRule,
  Decision,
  PathContext,
  PathRule,
  PolicyConfig,
  ProfileColor,
  ProfileConfigFile,
  ProfileConfigProfile,
  ProfilePolicy as PublicProfilePolicy,
  ProfilePolicyOverride,
  ReadPathContext,
  ReadPathRule,
  Rule,
  ToolPolicy,
  WritePathContext,
  WritePathRule,
} from "@trogers1/pi-guard/config";

export type PublicConfigSurface = [
  CustomToolRule,
  Decision,
  PathContext,
  PathRule,
  PolicyConfig,
  ProfileColor,
  ProfileConfigFile,
  ProfileConfigProfile,
  PublicProfilePolicy,
  ProfilePolicyOverride,
  ReadPathContext,
  ReadPathRule,
  Rule,
  ToolPolicy,
  WritePathContext,
  WritePathRule,
];

const startupCwd = "/workspace/project";

const baseProfile = {
  color: "blue",
  tools: {
    bash: [
      { pattern: "*", decision: "ask" },
      { pattern: "git *", decision: "deny" },
    ],
  },
  readPaths: [{ pattern: "*", decision: "allow" }],
  writePaths: [{ pattern: "*", decision: "allow" }],
} satisfies ProfilePolicy;

function unresolvedProfile({ policy }: { readonly policy: unknown }) {
  return { policy, runtime: emptyResolvedRuntime };
}

function evaluateReadProtectedPath(
  policy: ProfilePolicy,
  context: "read" | "grep" | "find" | "ls",
  requestedPath: string,
): ReturnType<typeof evaluatePathByPattern> {
  return evaluatePathByPattern({
    pathState,
    requestedPath: path.resolve(startupCwd, requestedPath),
    startupCwd,
    rules: policy.readPaths,
    defaultDecision: "allow",
    context,
    protectedPathRules: policy.protectedPathRules,
  });
}

function evaluateWriteProtectedPath(
  policy: ProfilePolicy,
  context: "edit" | "write" | "bash",
  requestedPath: string,
): ReturnType<typeof evaluatePathByPattern> {
  return evaluatePathByPattern({
    pathState,
    requestedPath: path.resolve(startupCwd, requestedPath),
    startupCwd,
    rules: policy.writePaths,
    defaultDecision: "allow",
    context,
    protectedPathRules: policy.protectedPathRules,
  });
}

describe("policy configuration contract", () => {
  it("accepts the production policy", () => {
    expect(() =>
      parsePolicyConfig({ unverifiedConfig: policyConfig }),
    ).not.toThrow();
  });

  it("keeps the exported built-in name list in sync with the shipped registry", () => {
    expect(builtinProfileNames).toEqual(Object.keys(policyConfig.profiles));
  });

  it("rejects empty custom matcher property names at runtime", () => {
    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "default",
          profiles: {
            default: unresolvedProfile({
              policy: {
                ...baseProfile,
                tools: {
                  deploy: [{ decision: "deny", match: { "": "value" } }],
                },
              },
            }),
          },
        },
      }),
    ).toThrowError(/match|property/);
  });

  it("rejects a profile with an empty matcher property through the generated schema", () => {
    const schema = JSON.parse(
      fs.readFileSync(
        new URL("../schemas/profiles.schema.json", import.meta.url),
        "utf8",
      ),
    ) as TSchema;
    const invalidProfileFile = {
      defaultProfile: "default",
      profiles: {
        default: {
          ...baseProfile,
          tools: {
            deploy: [{ decision: "deny", match: { "": "value" } }],
          },
        },
      },
    };

    expect(Value.Check(schema, invalidProfileFile)).toBe(false);
  });

  it("requires extends when transforms are present in the generated schema", () => {
    const schema = JSON.parse(
      fs.readFileSync(
        new URL("../schemas/profiles.schema.json", import.meta.url),
        "utf8",
      ),
    ) as TSchema;

    expect(
      Value.Check(schema, {
        profiles: {
          standalone: {
            transforms: ["transform:deny-all"],
            ...baseProfile,
          },
        },
      }),
    ).toBe(false);
  });

  it("encodes the non-empty matcher constraint and reserved-name rejection in the generated schema", () => {
    type SchemaShape = {
      properties: {
        profiles: {
          patternProperties: Record<
            string,
            {
              properties: {
                tools: {
                  patternProperties: Record<
                    string,
                    {
                      items: {
                        properties: {
                          match?: {
                            patternProperties?: Record<
                              string,
                              { type: string }
                            >;
                          };
                        };
                      };
                    }
                  >;
                };
              };
            }
          >;
          additionalProperties?: boolean;
        };
      };
    };

    const parsed: unknown = JSON.parse(
      fs.readFileSync(
        new URL("../schemas/profiles.schema.json", import.meta.url),
        "utf8",
      ),
    );
    expect(parsed).toBeTruthy();

    const schema = parsed as SchemaShape;
    const [profileSchema] = Object.values(
      schema.properties.profiles.patternProperties,
    );
    if (!profileSchema) {
      throw new Error("missing profile schema fixture");
    }
    expect(schema.properties.profiles.additionalProperties).toBe(false);

    const customToolSchema =
      profileSchema.properties.tools.patternProperties[customToolNamePattern];
    if (!customToolSchema) {
      throw new Error("missing custom tool schema fixture");
    }
    expect(customToolSchema.items.properties.match?.patternProperties).toEqual({
      "^.+$": { type: "string" },
    });

    expect(
      Value.Check(schema as TSchema, {
        profiles: {
          "builtin:default": {
            tools: { bash: [] },
            readPaths: [{ pattern: "*", decision: "allow" }],
            writePaths: [{ pattern: "*", decision: "allow" }],
          },
        },
      }),
    ).toBe(false);
    expect(
      Value.Check(schema as TSchema, {
        profiles: {
          "transform:evil": {
            tools: { bash: [] },
            readPaths: [{ pattern: "*", decision: "allow" }],
            writePaths: [{ pattern: "*", decision: "allow" }],
          },
        },
      }),
    ).toBe(false);
  });

  it("bounds a custom profile name's length in the profile file schema", () => {
    const fileWith = ({ name }: { readonly name: string }) => ({
      profiles: {
        [name]: { description: "Bounded.", extends: [builtinProfileNames[0]] },
      },
    });

    expect(
      Value.Check(
        profileConfigFileSchema,
        fileWith({ name: "n".repeat(maxCustomProfileNameLength) }),
      ),
    ).toBe(true);
    expect(
      Value.Check(
        profileConfigFileSchema,
        fileWith({ name: "n".repeat(maxCustomProfileNameLength + 1) }),
      ),
    ).toBe(false);
  });

  it("keeps ordinary path decisions when protected exceptions are present", () => {
    const policy = withProtectedPathRules({
      ...baseProfile,
      readPaths: [
        ...baseProfile.readPaths,
        { pattern: "private/**", decision: "deny" },
        { pattern: "../**", decision: "ask" },
      ],
      writePaths: [
        ...baseProfile.writePaths,
        { pattern: "private/**", decision: "deny" },
        { pattern: "../**", decision: "ask" },
      ],
      protectedPathRules: [
        { pattern: "**/.env*", decision: "deny" },
        { pattern: "**/.env.template", decision: "allow" },
      ],
    });

    for (const context of ["read", "grep", "find", "ls"] as const) {
      expect(
        evaluateReadProtectedPath(policy, context, "public/.env.template"),
      ).toMatchObject({ decision: "allow" });
      expect(
        evaluateReadProtectedPath(policy, context, "private/.env.template"),
      ).toMatchObject({
        decision: "deny",
        rule: { pattern: "private/**", decision: "deny" },
      });
      const protectedDecision = evaluateReadProtectedPath(
        policy,
        context,
        "private/.env",
      );
      expect(protectedDecision).toMatchObject({
        decision: "deny",
        rule: { pattern: "**/.env*", decision: "deny" },
      });
      expect(protectedDecision.rule?.guidance).toContain(
        "protected from disclosure and mutation",
      );
      expect(
        evaluateReadProtectedPath(policy, context, "../other/.env.template"),
      ).toMatchObject({ decision: "ask" });
      expect(
        evaluateReadProtectedPath(policy, context, "../other/.env"),
      ).toMatchObject({
        decision: "deny",
        rule: {
          pattern: "**/.env*",
          decision: "deny",
        },
      });
    }

    for (const context of ["edit", "write", "bash"] as const) {
      expect(
        evaluateWriteProtectedPath(policy, context, "public/.env.template"),
      ).toMatchObject({ decision: "allow" });
      expect(
        evaluateWriteProtectedPath(policy, context, "private/.env.template"),
      ).toMatchObject({
        decision: "deny",
        rule: { pattern: "private/**", decision: "deny" },
      });
      const protectedDecision = evaluateWriteProtectedPath(
        policy,
        context,
        "private/.env",
      );
      expect(protectedDecision).toMatchObject({
        decision: "deny",
        rule: { pattern: "**/.env*", decision: "deny" },
      });
      expect(protectedDecision.rule?.guidance).toContain(
        "protected from disclosure and mutation",
      );
      expect(
        evaluateWriteProtectedPath(policy, context, "../other/.env.template"),
      ).toMatchObject({ decision: "ask" });
      expect(
        evaluateWriteProtectedPath(policy, context, "../other/.env"),
      ).toMatchObject({
        decision: "deny",
        rule: {
          pattern: "**/.env*",
          decision: "deny",
        },
      });
    }
  });

  it("preserves ordinary ask decisions under protected-path exceptions in every context", () => {
    const policy = withProtectedPathRules({
      ...baseProfile,
      readPaths: [
        { pattern: "*", decision: "allow" },
        { pattern: "private/**", decision: "ask" },
      ],
      writePaths: [
        { pattern: "*", decision: "allow" },
        { pattern: "private/**", decision: "ask" },
      ],
      protectedPathRules: [
        { pattern: "**/.env*", decision: "deny" },
        { pattern: "**/.env.template", decision: "allow" },
      ],
    });

    const protectedDefaultGuidance =
      "This path is protected from disclosure and mutation by the active profile.\n\nSuggested alternatives:\n- Use an explicitly approved file instead\n- Ask the user for a redacted or safe-to-share value";
    for (const context of ["read", "grep", "find", "ls"] as const) {
      expect(
        evaluateReadProtectedPath(policy, context, "private/.env.template"),
      ).toMatchObject({
        decision: "ask",
        rule: { pattern: "private/**", decision: "ask" },
      });
      const protectedDecision = evaluateReadProtectedPath(
        policy,
        context,
        "private/.env.secret",
      );
      expect(protectedDecision.rule?.guidance).toBe(protectedDefaultGuidance);
    }

    for (const context of ["edit", "write", "bash"] as const) {
      expect(
        evaluateWriteProtectedPath(policy, context, "private/.env.template"),
      ).toMatchObject({
        decision: "ask",
        rule: { pattern: "private/**", decision: "ask" },
      });
      const protectedDecision = evaluateWriteProtectedPath(
        policy,
        context,
        "private/.env.secret",
      );
      expect(protectedDecision.rule?.guidance).toBe(protectedDefaultGuidance);
    }
  });

  it("reports the path of an invalid decision", () => {
    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "default",
          profiles: {
            default: unresolvedProfile({
              policy: {
                tools: {
                  bash: [{ pattern: "*", decision: "sometimes" }],
                },
                readPaths: [{ pattern: "*", decision: "allow" }],
                writePaths: [{ pattern: "*", decision: "allow" }],
              },
            }),
          },
        },
      }),
    ).toThrowError(/Invalid pi-guard policy at .*decision/);
  });

  // `alternatives` was folded into guidance; there is no compatibility parser.
  const legacyRule = { decision: "deny", alternatives: ["npm test"] } as const;
  it.each([
    {
      kind: "bash",
      policy: {
        ...baseProfile,
        tools: { bash: [{ ...legacyRule, pattern: "npm *" }] },
      },
    },
    {
      kind: "custom tool",
      policy: {
        ...baseProfile,
        tools: {
          ...baseProfile.tools,
          deploy: [{ ...legacyRule, match: { env: "prod" } }],
        },
      },
    },
    {
      kind: "read path",
      policy: {
        ...baseProfile,
        readPaths: [{ ...legacyRule, pattern: "notes/**" }],
      },
    },
    {
      kind: "write path",
      policy: {
        ...baseProfile,
        writePaths: [{ ...legacyRule, pattern: "notes/**" }],
      },
    },
  ])("rejects the removed alternatives field on a $kind rule", ({ policy }) => {
    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "default",
          profiles: { default: unresolvedProfile({ policy }) },
        },
      }),
    ).toThrowError(/Invalid pi-guard policy.*alternatives/s);
  });

  it("rejects legacy per-tool path rules", () => {
    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "default",
          profiles: {
            default: unresolvedProfile({
              policy: {
                ...baseProfile,
                tools: {
                  ...baseProfile.tools,
                  read: [{ pattern: "**", decision: "allow" }],
                },
              },
            }),
          },
        },
      }),
    ).toThrowError(/tools/);
  });

  it("accepts only contexts that consume the corresponding path array", () => {
    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "default",
          profiles: {
            default: unresolvedProfile({
              policy: {
                ...baseProfile,
                readPaths: [
                  {
                    pattern: "**",
                    decision: "allow",
                    contexts: ["bash"],
                  },
                ],
              },
            }),
          },
        },
      }),
    ).toThrowError(/readPaths.*contexts/);
  });

  it("requires the default profile to exist", () => {
    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "missing",
          profiles: {
            default: finalizeResolvedProfile({
              policy: baseProfile,
              runtime: emptyResolvedRuntime,
            }),
          },
        },
      }),
    ).toThrowError(/defaultProfile.*missing.*not configured/);
  });

  it("requires at least one read and write path rule", () => {
    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "default",
          profiles: {
            default: unresolvedProfile({
              policy: {
                tools: {},
                readPaths: [],
                writePaths: [],
              },
            }),
          },
        },
      }),
    ).toThrowError(/readPaths/);
  });
});

describe("profile composition", () => {
  it("appends override rules so they take precedence without mutating the base", () => {
    const extended = extendProfile(baseProfile, {
      color: "red",
      tools: {
        bash: [{ pattern: "git status", decision: "allow" }],
      },
    });

    expect(extended.color).toBe("red");
    expect(extended.tools.bash).toEqual([
      ...baseProfile.tools.bash,
      { pattern: "git status", decision: "allow" },
    ]);
    expect(baseProfile.tools.bash).toHaveLength(2);
  });

  it("treats an empty custom tool override as an append identity", () => {
    const base = {
      ...baseProfile,
      tools: {
        ...baseProfile.tools,
        deploy: [{ decision: "deny", match: { environment: "production" } }],
      },
    } satisfies ProfilePolicy;
    const extended = extendProfile(base, { tools: { deploy: [] } });

    expect(extended.tools.deploy).toEqual(base.tools.deploy);
  });

  it("appends path overrides so custom profiles keep inherited boundaries", () => {
    const override = { pattern: "generated/**", decision: "deny" } as const;
    const extended = extendProfile(baseProfile, { readPaths: [override] });

    expect(extended.readPaths).toEqual([...baseProfile.readPaths, override]);
    expect(baseProfile.readPaths).toHaveLength(1);
  });

  it("treats an empty Bash override as an append identity", () => {
    const extended = extendProfile(baseProfile, {
      tools: { bash: [] },
    });

    expect(extended.tools.bash).toEqual(baseProfile.tools.bash);
    expect(extended.readPaths).toEqual(baseProfile.readPaths);
    expect(extended.readPaths).not.toBe(baseProfile.readPaths);
    expect(extended.writePaths).toEqual(baseProfile.writePaths);
    expect(extended.writePaths).not.toBe(baseProfile.writePaths);
  });
});
