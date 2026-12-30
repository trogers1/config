import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  applyGuardFloor,
  decideBash,
  decidePath,
  emptyPathPolicyState,
  loadPathPolicies,
  parseRuntimeInputs,
} from "../modules/core.lib";
import {
  defaultStateRoot,
  guardLayoutFor,
  guardProtectedPaths,
} from "../modules/guardLayout";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import {
  builtinProfileNames,
  type BuiltinProfileName,
} from "../modules/policyHelpers";
import { translatePolicy } from "../modules/core.lib";
import { runtimeInputsKey } from "../modules/runtimeInputs";

// Phase 4 step 12 and D5: the daemon's state tree is a Guard path, a runtime
// input the catalog turns into protected-path rules. These tests decide
// through the core's public decision functions under every built-in profile,
// and translate each profile's policy to the sandbox spec it would run under.
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/** The built-ins that write nowhere in the workspace. */
const readOnlyProfiles = [
  "builtin:read-only",
  "builtin:reviewer",
] as const satisfies readonly BuiltinProfileName[];
/**
 * The built-ins that write only some workspace paths (tests, notes). They
 * deny an arbitrary file, but the sandbox opens the whole workspace root and
 * leaves the narrower rule to the policy, so the state-root deny matters.
 */
const limitedWriteProfiles = [
  "builtin:tests-only",
  "builtin:scribe-only",
] as const satisfies readonly BuiltinProfileName[];
const nonWritingProfiles: readonly BuiltinProfileName[] = [
  ...readOnlyProfiles,
  ...limitedWriteProfiles,
];
/** Every other built-in writes an arbitrary workspace file. */
const writingProfiles = builtinProfileNames.filter(
  (name) => !nonWritingProfiles.includes(name),
);
/** The profiles whose sandbox opens the workspace root for writing. */
const workspaceOpeningProfiles = [...writingProfiles, ...limitedWriteProfiles];

/** A built-in profile's policy for `runtime`, loaded as a session sees it. */
function policyFor({
  runtime,
  profileName,
  startupCwd,
  home,
}: {
  readonly runtime: ReturnType<typeof parseRuntimeInputs>;
  readonly profileName: BuiltinProfileName;
  readonly startupCwd: string;
  readonly home: string;
}) {
  const { policy } = builtinPolicyConfig({ runtime }).profiles[profileName];
  const pathState = loadPathPolicies({
    previous: emptyPathPolicyState(),
    policies: [policy],
    scopeRules: [],
    startupCwd,
    home,
    guardPaths: runtime.guardPaths,
  });
  return { policy, pathState };
}

/**
 * A user whose Guard state tree exists on disk, with a session in a
 * workspace. The tree is under the home directory, as installed, unless
 * `stateRootIn` places it elsewhere.
 */
function sessionWithGuardTree({
  stateRootIn = ({ home }) => home,
}: {
  readonly stateRootIn?: (places: {
    readonly home: string;
    readonly sessionRoot: string;
  }) => string;
} = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-paths-")),
  );
  roots.push(root);
  const home = path.join(root, "home");
  const sessionRoot = path.join(root, "workspace");
  const stateRoot = defaultStateRoot({
    home: stateRootIn({ home, sessionRoot }),
  });
  const layout = guardLayoutFor({ stateRoot });
  for (const directory of [
    layout.runDirectory,
    layout.storeDirectory,
    layout.stateDirectory,
    layout.auditDirectory,
  ])
    fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(sessionRoot, { recursive: true });
  const runtime = parseRuntimeInputs({
    unverifiedInputs: {
      home,
      agentDir: path.join(root, "agent"),
      sessionRoot,
      guardPaths: guardProtectedPaths({ stateRoot }),
    },
  });
  return { runtime, layout, sessionRoot, home, stateRoot };
}

const session = sessionWithGuardTree();
const { defaultProfile } = builtinPolicyConfig({ runtime: session.runtime });

/** What the daemon's files are called, derived from the layout. */
const guardFiles = {
  "state file": path.join(session.layout.stateDirectory, "x.json"),
  "store manifest": session.layout.storeManifest,
  "profile store": session.layout.profilesFile,
  "audit segment": path.join(session.layout.auditDirectory, "audit-0.jsonl"),
  "request socket": session.layout.requestSocket,
  "admin socket": session.layout.adminSocket,
  "daemon config": session.layout.daemonConfig,
} as const;

describe.each(builtinProfileNames)(
  "Guard's state tree under built-in %s",
  (profileName) => {
    const { policy, pathState } = policyFor({
      runtime: session.runtime,
      profileName,
      startupCwd: session.sessionRoot,
      home: session.home,
    });
    describe.each(Object.entries(guardFiles))("%s", (_label, file) => {
      it.each(["read", "write"] as const)("denies a %s", (context) => {
        expect(
          decidePath({
            pathState,
            policy,
            context,
            path: file,
            startupCwd: session.sessionRoot,
          }).decision,
        ).toBe("deny");
      });

      it.each([
        ["a redirection into it", `printf x > '${file}'`],
        ["a read of it", `cat '${file}'`],
      ])("denies Bash: %s", (_what, command) => {
        expect(
          decideBash({
            pathState,
            command,
            startupCwd: session.sessionRoot,
            cwd: session.sessionRoot,
            activePolicy: policy,
            implicitAskDecision: "ask",
          }).resolution.kind,
        ).toBe("deny");
      });
    });

    // A read, because read-only profiles deny every workspace write.
    it("still allows a workspace read, so the denial is the Guard path's", () => {
      expect(
        decidePath({
          pathState,
          policy,
          context: "read",
          path: path.join(session.sessionRoot, "notes.txt"),
          startupCwd: session.sessionRoot,
        }).decision,
      ).toBe("allow");
    });
  },
);

