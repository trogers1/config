import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guard from "../extensions/guard";
import { denialReasons } from "../modules/core.lib";
import {
  displayPath,
  protectedPathDefaultExplanation,
} from "../modules/shell/pathPolicy";
import { ambiguousGrepRootReason } from "../modules/shell/searchPolicy";
import { curlyName, straightName } from "./support/lookalikeNames";
import {
  createScriptedSdkSession,
  createScriptedSdkWorkspace,
  type ScriptedToolCall,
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
    defaultTools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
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

  // Each name is a link to the protected file; Pi opens it for the spelling
  // asked, so Guard must find the same entry to see where it leads.
  it.each([
    { named: "@link", spelled: "@link" },
    { named: "a\u00a0b", spelled: "a\u00a0b" },
    { named: "a b", spelled: "a\u00a0b" },
    { named: curlyName, spelled: straightName },
    { named: "Shot 9.41\u202fAM.png", spelled: "Shot 9.41 AM.png" },
    // APFS reads both forms as one name, so only another filesystem tells
    // whether Guard tries this spelling.
    { named: "cafe\u0301", spelled: "caf\u00e9" },
  ])(
    "blocks a protected file read through $named spelled $spelled",
    async ({ named, spelled }) => {
      fs.symlinkSync(protectedFile, path.join(workspace.cwd, named));
      for (const requested of [
        spelled,
        pathToFileURL(path.join(workspace.cwd, spelled)).href,
      ]) {
        const { result, text } = await sdk.runToolCall({
          name: "read",
          arguments: { path: requested },
        });
        expect(result.isError).toBe(true);
        expect(text).toContain(protectedPathDefaultExplanation);
        expect(text).not.toContain(secretValue);
      }
    },
  );

  it("reads an @ name without applying the rules of the name after the @", async () => {
    fs.writeFileSync(
      path.join(workspace.cwd, `@${protectedFile}`),
      allowedOutput,
    );
    const { result, text } = await sdk.runToolCall({
      name: "read",
      arguments: { path: `@${protectedFile}` },
    });
    expect(result.isError, text).toBe(false);
    expect(text).toContain(allowedOutput);
  });

  it.each<ScriptedToolCall>([
    { name: "find", arguments: { path: straightName, pattern: "*" } },
    { name: "ls", arguments: { path: straightName } },
  ])(
    "blocks $name of a protected path through another spelling",
    async (call) => {
      fs.symlinkSync(protectedFile, path.join(workspace.cwd, curlyName));
      const { result, text } = await sdk.runToolCall(call);
      expect(result.isError).toBe(true);
      expect(text).toContain(protectedPathDefaultExplanation);
    },
  );

  // Pi looks the name up again when the tool runs, after a sibling call may
  // have deleted the entry Guard found, so each lookalike must be allowed.
  it.each([
    {
      place: "beside a file of the exact name",
      requested: straightName,
      protectedLink: curlyName,
      create: () =>
        fs.writeFileSync(path.join(workspace.cwd, straightName), allowedOutput),
    },
    {
      place: "beside a dangling link of the exact name",
      requested: straightName,
      protectedLink: curlyName,
      create: () =>
        fs.symlinkSync("missing", path.join(workspace.cwd, straightName)),
    },
    {
      place: "below a folder whose lookalike is a file",
      requested: `${straightName}/x`,
      protectedLink: `${curlyName}/x`,
      create: () => {
        fs.writeFileSync(path.join(workspace.cwd, straightName), "");
        fs.mkdirSync(path.join(workspace.cwd, curlyName));
      },
    },
  ])(
    "blocks a read while a protected lookalike exists $place",
    async ({ requested, protectedLink, create }) => {
      create();
      fs.symlinkSync(
        path.join(workspace.cwd, protectedFile),
        path.join(workspace.cwd, protectedLink),
      );
      const { result, text } = await sdk.runToolCall({
        name: "read",
        arguments: { path: requested },
      });
      expect(result.isError).toBe(true);
      expect(text).toContain(protectedPathDefaultExplanation);
      expect(text).not.toContain(secretValue);
    },
  );

  it("reads the exact name when it and its lookalike are both allowed", async () => {
    fs.writeFileSync(path.join(workspace.cwd, straightName), allowedOutput);
    fs.writeFileSync(path.join(workspace.cwd, curlyName), originalContent);
    const { result, text } = await sdk.runToolCall({
      name: "read",
      arguments: { path: straightName },
    });
    expect(result.isError, text).toBe(false);
    expect(text).toContain(allowedOutput);
  });

  it("searches a file named by another spelling", async () => {
    fs.copyFileSync(
      path.join(workspace.cwd, searchHitFile),
      path.join(workspace.cwd, curlyName),
    );
    const { result, text } = await sdk.runToolCall({
      name: "grep",
      arguments: { path: straightName, pattern: searchedVariable },
    });
    expect(result.isError, text).toBe(false);
    expect(text).toContain(searchedVariable);
  });

  it("refuses a grep whose path names two existing entries", async () => {
    const roots = [straightName, curlyName].map((name) =>
      path.join(workspace.cwd, name),
    );
    for (const root of roots) fs.mkdirSync(root);
    const { result, text } = await sdk.runToolCall({
      name: "grep",
      arguments: { path: straightName, pattern: searchedVariable },
    });
    expect(result.isError).toBe(true);
    expect(text).toContain(ambiguousGrepRootReason({ roots }));
  });

  // APFS reads both forms of the accent as one name, so the folder is one root.
  it("searches an accented folder whose spellings name one entry", async () => {
    const named = "cafe\u0301";
    const folder = path.join(workspace.cwd, named);
    fs.mkdirSync(folder);
    fs.copyFileSync(
      path.join(workspace.cwd, searchHitFile),
      path.join(folder, searchHitFile),
    );
    const { result, text } = await sdk.runToolCall({
      name: "grep",
      arguments: { path: named.normalize("NFC"), pattern: searchedVariable },
    });
    expect(result.isError, text).toBe(false);
    expect(text).toContain(searchHitFile);
  });

  // One symlink under two names: its relative target depends on the folder.
  it("blocks a read whose lookalike is a hard link to the same symlink", async () => {
    const [straight, curly] = [straightName, curlyName].map((name) => {
      const folder = path.join(workspace.cwd, name);
      fs.mkdirSync(folder);
      return {
        link: path.join(folder, "link"),
        target: path.join(folder, "target"),
      };
    });
    fs.writeFileSync(straight.target, allowedOutput);
    fs.symlinkSync(path.join(workspace.cwd, protectedFile), curly.target);
    fs.symlinkSync(path.basename(straight.target), straight.link);
    // fs.linkSync would link the file the symlink leads to.
    execFileSync("ln", ["-P", straight.link, curly.link]);
    expect(fs.lstatSync(curly.link).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(curly.link).ino).toBe(fs.lstatSync(straight.link).ino);
    const { result, text } = await sdk.runToolCall({
      name: "read",
      arguments: { path: straight.link },
    });
    expect(result.isError).toBe(true);
    expect(text).toContain(protectedPathDefaultExplanation);
  });

  it("blocks an edit of a denied file through another spelling", async () => {
    fs.symlinkSync(writeDeniedFile, path.join(workspace.cwd, curlyName));
    const { result } = await sdk.runToolCall({
      name: "edit",
      arguments: {
        path: straightName,
        edits: [{ oldText: "original", newText: "compromised" }],
      },
    });
    expect(result.isError).toBe(true);
    expect(fs.readFileSync(editTarget, "utf8")).toBe(originalContent);
  });

  it("writes the name as given, whatever another spelling leads to", async () => {
    fs.symlinkSync(writeDeniedFile, path.join(workspace.cwd, curlyName));
    const { result, text } = await sdk.runToolCall({
      name: "write",
      arguments: { path: straightName, content: allowedOutput },
    });
    expect(result.isError, text).toBe(false);
    expect(
      fs.readFileSync(path.join(workspace.cwd, straightName), "utf8"),
    ).toBe(allowedOutput);
    expect(fs.readFileSync(editTarget, "utf8")).toBe(originalContent);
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
