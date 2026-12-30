/**
 * Oracle for `guard-sbpl` (D32): for every spec in the corpus, the profile
 * `guard-exec` compiles must equal the profile sandbox-runtime 0.0.71
 * generates for the same policy through pi-guard's real backend
 * (`toRuntimeConfig`, `SandboxManager.initialize`, `wrapWithSandbox`).
 *
 * The corpus comes from the real translation entry point (`resolveSandbox`
 * over the built-in profiles, scoped and unscoped, plus custom profiles that
 * select runtime requirements and Apple Events), and from hand-built
 * `SandboxSpec` edge cases that policy cannot easily produce. Each spec is
 * fed to both sides unchanged. sandbox-runtime runs from the session root,
 * as it does inside Pi, so its mandatory denies are anchored there; the
 * `ExecSpec` carries that root, and one entry runs from a cwd below it.
 *
 * The log tag: each run wraps with a fresh `commandId`, as pi-guard's
 * backend does. sandbox-runtime's tag (`CMD64_<base64 of the id>_END_`
 * plus its per-process suffix) must encode that id, and the `ExecSpec`
 * carries the same tag, so the profiles compare with the tag in place.
 *
 * Normalization, and nothing else:
 * - In network `deny` mode, the three lines opening loopback to
 *   sandbox-runtime's proxy on its ephemeral port (`localhost:<port>`).
 *   That proxy refuses every host; guard-exec runs no proxy and emits no such
 *   lines. The test removes exactly those lines, using the port the running
 *   proxy reports, and asserts they were present.
 * No whitespace normalization is applied: the profiles match byte for byte.
 *
 * The environment: the spec's overlay (`execEnvironment`) must equal the
 * variables sandbox-runtime's wrapper sets through `env`, apart from its
 * proxy variables in network `deny` mode, which point at that same proxy.
 * Each entry wraps with its own inherited `JAVA_TOOL_OPTIONS` (or none) in
 * `process.env`, and the core is handed the same value as data, since
 * sandbox-runtime appends its flag to the inherited value.
 *
 * The home: sandbox-runtime joins its default write paths onto
 * `os.homedir()`. Each run's `ExecSpec` carries the home sandbox-runtime
 * wraps under: this process's, or an entry's own, set as `HOME` while it
 * wraps.
 *
 * Runs outside any agent sandbox: sandbox-runtime's proxy listens on
 * loopback, and cargo builds into the package.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execSpecFor, type ExecSpec } from "../modules/core.lib";
import { defaultStateRoot, guardProtectedPaths } from "../modules/guardLayout";
import { nativeRoot } from "../modules/nativeArtifacts";
import type { ResolvedProfile } from "../modules/policyHelpers";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import { loadProfileConfigSource } from "../modules/profileConfig";
import { parseRuntimeInputs } from "../modules/runtimeInputs";
import { translateSessionSandbox, type SandboxSpec } from "../modules/core.lib";
import {
  getSandboxBackend,
  resolveSandbox,
  setSandboxBackendForTesting,
} from "../modules/sandbox.lib";

const guardExecBinary = path.join(nativeRoot, "target/debug/guard-exec");
const sandboxExec = "/usr/bin/sandbox-exec";
const oracleCommand = "true";
const shell = "/bin/bash";
/** A tag for specs that are compiled without a sandbox-runtime run. */
const standaloneLogTag = `CMD64_${Buffer.from("pi-guard-oracle").toString("base64")}_END_`;
const oracleUserTemporary = "/private/var/folders/zz/oracle/T";
const oracleUserTemporarySecret = path.join(oracleUserTemporary, "secret");
const scopedToSessionRoot = [{ pattern: ".", decision: "allow" as const }];

type CorpusEntry = {
  name: string;
  spec: SandboxSpec;
  /** The session's own `JAVA_TOOL_OPTIONS`; unset when absent. */
  inheritedJavaToolOptions?: string;
  /** The session user's home, when it is not this process's. */
  home?: string;
};

/**
 * The session's scratch directory, which translation creates and hands
 * sandbox-runtime as `CLAUDE_CODE_TMPDIR`.
 */
function scratchDirectory(): string {
  const directory = process.env.CLAUDE_CODE_TMPDIR;
  if (directory === undefined)
    throw new Error("translation did not set CLAUDE_CODE_TMPDIR");
  return directory;
}

/**
 * The core's `ExecSpec` for the oracle command under `spec`, run from the
 * spec's cwd in this session.
 */
