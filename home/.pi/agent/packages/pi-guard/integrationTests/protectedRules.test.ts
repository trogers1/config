import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { policyConfig as genericPolicyConfig } from "../modules/policy";
import {
  defaultProtectedPathRules,
  terraformVariablesGuidance,
} from "../modules/protectedPaths";
import {
  parsePolicyConfig,
  definePolicyConfig,
  emptyResolvedRuntime,
  extendProfile,
  finalizeResolvedProfile,
  type ProfilePolicy,
  type ProfilePolicyOverride,
} from "../modules/policyHelpers";
import { loadProfileConfig } from "../modules/profileConfig";
import * as pathPolicy from "../modules/shell/pathPolicy";
import { loadGuardFloor } from "./support/loadGuardFloor";

const pathState = loadGuardFloor();

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function writeConfig(contents: unknown): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-"));
  temporaryDirectories.push(directory);
  const configPath = path.join(directory, "profiles.jsonc");
  fs.writeFileSync(configPath, JSON.stringify(contents));
  return configPath;
}

const minimalPaths = {
  tools: {},
  readPaths: [{ pattern: "*", decision: "allow" }],
  writePaths: [{ pattern: "*", decision: "allow" }],
} satisfies Pick<ProfilePolicy, "tools" | "readPaths" | "writePaths">;

