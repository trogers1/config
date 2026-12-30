/**
 * `translateSessionSandbox` and `execSpecFor` come from the core entry, with
 * real built-in and loaded profiles and the real `ExecSpec` schema; the
 * fixtures (runtime inputs, profiles, guard paths) come from their owners.
 * The guard-sbpl oracle (sbplOracle.test.ts) then compiles the same
 * translations.
 * The scratch and user-temp directories are inputs, so no case touches the
 * OS or depends on the platform's temp layout.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  execSpecFor,
  parseRuntimeInputs,
  translateSessionSandbox,
  type SandboxSpec,
} from "../modules/core.lib";
import { canonicalPath } from "../modules/canonicalPath";
import {
  applyGuardFloor,
  defaultProtectedPathRules,
} from "../modules/protectedPaths";
import { defaultStateRoot, guardProtectedPaths } from "../modules/guardLayout";
import {
  emptyResolvedRuntime,
  type ResolvedProfile,
} from "../modules/policyHelpers";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import { loadProfileConfigSource } from "../modules/profileConfig";
import { runtimeRequirementDefinition } from "../modules/runtimeRequirements";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-core-session-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const workspace = path.join(root, "workspace");
/** The subagent scope every case uses, relative to the workspace. */
const scopePattern = "src";
const scopeDirectory = path.join(workspace, scopePattern);
fs.mkdirSync(scopeDirectory, { recursive: true });
const scratch = path.join(root, "scratch");
/** A Darwin-shaped user temp root; the core only reads it as data. */
const userTemporary = "/private/var/folders/zz/core-session/T";
const userTemporaryAlias = userTemporary.replace("/private/var/", "/var/");

const runtime = parseRuntimeInputs({
  unverifiedInputs: {
    home: os.homedir(),
    agentDir: path.join(os.homedir(), ".pi", "agent"),
    sessionRoot: workspace,
    guardPaths: guardProtectedPaths({
      stateRoot: defaultStateRoot({ home: os.homedir() }),
    }),
  },
});

const xcode = "xcode-development";
/**
 * Opens the whole `/var/folders` tree, so the user temp root with it. A
 * `writePaths` allow, not `extraWritePaths`: an extra root preauthorizes a
 * parent ask inside it, which would waive the ask this test needs kept.
 */
const opensVarFolders = { pattern: "/var/folders/**", decision: "allow" };
const parentTempDecisions = ["deny", "ask"] as const;
const temporarySecret = path.join(userTemporary, "secret");
const deniedTemporaryProfile = "temp-root-denied";
const parentTempProfile = ({
  decision,
}: {
  readonly decision: (typeof parentTempDecisions)[number];
}) => `temp-${decision}`;
/** Profiles with no protected rules, by the write allow each one opens. */
const floorProfileWrites = {
  "floor-broad": path.join(os.homedir(), "**"),
  "floor-narrow": path.join(workspace, "**"),
} as const;
const guardRoot = runtime.guardPaths[0];
if (guardRoot === undefined) throw new Error("The runtime has no Guard path");
/** A link to itself: canonicalizing any path through it fails. */
const loopingLink = path.join(root, "loop");
fs.symlinkSync(loopingLink, loopingLink);
/** Protected read allows that name or can reach a Guard root, by case. */
const reachingReadAllows = {
  tie: `${guardRoot}*/**`,
  // A glob in the root's last segment, as `PiG*`; a per-character prefix
  // would stop inside that segment and miss the root.
  partialSegment: path.join(
    path.dirname(guardRoot),
    `${path.basename(guardRoot).slice(0, 3)}*`,
    "**",
  ),
  literalUnder: path.join(guardRoot, "state"),
  // Where the prefix leads cannot be known, so it fails closed.
  loopingLinkPrefix: path.join(loopingLink, "state"),
} as const;
/** Sandboxed profiles that extend no built-in and allow one protected read. */
const readAllowProfiles = {
  ...reachingReadAllows,
  literalAncestor: path.dirname(guardRoot),
} as const;
const readAllowProfileName = ({ name }: { readonly name: string }) =>
  `read-allow-${name}`;
