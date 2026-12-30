import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseOrThrow,
  profileConfigFileSchema,
  type Decision,
} from "../modules/policyHelpers";
import { loadProfileConfig } from "../modules/profileConfig";
import { workspaceHarnessConfigFiles } from "../modules/ruleSets.lib/index";
import { createExtensionHarness } from "./support/extensionHarness";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

// P2 (decided 2026-11-11, Taylor): agent writes to workspace harness config
// are profile-dependent; the built-in default profiles ask, and stricter
// built-ins keep their own decision. These rules are best-effort (they match
// the spelling); plans/harness-config-ask-floor.md records the known gaps.

const packageRoot = path.resolve(import.meta.dirname, "..");
/** A workspace file no harness-config rule names, as the control. */
const controlFile = "notes.txt";

const extendedBuiltins = {
  standard: "builtin:default",
  scribe: "builtin:scribe-only",
  testsOnly: "builtin:tests-only",
  implementation: "builtin:implementation-only",
} as const;
type ProfileName = keyof typeof extendedBuiltins;

let directory: string;

function writeConfig({
  defaultProfile,
}: {
  readonly defaultProfile: ProfileName;
}): void {
  const configPath = path.join(directory, "profiles.jsonc");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      parseOrThrow({
        unverifiedData: {
          defaultProfile,
          profiles: Object.fromEntries(
            Object.entries(extendedBuiltins).map(([name, builtin]) => [
              name,
              {
                description: `Extends ${builtin}.`,
                extends: [builtin],
                sandbox: false,
              },
            ]),
          ),
        },
        schema: profileConfigFileSchema,
        message: "Invalid harness-config fixture",
      }),
    ),
  );
  loadProfileConfig({ runtimeInputs: piRuntimeInputs({}), configPath });
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
}

beforeEach(() => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-harness-config-")),
  );
  vi.stubEnv("HOME", directory);
  vi.stubEnv("PI_SUBAGENT_PROFILE", undefined);
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

type Reach = Readonly<Record<"write" | "edit" | "bashTouch", Decision>>;

async function observeWrites({
  profile,
  file,
}: {
  readonly profile: ProfileName;
  readonly file: string;
}): Promise<Reach> {
  writeConfig({ defaultProfile: profile });
  const harness = createExtensionHarness({ confirm: false });
  await harness.start();
  const decide = async (event: Parameters<typeof harness.observeDecision>[0]) =>
    (await harness.observeDecision(event)).decision;
  return {
    write: await decide({
      toolName: "write",
      input: { path: file, content: "{}\n" },
    }),
    edit: await decide({
      toolName: "edit",
      input: { path: file, edits: [{ oldText: "a", newText: "b" }] },
    }),
    // `touch` of a workspace file is otherwise allowed, so this column
    // changes when the harness-config ask is lost.
    bashTouch: await decide({
      toolName: "bash",
      input: { command: `touch '${file}'` },
    }),
  };
}

const asks = { write: "ask", edit: "ask", bashTouch: "ask" } as const;
const allows = { write: "allow", edit: "allow", bashTouch: "allow" } as const;
const denies = { write: "deny", edit: "deny", bashTouch: "deny" } as const;

describe("the built-in default profile asks before harness config writes", () => {
  beforeEach(() => {
    // Guard roots the workspace at process.cwd() when it loads.
    expect(process.cwd()).toBe(packageRoot);
  });

  it.each(workspaceHarnessConfigFiles)("in the workspace: %s", async (file) => {
    expect(
      await observeWrites({
        profile: "standard",
        file: path.join(packageRoot, "nested", file),
      }),
    ).toEqual(asks);
  });

  it("allows the control file in the workspace", async () => {
    expect(
      await observeWrites({
        profile: "standard",
        file: path.join(packageRoot, "nested", controlFile),
      }),
    ).toEqual(allows);
  });

  // macOS reports a /tmp workspace as /private/tmp, which the default
  // allows by a more specific subtree rule than `**`.
  describe("under the temporary directory", () => {
    const temporaryWorkspace = () =>
      path.join(fs.realpathSync("/tmp"), path.basename(directory));

    it.each(workspaceHarnessConfigFiles)("%s", async (file) => {
      expect(
        await observeWrites({
          profile: "standard",
          file: path.join(temporaryWorkspace(), file),
        }),
      ).toEqual(asks);
    });

    it("allows the control file", async () => {
      expect(
        await observeWrites({
          profile: "standard",
          file: path.join(temporaryWorkspace(), controlFile),
        }),
      ).toEqual(allows);
    });

    // Every rule also applies to the path a link reaches, so an alias of
    // the harness config directory asks too.
    it.each(
      workspaceHarnessConfigFiles.filter((file) => path.dirname(file) !== "."),
    )("through a link to its directory: %s", async (file) => {
      const workspace = fs.mkdtempSync(
        path.join(fs.realpathSync("/tmp"), "pi-guard-harness-link-"),
      );
      try {
        fs.mkdirSync(path.join(workspace, path.dirname(file)));
        fs.symlinkSync(path.dirname(file), path.join(workspace, "alias"));
        expect(
          await observeWrites({
            profile: "standard",
            file: path.join(workspace, "alias", path.basename(file)),
          }),
        ).toEqual(asks);
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    });
  });
});

describe("stricter built-ins keep denying harness config writes", () => {
  it.each(
    (["scribe", "testsOnly"] as const).flatMap((profile) =>
      workspaceHarnessConfigFiles.map((file) => ({ profile, file })),
    ),
  )("$profile: $file", async ({ profile, file }) => {
    expect(
      await observeWrites({ profile, file: path.join(packageRoot, file) }),
    ).toEqual(denies);
  });

  // Test-write protection still covers harness files under a test directory.
  it.each(workspaceHarnessConfigFiles)(
    "implementation-only: integrationTests/%s",
    async (file) => {
      expect(
        await observeWrites({
          profile: "implementation",
          file: path.join(packageRoot, "integrationTests", file),
        }),
      ).toEqual(denies);
    },
  );
});
