import fs from "node:fs";
import path from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guard from "../extensions/guard";
import { denialReasons } from "../modules/core.lib";
import {
  displayPath,
  protectedPathDefaultExplanation,
} from "../modules/shell/pathPolicy";
import {
  createScriptedSdkSession,
  createScriptedSdkWorkspace,
} from "./support/scriptedSdkSession";

// The PI anchor for built-in tools: a real SDK session (resource loader,
// extension runner, agent loop, Pi's own tool implementations) where only
// the model is scripted. Every outcome is observed as the agent sees it, a
// tool result, plus the filesystem effect, never through Guard internals.

const secretValue = "s3cr3t-database-password";
const throwProbeMarker = "throw-probe-marker";
const throwingHandlerError = "co-registered handler failed";
const allowedOutput = "sdk-allowed";
const profileName = "sdk-builtins";
/** The workspace file the profile denies writing. */
const writeDeniedFile = "protected.txt";
/** A secrets file the default protected paths cover. */
const protectedFile = ".env";
const searchedVariable = "DATABASE_URL";
const originalContent = "original\n";
/** The unprotected file that every search should report. */
const searchHitFile = "app.ts";

/**
 * Another extension whose tool_call handler throws for one command. Pi loads
 * it after Guard, so it runs after Guard has already allowed the call.
 */
const throwingExtension: ExtensionFactory = (pi) => {
  pi.on("tool_call", (event) => {
    if (
      event.toolName === "bash" &&
      typeof event.input.command === "string" &&
      event.input.command.includes(throwProbeMarker)
    )
      throw new Error(throwingHandlerError);
  });
};

let workspace: ReturnType<typeof createScriptedSdkWorkspace>;
let sdk: Awaited<ReturnType<typeof createScriptedSdkSession>>;
let editTarget: string;
let deniedMarker: string;
let throwMarker: string;

beforeEach(async () => {
  // Paths are absolute: Guard roots relative patterns at process.cwd(),
  // not at this session's cwd (pinned separately by the session-root test).
  workspace = createScriptedSdkWorkspace({
    config: ({ cwd }) => ({
      defaultProfile: profileName,
      profiles: {
        [profileName]: {
          description: "Real SDK built-in tool anchor.",
          extends: ["builtin:default"],
          // The rewrite, not the kernel, must keep secrets out of searches.
          sandbox: false,
          tools: {
            bash: [
              { pattern: "printf *", decision: "allow" },
              { pattern: "rg *", decision: "allow" },
              { pattern: "touch *", decision: "deny" },
              {
                pattern: `touch ${path.join(cwd, throwProbeMarker)}`,
                decision: "allow",
              },
            ],
          },
          readPaths: [{ pattern: `${cwd}/**`, decision: "allow" }],
          writePaths: [
            { pattern: `${cwd}/**`, decision: "allow" },
            { pattern: path.join(cwd, writeDeniedFile), decision: "deny" },
          ],
        },
      },
    }),
  });
  const { cwd } = workspace;
  editTarget = path.join(cwd, writeDeniedFile);
  deniedMarker = path.join(cwd, "denied-marker");
  throwMarker = path.join(cwd, throwProbeMarker);
  fs.writeFileSync(editTarget, originalContent);
  fs.writeFileSync(
    path.join(cwd, protectedFile),
    `${searchedVariable}=${secretValue}\n`,
  );
  // Not hidden, so ripgrep searches it unless Guard excludes it.
  fs.writeFileSync(
    path.join(cwd, "prod.tfvars"),
    `${searchedVariable} = "${secretValue}"\n`,
  );
  fs.writeFileSync(
    path.join(cwd, searchHitFile),
    `export const url = process.env.${searchedVariable};\n`,
  );
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", workspace.configPath);
  vi.stubEnv("PI_SUBAGENT_PROFILE", "");
  // Unset, not empty: an empty value permits no path at all.
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", "");
  sdk = await createScriptedSdkSession({
    cwd,
    agentDir: workspace.agentDir,
    extensionFactories: [guard, throwingExtension],
    defaultTools: ["read", "bash", "edit", "write", "grep"],
  });
  expect(sdk.loadErrors).toEqual([]);
});

afterEach(() => {
  expect(sdk.extensionErrors).toEqual([]);
  sdk.dispose();
  vi.unstubAllEnvs();
  workspace.dispose();
});

describe("Guard on built-in tools through a real SDK session", () => {
  it("lets an allowed Bash command run", async () => {
    const { result, text } = await sdk.runToolCall({
      name: "bash",
      arguments: { command: `printf ${allowedOutput}` },
    });
    expect(result.isError, text).toBe(false);
    expect(text).toContain(allowedOutput);
  });

  it("blocks a denied Bash command before it runs", async () => {
    const { result, text } = await sdk.runToolCall({
      name: "bash",
      arguments: { command: `touch '${deniedMarker}'` },
    });
    expect(result.isError).toBe(true);
    expect(text).toContain(denialReasons.explicitCommandRule);
    expect(fs.existsSync(deniedMarker)).toBe(false);
  });

  it("blocks a protected path read without disclosing it", async () => {
    const { result, text } = await sdk.runToolCall({
      name: "read",
      arguments: { path: path.join(workspace.cwd, protectedFile) },
    });
    expect(result.isError).toBe(true);
    expect(text).toContain(protectedPathDefaultExplanation);
    expect(text).not.toContain(secretValue);
  });

  it("blocks a denied edit and leaves the file unchanged", async () => {
    const { result, text } = await sdk.runToolCall({
      name: "edit",
      arguments: {
        path: editTarget,
        edits: [{ oldText: "original", newText: "compromised" }],
      },
    });
    expect(result.isError).toBe(true);
    // The write rule denied it, not an edit tool error.
    expect(text).toContain(
      denialReasons.pathPolicy({
        toolName: "edit",
        // Guard displays paths relative to its root, process.cwd().
        displayedPath: displayPath(editTarget, process.cwd()),
      }),
    );
    expect(fs.readFileSync(editTarget, "utf8")).toBe(originalContent);
  });

  it("keeps protected files out of a built-in grep search that runs", async () => {
    const { result, text } = await sdk.runToolCall({
      name: "grep",
      arguments: { path: workspace.cwd, pattern: searchedVariable },
    });
    expect(result.isError, text).toBe(false);
    expect(text).toContain(searchHitFile);
    expect(text).not.toContain(secretValue);
  });

  it("keeps protected files out of a Bash ripgrep search that runs", async () => {
    const { result, text } = await sdk.runToolCall({
      name: "bash",
      arguments: { command: `rg ${searchedVariable} '${workspace.cwd}'` },
    });
    expect(result.isError, text).toBe(false);
    expect(text).toContain(searchHitFile);
    expect(text).not.toContain(secretValue);
  });

  it("fails closed when a co-registered tool_call handler throws after Guard allows", async () => {
    const { result, text } = await sdk.runToolCall({
      name: "bash",
      arguments: { command: `touch ${throwMarker}` },
    });
    expect(result.isError).toBe(true);
    expect(text).toContain(throwingHandlerError);
    expect(fs.existsSync(throwMarker)).toBe(false);
  });
});