/** The agent directory's credentials, which the catalog denies. */
const agentCredentials = path.join(runtime.agentDir, "auth.json");
/** An agent directory only a client reports, and its credentials. */
const reportedAgentDir = path.join(root, "reported-agent");
const reportedCredentials = path.join(reportedAgentDir, "auth.json");
/** Protected read allows that can match the credentials, by case. */
const credentialReadAllows = {
  wildcardSuffix: `${agentCredentials}*`,
  relative: path.relative(workspace, agentCredentials),
  // APFS folds `ſ` to `s`; elsewhere these name other files.
  ...(process.platform === "darwin"
    ? {
        foldedWildcardSuffix: path.join(runtime.agentDir, "auth.jſon*"),
        foldedClass: path.join(runtime.agentDir, "auth.j[ſ]on"),
        // The range holds `/`, so the class can stand for the separator.
        foldedClassOverSeparator: `${runtime.agentDir}[!-ſ]auth.jſon`,
      }
    : {}),
} satisfies Readonly<Record<string, string>>;
const credentialAllowProfileName = ({ name }: { readonly name: string }) =>
  `credential-allow-${name}`;
const waivedFloorProfile = "floor-waived";
const waivedCredentialProfile = "credential-waived";
/** `ß` folds to two letters, but `?` in the allow stands for one. */
const expandingAgentDir = path.join(root, "Straße");
const expandingReadAllow = path.join(root, "Stra?e", "auth.json");
const expandingAllowProfile = "credential-allow-expanding";
const profiles: Record<string, ResolvedProfile> = {
  ...builtinPolicyConfig({ runtime }).profiles,
  ...loadProfileConfigSource({
    runtimeInputs: runtime,
    configPath: path.join(root, "profiles.json"),
    source: JSON.stringify({
      defaultProfile: "xcode-session",
      profiles: {
        "xcode-session": {
          description: "Selects a runtime requirement with Mach services",
          extends: ["builtin:default", `ruleset:${xcode}`],
          sandbox: { network: "deny" },
        },
        ...Object.fromEntries(
          parentTempDecisions.map((decision) => [
            parentTempProfile({ decision }),
            {
              description: `Opens /var/folders but ${decision}s one path in the user temp dir`,
              extends: ["builtin:default"],
              writePaths: [
                opensVarFolders,
                { pattern: temporarySecret, decision },
              ],
            },
          ]),
        ),
        [deniedTemporaryProfile]: {
          description: "Opens /var/folders but denies the user temp root",
          extends: ["builtin:default"],
          writePaths: [
            opensVarFolders,
            { pattern: userTemporary, decision: "deny" },
          ],
        },
        ...Object.fromEntries(
          Object.entries(floorProfileWrites).map(([name, pattern]) => [
            name,
            {
              description: "Extends no built-in, so no protected-path deny",
              sandbox: { network: "deny" },
              tools: {},
              readPaths: [{ pattern: "**", decision: "allow" }],
              writePaths: [{ pattern, decision: "allow" }],
            },
          ]),
        ),
        ...Object.fromEntries(
          Object.entries(readAllowProfiles).map(([name, pattern]) => [
            readAllowProfileName({ name }),
            {
              description: "Extends no built-in; one protected read allow",
              sandbox: { network: "deny" },
              tools: {},
              readPaths: [{ pattern: "**", decision: "allow" }],
              writePaths: [{ pattern: workspace, decision: "allow" }],
              protectedPathRules: [{ pattern, decision: "allow" }],
            },
          ]),
        ),
        ...Object.fromEntries(
          Object.entries(credentialReadAllows).map(([name, pattern]) => [
            credentialAllowProfileName({ name }),
            {
              description: "Allows reading Pi's credentials",
              extends: ["builtin:default"],
              protectedPathRules: [{ pattern, decision: "allow" }],
            },
          ]),
        ),
        unsandboxed: {
          description: "No sandbox",
          extends: ["builtin:default"],
          sandbox: false,
        },
      },
    }),
  }).profiles,
  // Defense in depth below adoption: the profile loader rejects a waiver of a
  // Guard path, so this profile is built directly. The kernel append in
  // translateSessionSandbox is unconditional and must hold regardless.
  [waivedFloorProfile]: {
    runtime: emptyResolvedRuntime,
    policy: {
      description: "Waives and self-denies every Guard root",
      sandbox: {
        network: "deny",
        kernelUnenforcedProtectedPaths: runtime.guardPaths,
      },
      readPaths: [{ pattern: "**", decision: "allow" }],
      tools: {},
      writePaths: [{ pattern: workspace, decision: "allow" }],
      protectedPathRules: runtime.guardPaths.map((pattern) => ({
        pattern,
        decision: "deny" as const,
      })),
    },
  },
  // The loader rejects a waiver of the catalog's credentials but not of a
  // reported agent directory's, which only the session's floor knows.
  [waivedCredentialProfile]: {
    runtime: emptyResolvedRuntime,
    policy: {
      description: "Waives a reported agent directory's credentials",
      sandbox: {
        network: "deny",
        kernelUnenforcedProtectedPaths: [reportedCredentials],
      },
      readPaths: [{ pattern: "**", decision: "allow" }],
      tools: {},
      // Opens the reported directory, so its write deny is not redundant.
      writePaths: [{ pattern: root, decision: "allow" }],
      protectedPathRules: applyGuardFloor({
        runtime: { ...runtime, reportedAgentDirs: [reportedAgentDir] },
        rules: [{ pattern: reportedCredentials, decision: "deny" }],
      }).rules,
    },
  },
  [expandingAllowProfile]: {
    runtime: emptyResolvedRuntime,
    policy: {
      description: "Allows reading credentials through a one-character glob",
      sandbox: { network: "deny" },
      readPaths: [{ pattern: "**", decision: "allow" }],
      tools: {},
      writePaths: [{ pattern: workspace, decision: "allow" }],
      protectedPathRules: applyGuardFloor({
        runtime: { ...runtime, reportedAgentDirs: [expandingAgentDir] },
        rules: [{ pattern: expandingReadAllow, decision: "allow" }],
      }).rules,
    },
  },
};