describe("protected-path rules", () => {
  it.each([
    "../../../Users/example/go/pkg/mod/example.com/module/file.go",
    "../../../Users/example/Library/Caches/go-build/cache-entry",
  ])("keeps direct Go-cache access protected at %s", (candidate) => {
    expect(
      pathPolicy.evaluateProtectedPath({
        pathState,
        requestedPath: candidate,
        policy: genericPolicyConfig.profiles["builtin:default"].policy,
      }).decision,
    ).toBe("deny");
  });

  it("denies a Guard path to a rule list that allows it, whatever it allows", () => {
    const [guardPath] = piRuntimeInputs({}).guardPaths;
    if (guardPath === undefined) throw new Error("Pi has a Guard path");

    const decision = pathPolicy.evaluateProtectedPath({
      pathState,
      requestedPath: path.join(guardPath, "state", "x.json"),
      policy: {
        protectedPathRules: [
          { pattern: `${guardPath}*/**`, decision: "allow" },
        ],
      },
    });

    expect(decision.decision).toBe("deny");
    expect(decision.rule?.pattern).toBe(path.join(guardPath, "**"));
  });

  it("schema accepts protectedPathRules with allow and deny decisions", () => {
    const policy = {
      description: "Protected rules schema profile for environment-file denial",
      ...minimalPaths,
      protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
    } satisfies ProfilePolicy;

    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "p",
          profiles: {
            p: finalizeResolvedProfile({
              policy,
              runtime: emptyResolvedRuntime,
            }),
          },
        },
      }),
    ).not.toThrow();
  });

  it("schema rejects ask decisions in protectedPathRules", () => {
    // Keep this malformed value untyped: asserting it validates the runtime
    // schema boundary, which must reject values that static TypeScript users
    // could not construct as ProfilePolicy.
    const policy = {
      description:
        "Invalid protected rules profile for rejecting ask decisions",
      ...minimalPaths,
      protectedPathRules: [{ pattern: "**/.env*", decision: "ask" }],
    };

    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "p",
          profiles: {
            p: { policy, runtime: emptyResolvedRuntime },
          },
        },
      }),
    ).toThrow(/protected/);
  });

  it("protected rules concatenate under extends like every other rule array", () => {
    const base = {
      description:
        "Base protected rules profile for inherited environment protection",
      ...minimalPaths,
      protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
    } satisfies ProfilePolicy;
    const child = extendProfile(base, {
      description:
        "Child protected rules profile for concatenated path protection",
      protectedPathRules: [{ pattern: "**/.git/**", decision: "deny" }],
    } satisfies ProfilePolicyOverride);

    expect(child.protectedPathRules).toHaveLength(2);
  });

  it("a more-specific authored allow weakens an inherited protected deny", () => {
    const base = {
      description:
        "Base protected rules profile for inherited environment protection",
      ...minimalPaths,
      protectedPathRules: [{ pattern: "**/.env*", decision: "deny" }],
    } satisfies ProfilePolicy;
    const child = extendProfile(base, {
      description:
        "Child protected rules profile for a specific template allow",
      protectedPathRules: [{ pattern: ".env.template", decision: "allow" }],
    } satisfies ProfilePolicyOverride);

    expect(
      pathPolicy.evaluateProtectedPath({
        pathState,
        requestedPath: ".env.template",
        policy: child,
      }).decision,
    ).toBe("allow");
  });

  it("exact-pattern protected conflicts across layers are load errors", () => {
    expect(() =>
      loadProfileConfig({
        runtimeInputs: piRuntimeInputs({}),
        configPath: writeConfig({
          profiles: {
            conflict: {
              description:
                "Conflict profile for protected-path layer validation errors",
              extends: ["builtin:default"],
              protectedPathRules: [{ pattern: "**/.env*", decision: "allow" }],
            },
          },
        }),
      }),
    ).toThrow(/Protected/);
  });

  it("rejects directly defined protected-rule conflicts during config assertion", () => {
    const conflictedProfile = {
      description:
        "Invalid protected rules profile for duplicate path conflicts",
      ...minimalPaths,
      protectedPathRules: [
        { pattern: "**/.env*", decision: "deny" },
        { pattern: "**/.env*", decision: "allow" },
      ],
    } satisfies ProfilePolicy;

    expect(() =>
      parsePolicyConfig({
        unverifiedConfig: {
          defaultProfile: "p",
          profiles: {
            p: { policy: conflictedProfile, runtime: emptyResolvedRuntime },
          },
        },
      }),
    ).toThrow(/Protected/);

    expect(() =>
      definePolicyConfig({
        defaultProfile: "p",
        profiles: {
          p: finalizeResolvedProfile({
            policy: conflictedProfile,
            runtime: emptyResolvedRuntime,
          }),
        },
      }),
    ).toThrow(/Protected/);
  });

  it.each([
    ".aws/credentials",
    ".azure/accessTokens.json",
    ".config/gcloud/application_default_credentials.json",
    ".config/gh/hosts.yml",
    ".config/glab-cli/config.yml",
    ".oci/config",
    ".docker/config.json",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".git-credentials",
    ".ssh/id_ed25519",
    ".gnupg/private-keys-v1.d/key",
    ".kube/config",
    ".vault-token",
    ".password-store/email.gpg",
    ".config/sops/age/keys.txt",
    ".age/keys.txt",
    "terraform.tfvars",
    "envs/prod.auto.tfvars",
    "terraform.tfvars.json",
    "envs/prod.auto.tfvars.json",
    "terraform.tfstate",
    "terraform.tfstate.backup",
    ".pulumi/credentials.json",
    "tls.key",
    "keystore.p12",
    "keystore.pfx",
    "keystore.jks",
    "app.keystore",
  ])(
    "denies common credential, key, and infrastructure-state path %s",
    (requestedPath) => {
      expect(
        pathPolicy.evaluateProtectedPath({
          pathState,
          requestedPath,
          policy: {
            protectedPathRules: defaultProtectedPathRules({
              runtime: piRuntimeInputs({}),
            }),
          },
        }).decision,
      ).toBe("deny");
    },
  );

  it.each(["terraform.tfvars", "envs/prod.auto.tfvars.json"])(
    "explains how a profile can allow the Terraform variable file %s",
    (requestedPath) => {
      expect(
        pathPolicy.evaluateProtectedPath({
          pathState,
          requestedPath,
          policy: {
            protectedPathRules: defaultProtectedPathRules({
              runtime: piRuntimeInputs({}),
            }),
          },
        }).rule?.guidance,
      ).toBe(terraformVariablesGuidance);
    },
  );

  it("a profile allow for committed tfvars leaves JSON variable files denied", () => {
    const policy = {
      protectedPathRules: [
        ...defaultProtectedPathRules({ runtime: piRuntimeInputs({}) }),
        { pattern: "terraform/envs/*.tfvars", decision: "allow" as const },
      ],
    };

    expect({
      tfvars: pathPolicy.evaluateProtectedPath({
        pathState,
        requestedPath: "terraform/envs/dev.tfvars",
        policy,
      }).decision,
      json: pathPolicy.evaluateProtectedPath({
        pathState,
        requestedPath: "terraform/envs/dev.tfvars.json",
        policy,
      }).decision,
      otherDirectory: pathPolicy.evaluateProtectedPath({
        pathState,
        requestedPath: "terraform/other/dev.tfvars",
        policy,
      }).decision,
    }).toEqual({ tfvars: "allow", json: "deny", otherDirectory: "deny" });
  });

  it.each([
    ".env.template",
    ".env.example",
    ".env.sample",
    "fixtures/.env.example",
  ])(
    "allows conventional dotenv template, example, and sample file %s",
    (requestedPath) => {
      expect(
        pathPolicy.evaluateProtectedPath({
          pathState,
          requestedPath,
          policy: {
            protectedPathRules: defaultProtectedPathRules({
              runtime: piRuntimeInputs({}),
            }),
          },
        }).decision,
      ).toBe("allow");
    },
  );

  it("former protectedPathExceptions become ordinary allow rules", () => {
    const policy = genericPolicyConfig.profiles["builtin:default"].policy;

    expect(policy.protectedPathRules).toEqual(
      expect.arrayContaining([
        { pattern: "**/.env.template", decision: "allow" },
        { pattern: "**/.env.example", decision: "allow" },
        { pattern: "**/.env.sample", decision: "allow" },
      ]),
    );
  });
});