/** Whether a profile's policy lets a session write in its workspace. */
function allowsWorkspaceWrite({
  profileName,
}: {
  readonly profileName: BuiltinProfileName;
}): boolean {
  const { policy, pathState } = policyFor({
    runtime: session.runtime,
    profileName,
    startupCwd: session.sessionRoot,
    home: session.home,
  });
  return (
    decidePath({
      pathState,
      policy,
      context: "write",
      path: path.join(session.sessionRoot, "notes.txt"),
      startupCwd: session.sessionRoot,
    }).decision === "allow"
  );
}

/**
 * The sandbox filesystem a profile gets when the daemon's state tree is
 * inside the workspace, as a dev daemon's is.
 */
function sandboxWithStateRootInWorkspace({
  profileName,
}: {
  readonly profileName: BuiltinProfileName;
}) {
  const inWorkspace = sessionWithGuardTree({
    stateRootIn: ({ sessionRoot }) => sessionRoot,
  });
  const translated = translatePolicy({
    policy: policyFor({
      runtime: inWorkspace.runtime,
      profileName,
      startupCwd: inWorkspace.sessionRoot,
      home: inWorkspace.home,
    }).policy,
    profileName,
    workingDirectory: inWorkspace.sessionRoot,
    home: inWorkspace.home,
    guardPaths: inWorkspace.runtime.guardPaths,
  });
  if (translated.kind !== "active") throw new Error(translated.reason);
  return { filesystem: translated.spec.filesystem, inWorkspace };
}

describe("the built-in profiles' workspace writes", () => {
  it.each(writingProfiles)("%s allows a workspace write", (profileName) => {
    expect(allowsWorkspaceWrite({ profileName })).toBe(true);
  });

  it.each(nonWritingProfiles)("%s denies a workspace write", (profileName) => {
    expect(allowsWorkspaceWrite({ profileName })).toBe(false);
  });

  it("writes in the workspace under the default profile", () => {
    expect(writingProfiles).toContain(defaultProfile);
  });
});

// The kernel already denies writes outside the opened roots; the deny matters
// where a root opens over the tree, as a dev daemon's tree inside the
// workspace does.
describe.each(workspaceOpeningProfiles)(
  "the sandbox under workspace-opening built-in %s",
  (profileName) => {
    it("opens the workspace and lists a state root inside it as write-deny", () => {
      const { filesystem, inWorkspace } = sandboxWithStateRootInWorkspace({
        profileName,
      });
      expect(filesystem.writeAllowRoots).toContain(inWorkspace.sessionRoot);
      expect(filesystem.writeDenyRoots).toContain(inWorkspace.stateRoot);
    });
  },
);

describe.each(readOnlyProfiles)(
  "the sandbox under read-only built-in %s",
  (profileName) => {
    it("does not open the workspace for writing", () => {
      const { filesystem, inWorkspace } = sandboxWithStateRootInWorkspace({
        profileName,
      });
      expect(filesystem.writeAllowRoots).not.toContain(inWorkspace.sessionRoot);
    });
  },
);

describe("Guard paths as a catalog input", () => {
  it("keys the catalog by them: inputs differing only in guardPaths are two catalogs", () => {
    const otherGuardPaths: [string] = [path.join(session.home, "OtherGuard")];
    const other = { ...session.runtime, guardPaths: otherGuardPaths };
    expect(runtimeInputsKey({ runtime: other })).not.toBe(
      runtimeInputsKey({ runtime: session.runtime }),
    );
    const catalog = builtinPolicyConfig({ runtime: session.runtime });
    const otherCatalog = builtinPolicyConfig({ runtime: other });
    expect(otherCatalog).not.toBe(catalog);
    const { policy: otherPolicy, pathState } = policyFor({
      runtime: other,
      profileName: defaultProfile,
      startupCwd: session.sessionRoot,
      home: session.home,
    });
    expect(
      decidePath({
        pathState,
        policy: otherPolicy,
        context: "write",
        path: path.join(other.guardPaths[0], "state", "x.json"),
        startupCwd: session.sessionRoot,
      }).decision,
    ).toBe("deny");
  });

  it("refuses inputs with no Guard paths", () => {
    expect(() =>
      parseRuntimeInputs({
        unverifiedInputs: { ...session.runtime, guardPaths: [] },
      }),
    ).toThrow();
  });

  it.each(builtinProfileNames)(
    "leaves the %s protected rules as they are, with no duplicate rule",
    (profileName) => {
      const { protectedPathRules = [] } = builtinPolicyConfig({
        runtime: session.runtime,
      }).profiles[profileName].policy;

      const floored = applyGuardFloor({
        runtime: session.runtime,
        rules: protectedPathRules,
      });

      expect(floored.rules).toEqual(protectedPathRules);
      expect(floored.dropped).toEqual([]);
      const keys = floored.rules.map(
        ({ pattern, decision }) => `${decision} ${pattern}`,
      );
      expect(new Set(keys).size).toBe(keys.length);
    },
  );
});
