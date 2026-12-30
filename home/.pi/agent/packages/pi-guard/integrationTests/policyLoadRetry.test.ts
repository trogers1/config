import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as CanonicalPathModule from "../modules/canonicalPath";
import {
  parseOrThrow,
  profileConfigFileSchema,
} from "../modules/policyHelpers";
import { createExtensionHarness } from "./support/extensionHarness";

// Guard adopts a profile configuration only once its path rules have
// loaded, so a load that throws is retried on every later call instead of
// leaving a half-loaded policy in force.
//
// Why a test double: no real condition makes that load throw. Every real
// filesystem failure while resolving a rule prefix becomes a
// PathResolutionError, which the load records as an unresolvable rule
// rather than throwing; the session home is validated as absolute when the
// runtime inputs are parsed; and the prefixes the load resolves are always
// absolute. So `canonicalPath` alone is replaced, and only for one rule
// prefix, by a version that throws a non-PathResolutionError error; every
// other path resolves through the real implementation. Unverified here: which
// real defect could make the load throw.
const loadFailure = vi.hoisted(() => {
  /** The error the replaced `canonicalPath` throws for the failing prefix. */
  class InjectedLoadFailure extends Error {
    constructor({ filePath }: { readonly filePath: string }) {
      super(`Injected load failure for ${filePath}`);
      this.name = "InjectedLoadFailure";
    }
  }
  const state: {
    failingPath: string | undefined;
    readonly InjectedLoadFailure: typeof InjectedLoadFailure;
  } = { failingPath: undefined, InjectedLoadFailure };
  return state;
});

vi.mock("../modules/canonicalPath", async (importOriginal) => {
  const actual = await importOriginal<typeof CanonicalPathModule>();
  return {
    ...actual,
    canonicalPath: (
      argument: Parameters<typeof actual.canonicalPath>[0],
    ): ReturnType<typeof actual.canonicalPath> => {
      if (argument.filePath === loadFailure.failingPath)
        throw new loadFailure.InjectedLoadFailure(argument);
      return actual.canonicalPath(argument);
    },
  };
});

let directory: string;
let workspace: string;
let guarded: string;
let configPath: string;

/** The fixture; `allowGuarded` adds the rule whose prefix the load resolves. */
function writeConfig({
  allowGuarded,
}: {
  readonly allowGuarded: boolean;
}): void {
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      parseOrThrow({
        unverifiedData: {
          defaultProfile: "fixture",
          profiles: {
            fixture: {
              description: "Policy-load retry fixture.",
              extends: ["builtin:default"],
              writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
              readPaths: allowGuarded
                ? [{ pattern: `${guarded}/**`, decision: "allow" }]
                : [],
            },
          },
        },
        schema: profileConfigFileSchema,
        message: "Invalid policy-load retry fixture",
      }),
    ),
  );
}

beforeEach(() => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-load-retry-")),
  );
  workspace = path.join(directory, "workspace");
  guarded = path.join(directory, "guarded");
  fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
  fs.mkdirSync(guarded);
  fs.writeFileSync(path.join(guarded, "notes.txt"), "notes\n");
  configPath = path.join(directory, "profiles.jsonc");
  writeConfig({ allowGuarded: false });
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
  vi.stubEnv("PI_SUBAGENT_PROFILE", undefined);
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", undefined);
});

afterEach(() => {
  loadFailure.failingPath = undefined;
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("a policy load that throws", () => {
  it("is not adopted, fails closed, and is retried until it loads", async () => {
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const readGuarded = {
      toolName: "read",
      input: { path: path.join(guarded, "notes.txt") },
    } as const;
    // Before the rule exists, a read outside the workspace asks.
    expect((await harness.observeDecision(readGuarded)).decision).toBe("ask");

    loadFailure.failingPath = guarded;
    writeConfig({ allowGuarded: true });
    // Every call retries the load, which throws out of Guard's tool_call
    // handler. Pi rethrows a handler error (`_beforeToolCall` in
    // agent-session.js), so the tool never runs: each call fails closed.
    // The second throw is the retry itself: had the failed load been
    // adopted, Guard would skip loading and fail on the unloaded prefix.
    for (const attempt of [1, 2])
      await expect(
        harness.callTool(readGuarded),
        `attempt ${attempt}`,
      ).rejects.toBeInstanceOf(loadFailure.InjectedLoadFailure);

    loadFailure.failingPath = undefined;
    // The next call loads the unchanged file and decides by its rule.
    expect((await harness.observeDecision(readGuarded)).decision).toBe("allow");
  });
});