function translate({
  profile,
  subagentScopes,
  startupCwd = workspace,
  guardPaths = runtime.guardPaths,
}: {
  readonly profile: string;
  readonly startupCwd?: string;
  readonly guardPaths?: Parameters<
    typeof translateSessionSandbox
  >[0]["guardPaths"];
  readonly subagentScopes?: Parameters<
    typeof translateSessionSandbox
  >[0]["subagentScopes"];
}) {
  const resolvedProfile: ResolvedProfile | undefined = profiles[profile];
  if (!resolvedProfile) throw new Error(`No profile '${profile}'`);
  return translateSessionSandbox({
    profile,
    resolvedProfile,
    startupCwd,
    home: runtime.home,
    guardPaths,
    subagentScopes,
    resolveScratchDirectory: () => scratch,
    resolveUserTemporaryDirectory: () => userTemporary,
  });
}

function activeSpec({
  profile,
  subagentScopes,
  startupCwd,
}: {
  readonly profile: string;
  readonly startupCwd?: string;
  readonly subagentScopes?: Parameters<typeof translate>[0]["subagentScopes"];
}): SandboxSpec {
  const result = translate({ profile, subagentScopes, startupCwd });
  if (result.kind !== "translated" || result.translation.kind !== "active")
    throw new Error(`${profile} did not translate to an active sandbox`);
  return result.translation.spec;
}

function untranslatedAllowPatterns({
  profile,
  startupCwd,
}: {
  readonly profile: string;
  readonly startupCwd?: string;
}): string[] {
  const result = translate({ profile, startupCwd });
  if (result.kind !== "translated" || result.translation.kind !== "active")
    throw new Error(`${profile} did not translate to an active sandbox`);
  return result.translation.report.untranslatedAllows.map(
    ({ pattern }) => pattern,
  );
}

function execSpecOf({ spec }: { readonly spec: SandboxSpec }) {
  return execSpecFor({
    policy: spec,
    argv: ["/usr/bin/true"],
    cwd: workspace,
    sessionRoot: runtime.sessionRoot,
    home: runtime.home,
    logTag: Buffer.from("core-session").toString("base64"),
    scratchDirectory: scratch,
    inheritedJavaToolOptions: undefined,
  });
}

