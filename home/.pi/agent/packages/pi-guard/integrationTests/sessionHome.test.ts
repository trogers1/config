import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardPromptLines } from "../extensions/guard";
import {
  parseOrThrow,
  profileConfigFileSchema,
} from "../modules/policyHelpers";
import type { SandboxSpec } from "../modules/core.lib";
import { setSandboxBackendForTesting } from "../modules/sandbox.lib";
import { createExtensionHarness } from "./support/extensionHarness";
import { recordingSandboxBackend } from "./support/profileUpdateTestSupport";

// `~` expands under the session's home: the HOME Guard loaded with. A later
// change to the process's HOME moves none of what `~` names, through the
// real Pi entry (Taylor's call: the session home stays frozen at load).

const profileNames = {
  fallback: "fallback",
  homeApp: "home-app",
} as const;
/** Paths under a home, each written once as `~/…` in the profile file. */
const underHome = {
  sandboxWrites: "sandbox-writes",
  guidance: "guidance.md",
  app: path.join("projects", "app"),
} as const;
const guidanceIn = {
  session: "Guidance from the session home.",
  later: "Guidance from the later HOME.",
} as const;

let directory: string;
let configPath: string;
let homes: { readonly session: string; readonly later: string };
let preparedSpecs: SandboxSpec[];

/** Write the fixture; `revision` changes the file so Guard re-selects. */
function writeConfig({ revision }: { readonly revision: number }): void {
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      parseOrThrow({
        unverifiedData: {
          defaultProfile: profileNames.fallback,
          profiles: {
            [profileNames.fallback]: {
              description: `Fallback profile, revision ${revision}.`,
              extends: ["builtin:default"],
              sandbox: {
                network: "deny",
                extraWritePaths: [`~/${underHome.sandboxWrites}/**`],
              },
              promptFile: `~/${underHome.guidance}`,
            },
            [profileNames.homeApp]: {
              description: "Selected for the app under the session home.",
              extends: ["builtin:default"],
              directoryGlobs: [`~/${underHome.app}`],
            },
          },
        },
        schema: profileConfigFileSchema,
        message: "Invalid session-home fixture",
      }),
    ),
  );
}

beforeEach(() => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-session-home-")),
  );
  homes = {
    session: path.join(directory, "session-home"),
    later: path.join(directory, "later-home"),
  };
  for (const [home, guidance] of [
    [homes.session, guidanceIn.session],
    [homes.later, guidanceIn.later],
  ] as const) {
    fs.mkdirSync(path.join(home, underHome.app), { recursive: true });
    fs.writeFileSync(path.join(home, underHome.guidance), `${guidance}\n`);
  }
  configPath = path.join(directory, "profiles.jsonc");
  writeConfig({ revision: 1 });
  preparedSpecs = [];
  setSandboxBackendForTesting(
    recordingSandboxBackend({ prepared: preparedSpecs }),
  );
  vi.stubEnv("HOME", homes.session);
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
  vi.stubEnv("PI_SUBAGENT_PROFILE", undefined);
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", undefined);
});

afterEach(() => {
  setSandboxBackendForTesting(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

/** Start Guard in `sessionRoot` under the session home, then move HOME. */
async function startThenMoveHome({
  sessionRoot,
}: {
  readonly sessionRoot: string;
}) {
  vi.spyOn(process, "cwd").mockReturnValue(sessionRoot);
  const harness = createExtensionHarness({
    hasUI: false,
    contextCwd: sessionRoot,
  });
  await harness.start();
  vi.stubEnv("HOME", homes.later);
  return harness;
}

async function guardSection({
  harness,
}: {
  readonly harness: Awaited<ReturnType<typeof startThenMoveHome>>;
}): Promise<string | undefined> {
  return (await harness.beforeAgent()).systemPromptOptions.sections.pi_guard;
}

describe("the session home after HOME changes", () => {
  it("keeps a ~/ sandbox write allow under the session home", async () => {
    const harness = await startThenMoveHome({ sessionRoot: directory });
    await guardSection({ harness });
    const writeAllowRoots = preparedSpecs.at(-1)?.filesystem.writeAllowRoots;
    expect(writeAllowRoots).toContainEqual(
      expect.stringContaining(
        path.join(homes.session, underHome.sandboxWrites),
      ),
    );
    expect(
      writeAllowRoots?.filter((root) => root.startsWith(homes.later)),
    ).toEqual([]);
  });

  it("reads a ~/ prompt file from the session home", async () => {
    const harness = await startThenMoveHome({ sessionRoot: directory });
    const section = await guardSection({ harness });
    expect(section).toContain(guidanceIn.session);
    expect(section).not.toContain(guidanceIn.later);
  });

  // Both re-selection paths: a changed profile file, and a new session.
  async function activeAfterReselection({
    sessionRoot,
  }: {
    readonly sessionRoot: string;
  }): Promise<readonly (string | undefined)[]> {
    const harness = await startThenMoveHome({ sessionRoot });
    writeConfig({ revision: 2 });
    const afterReload = await guardSection({ harness });
    await harness.start({ reason: "new" });
    return [afterReload, await guardSection({ harness })];
  }

  it("still selects a ~/ directory glob's profile under the session home", async () => {
    const sections = await activeAfterReselection({
      sessionRoot: path.join(homes.session, underHome.app),
    });
    for (const section of sections)
      expect(section).toContain(
        guardPromptLines.activeProfile({ profile: profileNames.homeApp }),
      );
  });

  it("does not select a ~/ directory glob's profile under the new HOME", async () => {
    const sections = await activeAfterReselection({
      sessionRoot: path.join(homes.later, underHome.app),
    });
    for (const section of sections)
      expect(section).toContain(
        guardPromptLines.activeProfile({ profile: profileNames.fallback }),
      );
  });
});
