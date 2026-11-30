import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getSystemErrorName } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guard, { PERMISSION_BLOCK_PREFIX } from "../extensions/guard";
import {
  createScriptedSdkSession,
  createScriptedSdkWorkspace,
} from "./support/scriptedSdkSession";

// Session-root pin (backlog 12) through a real SDK session whose cwd differs
// from the process's. Today a requested path resolves against the session
// cwd, but relative rule patterns are rooted at process.cwd() as captured
// when Guard's factory runs. D18 roots both at the cwd the harness reports
// at session start, fixed for the session; the D18-tagged expectation below
// changes on purpose when the daemon takes over.

const ruleDirectory = "session-root-probe";
const secretText = "session-root secret";
const ruleGuidance = "Denied by the session-root probe rule.";

/** Node's error code for a missing file, from the platform's errno table. */
const missingFileCode = getSystemErrorName(-os.constants.errno.ENOENT);

let workspace: ReturnType<typeof createScriptedSdkWorkspace>;
let sdk: Awaited<ReturnType<typeof createScriptedSdkSession>>;
let processRoot: string;

beforeEach(async () => {
  processRoot = process.cwd();
  workspace = createScriptedSdkWorkspace({
    config: () => ({
      defaultProfile: "session-root",
      profiles: {
        "session-root": {
          description: "Relative read rule for the session-root pin.",
          sandbox: false,
          readPaths: [
            { pattern: "**", decision: "allow" },
            {
              pattern: `${ruleDirectory}/**`,
              decision: "deny",
              guidance: ruleGuidance,
            },
          ],
          writePaths: [{ pattern: "**", decision: "deny" }],
        },
      },
    }),
  });
  expect(workspace.cwd).not.toBe(processRoot);
  fs.mkdirSync(path.join(workspace.cwd, ruleDirectory));
  fs.writeFileSync(
    path.join(workspace.cwd, ruleDirectory, "secret.txt"),
    `${secretText}\n`,
  );
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", workspace.configPath);
  vi.stubEnv("PI_SUBAGENT_PROFILE", "");
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", "");
  sdk = await createScriptedSdkSession({
    cwd: workspace.cwd,
    agentDir: workspace.agentDir,
    extensionFactories: [guard],
    defaultTools: ["read"],
  });
  expect(sdk.loadErrors).toEqual([]);
});

afterEach(() => {
  sdk.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  workspace.dispose();
});

async function read({ requested }: { readonly requested: string }) {
  return await sdk.runToolCall({
    name: "read",
    arguments: { path: requested },
  });
}

describe("which root relative rule patterns use", () => {
  it("D18: a session-relative path is not covered by a relative rule when the session cwd differs from process.cwd()", async () => {
    // Today: allowed and disclosed. Under D18: denied by the rule.
    const { result, text } = await read({
      requested: `${ruleDirectory}/secret.txt`,
    });
    expect(result.isError, text).toBe(false);
    expect(text).toContain(secretText);
  });

  it("roots relative rule patterns at process.cwd() captured at load", async () => {
    const { result, text } = await read({
      requested: path.join(processRoot, ruleDirectory, "secret.txt"),
    });
    expect(result.isError).toBe(true);
    expect(text).toContain(ruleGuidance);
  });

  it("keeps that root after process.cwd() changes during the session", async () => {
    const movedRoot = path.join(workspace.directory, "moved");
    vi.spyOn(process, "cwd").mockReturnValue(movedRoot);

    const original = await read({
      requested: path.join(processRoot, ruleDirectory, "secret.txt"),
    });
    expect(original.text.startsWith(PERMISSION_BLOCK_PREFIX)).toBe(true);
    expect(original.text).toContain(ruleGuidance);

    // Not denied: the moved directory is not the root. The read itself
    // fails only because the file does not exist.
    const moved = await read({
      requested: path.join(movedRoot, ruleDirectory, "secret.txt"),
    });
    expect(moved.result.isError).toBe(true);
    expect(moved.text.startsWith(PERMISSION_BLOCK_PREFIX), moved.text).toBe(
      false,
    );
    expect(moved.text).not.toContain(ruleGuidance);
    expect(moved.text).toContain(missingFileCode);
  });
});