function oracleExecSpec({
  spec,
  logTag,
  inheritedJavaToolOptions,
  home = runtime.home,
}: {
  spec: SandboxSpec;
  logTag: string;
  inheritedJavaToolOptions: string | undefined;
  home?: string;
}) {
  return execSpecFor({
    policy: spec,
    argv: [shell, "-c", oracleCommand],
    cwd: spec.filesystem.startupCwd,
    sessionRoot: runtime.sessionRoot,
    home,
    logTag,
    scratchDirectory: scratchDirectory(),
    inheritedJavaToolOptions,
  });
}

const temporaryRoots: string[] = [];
afterAll(() => {
  for (const root of temporaryRoots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

/**
 * A workspace under the unresolved `/var/folders/...` temp path, with the
 * directories the mandatory denies name, a symlinked write root, a symlinked
 * working directory, and a directory whose name needs escaping.
 */
function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sbpl-oracle-"));
  temporaryRoots.push(root);
  const workspace = path.join(root, "workspace");
  for (const directory of [".git/hooks", ".vscode", "src"])
    fs.mkdirSync(path.join(workspace, directory), { recursive: true });
  const target = path.join(root, "real-target");
  fs.mkdirSync(target);
  const linkedTarget = path.join(root, "linked-target");
  fs.symlinkSync(target, linkedTarget);
  const linkedWorkspace = path.join(root, "linked-workspace");
  fs.symlinkSync(workspace, linkedWorkspace);
  const oddName = path.join(root, `odd 'name" ✓`);
  fs.mkdirSync(oddName);
  return { root, workspace, linkedTarget, linkedWorkspace, oddName };
}

const fixture = createFixture();
const runtime = parseRuntimeInputs({
  unverifiedInputs: {
    home: os.homedir(),
    agentDir: path.join(os.homedir(), ".pi", "agent"),
    sessionRoot: fixture.workspace,
    guardPaths: guardProtectedPaths({
      stateRoot: defaultStateRoot({ home: os.homedir() }),
    }),
  },
});

/** Custom profiles for what the built-ins never select. */
const customProfiles = loadProfileConfigSource({
  runtimeInputs: runtime,
  configPath: path.join(fixture.root, "profiles.json"),
  source: JSON.stringify({
    defaultProfile: "edge-xcode",
    profiles: {
      "edge-xcode": {
        description: "Runtime requirements: Mach services and user temp",
        extends: ["builtin:default", "ruleset:xcode-development"],
        sandbox: { network: "deny", allowLocalBinding: false },
      },
      "edge-user-temp": {
        description: "A parent deny inside the user temp dir a scope reopens",
        extends: ["builtin:default"],
        writePaths: [
          { pattern: "/var/folders/**", decision: "allow" },
          { pattern: oracleUserTemporarySecret, decision: "deny" },
        ],
      },
      "edge-apple-events": {
        description: "Apple Events, network, and awkward write roots",
        extends: ["builtin:default"],
        sandbox: {
          network: "allow",
          allowAppleEvents: true,
          extraWritePaths: [
            fixture.linkedTarget,
            fixture.oddName,
            path.join(fixture.root, "missing", "**"),
          ],
          extraDenyReadPaths: ["/"],
        },
      },
    },
  }),
}).profiles;

/** Translate through the real entry point, capturing the prepared spec. */
async function translated({
  profile,
  resolvedProfile,
  startupCwd,
  subagentScopes,
}: {
  profile: string;
  resolvedProfile: ResolvedProfile;
  startupCwd: string;
  subagentScopes: typeof scopedToSessionRoot | [];
}): Promise<SandboxSpec> {
  // The real backend would initialize sandbox-runtime here; the oracle does
  // that itself below, so translation only records the spec it would get.
  const prepared: SandboxSpec[] = [];
  setSandboxBackendForTesting({
    probe: () => Promise.resolve({ supported: true }),
    prepare: (spec) => {
      prepared.push(spec);
      return Promise.resolve({
        backend: "fake",
        report: {
          uncoveredRestrictions: [],
          waivedRestrictions: [],
          untranslatedAllows: [],
          noKernelMeaning: [],
        },
        operations: {
          exec: () => Promise.reject(new Error("translation only")),
        },
        denialSignatures: [],
      });
    },
    dispose: () => Promise.resolve(),
  });
  try {
    const resolution = await resolveSandbox({
      profile,
      resolvedProfile,
      startupCwd,
      home: runtime.home,
      guardPaths: runtime.guardPaths,
      subagentScopes,
    });
    if (resolution.kind !== "active")
      throw new Error(
        `${profile} did not translate to an active sandbox: ${resolution.kind === "unavailable" ? resolution.reason : resolution.kind}`,
      );
    const [spec] = prepared;
    if (!spec) throw new Error(`${profile} prepared no sandbox spec`);
    return spec;
  } finally {
    setSandboxBackendForTesting(undefined);
  }
}

const profiles = {
  ...builtinPolicyConfig({ runtime }).profiles,
  ...customProfiles,
};

const translatedCorpus: CorpusEntry[] = [];
for (const [profile, resolvedProfile] of Object.entries(profiles)) {
  if (typeof resolvedProfile.policy.sandbox !== "object") continue;
  for (const subagentScopes of [[], scopedToSessionRoot] as const) {
    translatedCorpus.push({
      name: `${profile}${subagentScopes.length ? " (subagent scope)" : ""}`,
      spec: await translated({
        profile,
        resolvedProfile,
        startupCwd: fixture.workspace,
        subagentScopes: [...subagentScopes],
      }),
    });
  }
}
translatedCorpus.push({
  name: "builtin:default from a symlinked working directory",
  spec: await translated({
    profile: "builtin:default",
    resolvedProfile: profiles["builtin:default"],
    startupCwd: fixture.linkedWorkspace,
    subagentScopes: [],
  }),
});

/**
 * The daemon's path: the core's `translateSessionSandbox` called directly,
 * with the directories it resolves lazily handed in as data. The spec reaches
 * both sides unchanged, as every other entry's does.
 */
function coreEntry({
  name,
  profile,
  resolvedProfile,
  subagentScopes,
}: {
  name: string;
  profile: string;
  resolvedProfile: ResolvedProfile;
  subagentScopes: typeof scopedToSessionRoot | [];
}): CorpusEntry {
  const session = translateSessionSandbox({
    profile,
    resolvedProfile,
    startupCwd: fixture.workspace,
    home: runtime.home,
    guardPaths: runtime.guardPaths,
    subagentScopes,
    resolveScratchDirectory: scratchDirectory,
    resolveUserTemporaryDirectory: () => oracleUserTemporary,
  });
  if (session.kind !== "translated" || session.translation.kind !== "active")
    throw new Error(`${profile} did not translate to an active sandbox`);
  return { name, spec: session.translation.spec };
}

const coreCorpus: CorpusEntry[] = [
  coreEntry({
    name: "core: builtin:default",
    profile: "builtin:default",
    resolvedProfile: profiles["builtin:default"],
    subagentScopes: [],
  }),
  coreEntry({
    name: "core: builtin:default (subagent scope)",
    profile: "builtin:default",
    resolvedProfile: profiles["builtin:default"],
    subagentScopes: scopedToSessionRoot,
  }),
  coreEntry({
    name: "core: edge-user-temp (subagent scope)",
    profile: "edge-user-temp",
    resolvedProfile: customProfiles["edge-user-temp"],
    subagentScopes: scopedToSessionRoot,
  }),
  coreEntry({
    name: "core: edge-xcode (runtime requirement)",
    profile: "edge-xcode",
    resolvedProfile: customProfiles["edge-xcode"],
    subagentScopes: [],
  }),
];

/** A spec with every field empty except those given. */
function edgeSpec({
  name,
  network = "deny",
  allowLocalBinding = false,
  allowAppleEvents = false,
  allowMachLookup = [],
  filesystem = {},
  inheritedJavaToolOptions,
  home,
}: {
  name: string;
  network?: SandboxSpec["network"];
  allowLocalBinding?: boolean;
  allowAppleEvents?: boolean;
  allowMachLookup?: string[];
  filesystem?: Partial<SandboxSpec["filesystem"]>;
  inheritedJavaToolOptions?: string;
  home?: string;
}): CorpusEntry {
  return {
    name,
    inheritedJavaToolOptions,
    home,
    spec: {
      profile: name,
      network,
      allowLocalBinding,
      allowAppleEvents,
      allowMachLookup,
      filesystem: {
        startupCwd: fixture.workspace,
        readAllowRoots: [],
        readDenyRoots: [],
        writeAllowRoots: [],
        writeDenyRoots: [],
        scopeRoots: [],
        ...filesystem,
      },
      readRules: [],
      writeRules: [],
    },
  };
}

const src = path.join(fixture.workspace, "src");
const belowSessionRoot = edgeSpec({
  name: "a cwd below the session root",
  filesystem: { startupCwd: src, writeAllowRoots: [fixture.workspace] },
});
const edgeCorpus: CorpusEntry[] = [
  edgeSpec({ name: "empty filesystem, network denied" }),
  edgeSpec({
    name: "a home other than this process's",
    home: path.join(fixture.root, "session-home"),
  }),
  belowSessionRoot,
  edgeSpec({
    name: "local binding with network denied",
    allowLocalBinding: true,
  }),
  edgeSpec({
    name: "local binding with an inherited JAVA_TOOL_OPTIONS",
    allowLocalBinding: true,
    inheritedJavaToolOptions: "-Xmx1g -Dfile.encoding=UTF-8",
  }),
  edgeSpec({
    name: "local binding with an inherited JAVA_TOOL_OPTIONS holding the flag",
    allowLocalBinding: true,
    inheritedJavaToolOptions: "-Djava.net.preferIPv4Stack=true -Xmx1g",
  }),
  edgeSpec({
    name: "local binding with network allowed",
    network: "allow",
    allowLocalBinding: true,
    inheritedJavaToolOptions: "-Xmx1g",
  }),
  edgeSpec({
    name: "Mach services, exact names",
    allowMachLookup: ["com.example.exact", "com.example.other"],
    allowAppleEvents: true,
  }),
  edgeSpec({
    name: "literal read deny nested in a literal read allow",
    filesystem: {
      readDenyRoots: [path.join(src, "secret"), path.join(src, "*.pem")],
      readAllowRoots: [src],
    },
  }),
  edgeSpec({
    name: "globs: trailing /**, unclosed bracket, root static prefix, regex metacharacters",
    filesystem: {
      writeAllowRoots: [
        path.join(fixture.workspace, "**"),
        "/*/pi-sbpl-oracle-nowhere",
      ],
      writeDenyRoots: [
        path.join(fixture.workspace, "a[b"),
        path.join(fixture.workspace, "(x)+{y}|$^.?"),
        path.join(fixture.workspace, "[ab]c", "**", "*"),
      ],
      readDenyRoots: ["/tmp/pi-sbpl-oracle-missing/**"],
    },
  }),
  edgeSpec({
    name: "symlinked and /tmp roots resolve; missing roots keep their spelling",
    filesystem: {
      writeAllowRoots: [
        fixture.linkedTarget,
        "/tmp",
        path.join(fixture.root, "missing", "deeper"),
      ],
      writeDenyRoots: [path.join(fixture.linkedTarget, "**", ".env*")],
    },
  }),
];

/** Split a command line produced by sandbox-runtime's `quote()`. */
function shellWords({ line }: { line: string }): string[] {
  const words: string[] = [];
  let word: string | undefined;
  for (let index = 0; index < line.length;) {
    const character = line.charAt(index);
    if (character === " ") {
      if (word !== undefined) words.push(word);
      word = undefined;
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      const end = line.indexOf(character, index + 1);
      if (end < 0) throw new Error(`unterminated quote in: ${line}`);
      word = (word ?? "") + line.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    word = (word ?? "") + character;
    index += 1;
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** The tag a profile names on its `; LogTag:` line. */
function profileLogTag({ profile }: { profile: string }): string {
  const tag = /^; LogTag: (.+)$/m.exec(profile)?.[1];
  if (!tag) throw new Error(`profile has no LogTag line:\n${profile}`);
  return tag;
}

/** sandbox-runtime's loopback allowances for its own proxy on `port`. */
function proxyLines({ port }: { port: number }): string[] {
  const address = `"localhost:${port}"`;
  return [
    `(allow network-bind (local ip ${address}))`,
    `(allow network-inbound (local ip ${address}))`,
    `(allow network-outbound (remote ip ${address}))`,
  ];
}

/** Set or unset one `process.env` variable. */
function setEnvironmentVariable({
  name,
  value,
}: {
  name: string;
  value: string | undefined;
}): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * Wrap as pi-guard's backend does, with the run's `commandId`, while
 * `JAVA_TOOL_OPTIONS` is `inheritedJavaToolOptions` (unset when absent) and
 * `HOME` is `home`, restoring both afterwards.
 */
async function wrapWithInheritedJavaOptions({
  commandId,
  inheritedJavaToolOptions,
  home,
}: {
  commandId: string;
  inheritedJavaToolOptions: string | undefined;
  home: string;
}): Promise<string> {
  const values = { JAVA_TOOL_OPTIONS: inheritedJavaToolOptions, HOME: home };
  const previous = Object.fromEntries(
    Object.keys(values).map((name) => [name, process.env[name]]),
  );
  for (const [name, value] of Object.entries(values))
    setEnvironmentVariable({ name, value });
  try {
    return await SandboxManager.wrapWithSandbox(
      oracleCommand,
      undefined,
      undefined,
      undefined,
      { commandId, commandText: oracleCommand },
    );
  } finally {
    for (const [name, value] of Object.entries(previous))
      setEnvironmentVariable({ name, value });
  }
}

/**
 * The `env NAME=value ...` assignments before `sandbox-exec`, without the
 * proxy variables: each of those mentions a proxy in its name or value
 * (`GIT_CONFIG_PARAMETERS` sets git's proxy auth method), or points at the
 * proxy's port (`GIT_SSH_COMMAND`, `RSYNC_PROXY`).
 */
function wrapperEnvironment({
  words,
  proxyPort,
}: {
  words: string[];
  proxyPort: number | undefined;
}): Record<string, string> {
  expect(words[0]).toBe("env");
  const end = words.indexOf(sandboxExec);
  const assignments = words.slice(1, end).map((word) => {
    const at = word.indexOf("=");
    if (at <= 0) throw new Error(`not an env assignment: ${word}`);
    return [word.slice(0, at), word.slice(at + 1)] as const;
  });
  const isProxyVariable = ([name, value]: readonly [string, string]) => {
    if (proxyPort === undefined) return false;
    const pointsAtProxy = value.includes(`localhost:${proxyPort}`);
    return pointsAtProxy || /proxy/i.test(`${name}=${value}`);
  };
  if (proxyPort !== undefined)
    expect(assignments.filter(isProxyVariable).length).toBeGreaterThan(0);
  return Object.fromEntries(
    assignments.filter((assignment) => !isProxyVariable(assignment)),
  );
}

type RuntimeWrap = {
  profile: string;
  environment: Record<string, string>;
  logTag: string;
};

/**
 * The profile, environment and log tag sandbox-runtime's wrapper produces
 * through pi-guard's real backend for one run.
 */
async function sandboxRuntimeWrap({
  spec,
  inheritedJavaToolOptions,
  home = runtime.home,
}: {
  spec: SandboxSpec;
  inheritedJavaToolOptions: string | undefined;
  home?: string;
}): Promise<RuntimeWrap> {
  const commandId = `pi-guard-${crypto.randomUUID()}`;
  const previous = process.cwd();
  // sandbox-runtime bases its mandatory denies on its own process.cwd(),
  // which inside Pi is the session root.
  process.chdir(runtime.sessionRoot);
  const prepared = await getSandboxBackend().prepare(spec);
  try {
    const line = await wrapWithInheritedJavaOptions({
      commandId,
      inheritedJavaToolOptions,
      home,
    });
    const words = shellWords({ line });
    const at = words.indexOf(sandboxExec);
    expect(words[at + 1]).toBe("-p");
    const profile = words[at + 2];
    if (profile === undefined)
      throw new Error("wrapped command has no profile");
    const logTag = profileLogTag({ profile });
    const encodedId = Buffer.from(commandId).toString("base64");
    expect(logTag.startsWith(`CMD64_${encodedId}_END_`)).toBe(true);
    if (spec.network === "allow")
      return {
        profile,
        environment: wrapperEnvironment({ words, proxyPort: undefined }),
        logTag,
      };
    const port = SandboxManager.getProxyPort();
    if (port === undefined)
      throw new Error("sandbox-runtime proxy not running");
    expect(SandboxManager.getSocksProxyPort()).toBe(port);
    const lines = profile.split("\n");
    const proxy = proxyLines({ port });
    for (const line of proxy)
      expect(lines.filter((candidate) => candidate === line)).toHaveLength(1);
    return {
      profile: lines.filter((line) => !proxy.includes(line)).join("\n"),
      environment: wrapperEnvironment({ words, proxyPort: port }),
      logTag,
    };
  } finally {
    await prepared.dispose?.();
    process.chdir(previous);
  }
}

/** The profile guard-exec compiles for `execSpec`. */
function guardSbplProfile({ execSpec }: { execSpec: ExecSpec }): string {
  const specFile = path.join(
    fixture.root,
    `exec-spec-${crypto.randomUUID()}.json`,
  );
  fs.writeFileSync(specFile, JSON.stringify(execSpec));
  const result = spawnSync(
    guardExecBinary,
    ["--spec-file", specFile, "--print-sbpl"],
    { encoding: "utf8" },
  );
  if (result.status !== 0)
    throw new Error(
      `guard-exec --print-sbpl failed (${result.status}): ${result.stderr}`,
    );
  return result.stdout;
}

beforeAll(() => {
  const build = spawnSync(
    "cargo",
    ["build", "-p", "guard-exec", "--features", "test-spec-file"],
    { cwd: nativeRoot, encoding: "utf8" },
  );
  if (build.status !== 0)
    throw new Error(`cargo build of guard-exec failed: ${build.stderr}`);
}, 300_000);

describe("guard-sbpl matches sandbox-runtime 0.0.71", () => {
  it("covers every built-in profile, scoped and unscoped", () => {
    const sandboxed = Object.entries(builtinPolicyConfig({ runtime }).profiles)
      .filter(([, profile]) => typeof profile.policy.sandbox === "object")
      .map(([name]) => name);
    expect(sandboxed.length).toBeGreaterThan(0);
    for (const name of sandboxed) {
      expect(translatedCorpus.map((entry) => entry.name)).toContain(name);
      expect(translatedCorpus.map((entry) => entry.name)).toContain(
        `${name} (subagent scope)`,
      );
    }
  });

  it("anchors the mandatory denies at the session root, not the cwd", () => {
    const execSpec = oracleExecSpec({
      spec: belowSessionRoot.spec,
      logTag: standaloneLogTag,
      inheritedJavaToolOptions: undefined,
    });
    expect(execSpec.cwd).not.toBe(execSpec.sessionRoot);
    const profile = guardSbplProfile({ execSpec });
    // Anchored at the root as getcwd(3) reports it, as sandbox-runtime is.
    const denied = (directory: string) => {
      const file = path.join(fs.realpathSync.native(directory), ".gitconfig");
      return `(subpath ${JSON.stringify(file)})`;
    };
    expect(profile).toContain(denied(execSpec.sessionRoot));
    expect(profile).not.toContain(denied(execSpec.cwd));
  });

  it.each([...translatedCorpus, ...coreCorpus, ...edgeCorpus])(
    "$name",
    async ({ spec, inheritedJavaToolOptions, home }) => {
      const expected = await sandboxRuntimeWrap({
        spec,
        inheritedJavaToolOptions,
        home,
      });
      const execSpec = oracleExecSpec({
        spec,
        logTag: expected.logTag,
        inheritedJavaToolOptions,
        home,
      });
      // An entry's own home must reach sandbox-runtime's profile, or the
      // comparison would not cover it.
      if (home !== undefined) expect(expected.profile).toContain(home);
      expect(guardSbplProfile({ execSpec })).toBe(expected.profile);
      expect(execSpec.env).toEqual(expected.environment);
    },
  );

  // `enableWeakerNetworkIsolation` is derived from `network` (D32), so the
  // spec cannot carry it; this states the outcome the derivation must give.
  it("opens trustd exactly for the network-allow entries", async () => {
    const entries = [...translatedCorpus, ...coreCorpus, ...edgeCorpus];
    const allowing = entries.filter(({ spec }) => spec.network === "allow");
    const denying = entries.filter(({ spec }) => spec.network !== "allow");
    const [first] = allowing;
    if (first === undefined) throw new Error("no network-allow corpus entry");
    expect(denying.length).toBeGreaterThan(0);
    const { profile } = await sandboxRuntimeWrap({
      spec: first.spec,
      inheritedJavaToolOptions: first.inheritedJavaToolOptions,
      home: first.home,
    });
    const trustdLine = profile
      .split("\n")
      .find(
        (line) =>
          line.startsWith("(allow mach-lookup") &&
          line.includes("com.apple.trustd.agent"),
      );
    if (trustdLine === undefined)
      throw new Error("sandbox-runtime's profile has no trustd line");
    const compiledLines = ({
      spec,
      inheritedJavaToolOptions,
      home,
    }: CorpusEntry) =>
      guardSbplProfile({
        execSpec: oracleExecSpec({
          spec,
          logTag: standaloneLogTag,
          inheritedJavaToolOptions,
          home,
        }),
      }).split("\n");
    for (const entry of allowing)
      expect(compiledLines(entry), entry.name).toContain(trustdLine);
    for (const entry of denying)
      expect(compiledLines(entry), entry.name).not.toContain(trustdLine);
  });
});
