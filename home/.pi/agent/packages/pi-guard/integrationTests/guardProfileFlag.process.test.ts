import { spawn, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type, type Static } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseOrThrow,
  profileConfigFileSchema,
} from "../modules/policyHelpers";
import { PERMISSION_BLOCK_PREFIX } from "../extensions/guard";
import { denialReasons } from "../modules/core.lib";
import {
  startupProfileErrors,
  startupProfileFlag,
} from "../modules/startupProfile";
import type { scriptedScenarioSchema } from "./fixtures/scriptedPiProvider.fixture";

// The PI anchor for startup precedence (backlog 17): the installed `pi`
// binary, launched the way guarded launches are (`-ne -e <guard>`), with only
// the model scripted. The daemon's trusted launch replaces this later.

/**
 * Run a process with stdin closed (`pi --print` otherwise waits on it),
 * resolving with its exit code and output whatever the code.
 */
async function runProcess({
  command,
  args,
  options,
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: Pick<SpawnOptions, "cwd" | "env">;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(command, args, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${command} timed out; stderr: ${stderr}`));
    }, processTimeoutMs);
    child.on("error", reject);
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  return { code, stdout, stderr };
}

const processTimeoutMs = 45_000;
const packageRoot = path.resolve(import.meta.dirname, "..");
const guardExtension = path.join(packageRoot, "extensions", "guard.ts");
const providerExtension = path.join(
  import.meta.dirname,
  "fixtures",
  "scriptedPiProvider.fixture.ts",
);
const writtenFile = "flag-probe.txt";
const profiles = { writer: "writer", readOnly: "no-writes" } as const;

let directory: string;
let workspace: string;

beforeEach(() => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-flag-")),
  );
  workspace = path.join(directory, "workspace");
  for (const sub of ["workspace", "home", "agent", "tmp"])
    fs.mkdirSync(path.join(directory, sub));
  const config = parseOrThrow({
    unverifiedData: {
      defaultProfile: profiles.readOnly,
      profiles: {
        // Directory selection picks this profile for the workspace, so the
        // flag must beat directory selection, not only the default.
        [profiles.writer]: {
          description: "Writes allowed; selected by directory.",
          extends: ["builtin:default"],
          sandbox: false,
          directoryGlobs: [`${workspace}/**`, workspace],
          writePaths: [{ pattern: "**", decision: "allow" }],
        },
        [profiles.readOnly]: {
          description: "Writes denied.",
          extends: ["builtin:default"],
          sandbox: false,
          writePaths: [{ pattern: "**", decision: "deny" }],
        },
      },
    },
    schema: profileConfigFileSchema,
    message: "Invalid --guard-profile fixture",
  });
  fs.writeFileSync(
    path.join(directory, "profiles.json"),
    JSON.stringify(config),
  );
  const scenario = {
    steps: [
      {
        tool: "write",
        args: { path: writtenFile, content: "written by the agent\n" },
      },
    ],
  } satisfies Static<typeof scriptedScenarioSchema>;
  fs.writeFileSync(
    path.join(directory, "scenario.json"),
    JSON.stringify(scenario),
  );
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

async function runPi({
  args = [],
  env = {},
}: {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}) {
  const modelLog = path.join(directory, "model.jsonl");
  fs.rmSync(modelLog, { force: true });
  const result = await runProcess({
    command: "pi",
    args: [
      "--offline",
      "--no-extensions",
      "-e",
      providerExtension,
      "-e",
      guardExtension,
      "--provider",
      "scripted",
      "--model",
      "fixture",
      ...args,
      "--print",
      "Write the probe file.",
    ],
    options: {
      cwd: workspace,
      // Only what Pi needs: no inherited posture, profile, or subagent env.
      env: {
        PATH: process.env.PATH ?? "",
        HOME: path.join(directory, "home"),
        TMPDIR: path.join(directory, "tmp"),
        PI_CODING_AGENT_DIR: path.join(directory, "agent"),
        PI_OFFLINE: "1",
        PI_GUARD_PROFILE_CONFIG: path.join(directory, "profiles.json"),
        PI_GUARD_TEST_SCENARIO: path.join(directory, "scenario.json"),
        PI_GUARD_TEST_MODEL_LOG: modelLog,
        ...env,
      },
    },
  });
  const toolResults = fs.existsSync(modelLog)
    ? fs
        .readFileSync(modelLog, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            parseOrThrow({
              unverifiedData: JSON.parse(line),
              schema: modelLogEntrySchema,
              message: "Invalid scripted model log entry",
            }).lastMessage,
        )
        .filter((message) => message.role === "toolResult")
        .map((message) => JSON.stringify(message))
    : [];
  return {
    result,
    toolResults,
    wrote: fs.existsSync(path.join(workspace, writtenFile)),
  };
}

/** One line of PI_GUARD_TEST_MODEL_LOG, as the scripted provider writes it. */
const modelLogEntrySchema = Type.Object({
  index: Type.Number(),
  lastMessage: Type.Object({ role: Type.String() }),
});

const flag = `--${startupProfileFlag.name}`;

describe(`a real pi launch with ${flag}`, () => {
  it("uses the directory-selected profile without the flag", async () => {
    const { wrote, toolResults } = await runPi({});
    expect(toolResults).toHaveLength(1);
    expect(wrote).toBe(true);
  }, 60_000);

  it("lets the flag beat directory selection", async () => {
    const { wrote, toolResults } = await runPi({
      args: [flag, profiles.readOnly],
    });
    expect(wrote).toBe(false);
    expect(toolResults).toHaveLength(1);
    // Denied by the flag's no-writes profile; Pi's cwd is Guard's root.
    expect(toolResults[0]).toContain(
      `${PERMISSION_BLOCK_PREFIX}${denialReasons.pathPolicy({ toolName: "write", displayedPath: writtenFile })}`,
    );
  }, 60_000);

  it("fails closed on an unknown profile name", async () => {
    const missingProfile = "missing-profile";
    const { wrote, toolResults } = await runPi({
      args: [flag, missingProfile],
    });
    expect(wrote).toBe(false);
    // Pi ran and the model called the tool; Guard refused it for the name.
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toContain(
      `${PERMISSION_BLOCK_PREFIX}${startupProfileErrors.unknown({ profile: missingProfile })}`,
    );
  }, 60_000);

  // RPL: env-carried worker authority (PI_SUBAGENT_PROFILE) outranks the
  // flag today; the daemon's lineage replaces it (D10, D17).
  it("RPL: refuses a flag that conflicts with an authoritative PI_SUBAGENT_PROFILE", async () => {
    const { wrote, toolResults } = await runPi({
      args: [flag, profiles.writer],
      env: { PI_SUBAGENT_PROFILE: profiles.readOnly },
    });
    expect(wrote).toBe(false);
    // Refused for the conflict, not denied by the env profile's write rule.
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toContain(
      `${PERMISSION_BLOCK_PREFIX}${startupProfileErrors.conflict({ profile: profiles.writer, authoritative: profiles.readOnly })}`,
    );
  }, 60_000);
});