describe("translateSessionSandbox", () => {
  it("turns a built-in profile into a spec execSpecFor accepts", () => {
    const spec = activeSpec({ profile: "builtin:default" });
    const execSpec = execSpecOf({ spec });

    expect(spec.filesystem.writeAllowRoots).toContain(scratch);
    expect(execSpec.filesystem.writeAllowRoots).toEqual(
      spec.filesystem.writeAllowRoots,
    );
    expect(execSpec.filesystem.writeDenyRoots).toEqual(
      spec.filesystem.writeDenyRoots,
    );
    expect(execSpec.network.mode).toBe(spec.network);
  });

  it("limits a subagent scope's workspace writes to the scope and keeps the scratch directory", () => {
    const unscoped = activeSpec({ profile: "builtin:default" });
    const scoped = activeSpec({
      profile: "builtin:default",
      subagentScopes: [{ pattern: scopePattern, decision: "allow" }],
    });

    expect(unscoped.filesystem.writeAllowRoots).toContain(workspace);
    expect(scoped.filesystem.writeAllowRoots).not.toContain(workspace);
    expect(scoped.filesystem.writeAllowRoots).toContain(scratch);
    // Audited runtime requirements (toolchain caches) stay writable, but the
    // workspace itself opens only inside the scope.
    expect(
      scoped.filesystem.writeAllowRoots.filter(
        (allowed) =>
          (allowed === workspace ||
            allowed.startsWith(`${workspace}${path.sep}`)) &&
          allowed !== scopeDirectory &&
          !allowed.startsWith(`${scopeDirectory}${path.sep}`),
      ),
    ).toEqual([]);
    expect(scoped.filesystem.writeAllowRoots).toContain(scopeDirectory);
    expect(scoped.filesystem.scopeRoots).toContain(scopeDirectory);
    // The scoped spec is still a valid run.
    expect(execSpecOf({ spec: scoped }).filesystem.writeAllowRoots).toEqual(
      scoped.filesystem.writeAllowRoots,
    );
  });

  it("gives a runtime requirement its Mach services and user-temp files", () => {
    const spec = activeSpec({ profile: "xcode-session" });
    const definition = runtimeRequirementDefinition({ name: xcode });

    expect(spec.allowMachLookup).toEqual(definition.sandboxMachServices);
    for (const pattern of definition.sandboxUserTemporaryFilePatterns ?? []) {
      expect(spec.filesystem.writeAllowRoots).toContain(
        path.join(userTemporary, pattern),
      );
      expect(spec.filesystem.writeAllowRoots).toContain(
        path.join(userTemporaryAlias, pattern),
      );
    }
    expect(spec.filesystem.writeAllowRoots).toContain(scratch);
    expect(execSpecOf({ spec }).allowMachLookup).toEqual(
      definition.sandboxMachServices,
    );
  });

  it("has no Mach services when no requirement selects one", () => {
    expect(activeSpec({ profile: "builtin:default" }).allowMachLookup).toEqual(
      [],
    );
  });

  it("reports a profile without a sandbox and resolves no directory", () => {
    const resolvedProfile = profiles.unsandboxed;
    const result = translateSessionSandbox({
      profile: "unsandboxed",
      resolvedProfile,
      startupCwd: workspace,
      home: runtime.home,
      guardPaths: runtime.guardPaths,
      subagentScopes: [{ pattern: scopePattern, decision: "allow" }],
      resolveScratchDirectory: () => {
        throw new Error("resolved the scratch directory");
      },
      resolveUserTemporaryDirectory: () => {
        throw new Error("resolved the user temp directory");
      },
    });

    expect(result).toEqual({ kind: "none" });
  });

  it("names equal inputs with equal keys and different scopes with different keys", () => {
    const key = ({
      subagentScopes,
    }: {
      readonly subagentScopes?: Parameters<
        typeof translate
      >[0]["subagentScopes"];
    }) => {
      const result = translate({ profile: "builtin:default", subagentScopes });
      if (result.kind !== "translated") throw new Error("expected a sandbox");
      return result.cacheKey;
    };
    const scope = [{ pattern: scopePattern, decision: "allow" as const }];

    expect(key({ subagentScopes: scope })).toBe(
      key({ subagentScopes: [...scope] }),
    );
    expect(key({ subagentScopes: scope })).not.toBe(
      key({ subagentScopes: undefined }),
    );
  });

  describe.each(Object.keys(floorProfileWrites))(
    "the Guard-path floor under %s",
    (profile) => {
      it("denies writes to every Guard path and its canonical form, whatever the profile allows", () => {
        const { writeDenyRoots } = activeSpec({ profile }).filesystem;

        for (const guardPath of runtime.guardPaths) {
          expect(writeDenyRoots).toContain(guardPath);
          expect(writeDenyRoots).toContain(
            canonicalPath({ filePath: guardPath }),
          );
        }
      });

      it("keeps the floor under a subagent scope that covers the Guard path", () => {
        const { writeDenyRoots } = activeSpec({
          profile,
          subagentScopes: [{ pattern: os.homedir(), decision: "allow" }],
        }).filesystem;

        for (const guardPath of runtime.guardPaths)
          expect(writeDenyRoots).toContain(guardPath);
      });
    },
  );

  describe("the Guard-path floor for kernel reads", () => {
    const everyRoot = runtime.guardPaths.flatMap((guardPath) => [
      guardPath,
      canonicalPath({ filePath: guardPath }),
    ]);

    it("denies reads of every Guard root and its canonical form to a profile that waives and self-declares the denies", () => {
      const { readDenyRoots } = activeSpec({
        profile: waivedFloorProfile,
      }).filesystem;

      for (const guardRoot of everyRoot)
        expect(readDenyRoots).toContain(guardRoot);
    });

    it.each(Object.entries(reachingReadAllows))(
      "skips and reports the protected read allow '%s' that can reach a Guard root",
      (name, pattern) => {
        const profile = readAllowProfileName({ name });
        const { readAllowRoots, readDenyRoots } = activeSpec({
          profile,
        }).filesystem;

        // The profile's only protected allow is the skipped one.
        expect(readAllowRoots).toEqual([]);
        expect(untranslatedAllowPatterns({ profile })).toContain(pattern);
        for (const guardRoot of everyRoot)
          expect(readDenyRoots).toContain(guardRoot);
      },
    );

    it("keeps a literal read allow above a Guard root, whose nested deny SRT re-emits", () => {
      // sbplOracle.test.ts, "literal read deny nested in a literal read
      // allow": the oracle shows the deny holds under the allow.
      const ancestor = readAllowProfiles.literalAncestor;
      const profile = readAllowProfileName({ name: "literalAncestor" });
      const { readAllowRoots, readDenyRoots } = activeSpec({
        profile,
      }).filesystem;

      expect(readAllowRoots).toContain(ancestor);
      expect(untranslatedAllowPatterns({ profile })).not.toContain(ancestor);
      for (const guardRoot of everyRoot)
        expect(readDenyRoots).toContain(guardRoot);
    });

    describe.each([
      ["the workspace", workspace],
      ["home", runtime.home],
      ["/", path.sep],
    ])("a shipped profile started in %s", (_label, startupCwd) => {
      it.each(Object.keys(builtinPolicyConfig({ runtime }).profiles))(
        "%s stays available and keeps the floor",
        (profile) => {
          const spec = activeSpec({ profile, startupCwd });

          for (const guardRoot of everyRoot)
            expect(spec.filesystem.readDenyRoots).toContain(guardRoot);
        },
      );
    });

    it("drops and reports the shipped .env.* read allows when started in home", () => {
      const profile = "builtin:default";
      const shipped = defaultProtectedPathRules({ runtime }).filter(
        ({ decision, pattern }) =>
          decision === "allow" && pattern.includes(".env."),
      );
      expect(shipped).not.toHaveLength(0);

      const dropped = untranslatedAllowPatterns({
        profile,
        startupCwd: runtime.home,
      });
      for (const { pattern } of shipped) expect(dropped).toContain(pattern);
      expect(
        untranslatedAllowPatterns({ profile, startupCwd: workspace }),
      ).toEqual([]);
    });
  });

  it.each(Object.entries(credentialReadAllows))(
    "skips and reports the protected read allow '%s' that can match Pi's credentials",
    (name, pattern) => {
      const profile = credentialAllowProfileName({ name });

      const { readDenyRoots } = activeSpec({ profile }).filesystem;

      expect(untranslatedAllowPatterns({ profile })).toContain(pattern);
      expect(readDenyRoots).toContain(agentCredentials);
    },
  );

  it("skips a read allow whose '?' stands for a character that folds to several", () => {
    expect(
      untranslatedAllowPatterns({ profile: expandingAllowProfile }),
    ).toContain(expandingReadAllow);
  });

  it("denies reads and writes of a reported agent directory's credentials to a profile that waives them", () => {
    const { readDenyRoots, writeDenyRoots } = activeSpec({
      profile: waivedCredentialProfile,
    }).filesystem;

    expect(readDenyRoots).toContain(reportedCredentials);
    expect(writeDenyRoots).toContain(reportedCredentials);
  });

  it("reports the ignored waiver of a reported agent directory's credentials", () => {
    const result = translate({ profile: waivedCredentialProfile });
    if (result.kind !== "translated") throw new Error("expected a sandbox");
    const { noKernelMeaning, waivedRestrictions } = result.translation.report;

    expect(noKernelMeaning.map(({ pattern }) => pattern)).toContain(
      reportedCredentials,
    );
    expect(waivedRestrictions).toEqual([]);
  });

  it("names different Guard paths with different keys", () => {
    const key = ({
      guardPaths,
    }: {
      readonly guardPaths: typeof runtime.guardPaths;
    }) => {
      const result = translate({ profile: "builtin:default", guardPaths });
      if (result.kind !== "translated") throw new Error("expected a sandbox");
      return result.cacheKey;
    };

    expect(key({ guardPaths: runtime.guardPaths })).not.toBe(
      key({ guardPaths: [path.join(root, "other-guard")] }),
    );
  });

  describe("the user-temp exception for a subagent scope", () => {
    const scope = [{ pattern: scopePattern, decision: "allow" as const }];

    it.each(parentTempDecisions)(
      "reopens the user temp root and keeps the parent's %s on a path inside it",
      (decision) => {
        const scoped = activeSpec({
          profile: parentTempProfile({ decision }),
          subagentScopes: scope,
        });

        // The scope sits outside the parent's rule, so scoped translation
        // clips it; only the post-translation retention can restore it.
        expect(scoped.filesystem.scopeRoots).toContain(scopeDirectory);
        expect(scoped.filesystem.scopeRoots).not.toContain(userTemporary);
        expect(scoped.filesystem.writeAllowRoots).toContain(userTemporary);
        expect(scoped.filesystem.writeAllowRoots).toContain(userTemporaryAlias);
        expect(scoped.filesystem.writeDenyRoots).toContain(temporarySecret);
      },
    );

    it("adds no user-temp root and no parent deny when the parent denies the temp root", () => {
      const scoped = activeSpec({
        profile: deniedTemporaryProfile,
        subagentScopes: scope,
      });

      expect(scoped.filesystem.writeAllowRoots).not.toContain(userTemporary);
      expect(scoped.filesystem.writeAllowRoots).not.toContain(
        userTemporaryAlias,
      );
      // Only the Guard-path floor: no parent deny was re-added.
      expect(scoped.filesystem.writeDenyRoots).toEqual(
        [
          ...new Set(
            runtime.guardPaths.flatMap((guardPath) => [
              guardPath,
              canonicalPath({ filePath: guardPath }),
            ]),
          ),
        ].sort(),
      );
    });

    // A scope on the workspace keeps its protected-path secret globs in the
    // scoped translation, and the retention re-adds them from the parent.
    // `execSpecFor` refuses repeated roots. This case runs no `sandbox-exec`,
    // so it avoids the macOS-only oracle; it has not been run on Linux.
    it("gives execSpecFor a spec without repeated roots when the scope is the workspace", () => {
      const scoped = activeSpec({
        profile: parentTempProfile({ decision: "deny" }),
        subagentScopes: [{ pattern: ".", decision: "allow" }],
      });
      const secretGlob = path.join(workspace, "**", "*.key");

      const { writeDenyRoots } = execSpecOf({ spec: scoped }).filesystem;

      expect(writeDenyRoots).toContain(secretGlob);
      expect(writeDenyRoots).toContain(temporarySecret);
      expect(writeDenyRoots).toEqual([...new Set(writeDenyRoots)]);
    });
  });
});
