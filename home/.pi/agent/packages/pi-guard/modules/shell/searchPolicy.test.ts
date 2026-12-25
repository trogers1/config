import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  injectGrepProtectedPathGlob,
  injectRipgrepProtectedPathGlobs,
} from "./searchPolicy";

/** Where the searches start: this package, which every relative rule names. */
const locations = {
  cwd: process.cwd(),
  searchCwd: process.cwd(),
  startupCwd: process.cwd(),
};

/** The command after Guard appends its exclusions; throws if it refuses. */
function searchCommand({
  command,
  protectedPathRules,
}: Pick<
  Parameters<typeof injectRipgrepProtectedPathGlobs>[0],
  "command" | "protectedPathRules"
>): string {
  const injected = injectRipgrepProtectedPathGlobs({
    command,
    cwd: locations.cwd,
    startupCwd: locations.startupCwd,
    protectedPathRules,
  });
  if ("reason" in injected) throw new Error(injected.reason);
  return injected.command;
}

const rules = [
  { pattern: "**/.env*", decision: "deny" as const },
  { pattern: "**/.git/**", decision: "deny" as const },
  { pattern: "**/.env.template", decision: "allow" as const },
];

const allowOnlyRules = [
  { pattern: "**/.env.template", decision: "allow" as const },
];

const allowedDirectoryWithDeniedDescendantRules = [
  { pattern: "safe/**", decision: "allow" as const },
  { pattern: "safe/.env.secret", decision: "deny" as const },
];

describe("shell search policy", () => {
  it("appends protected ripgrep globs after caller overrides", () => {
    // Exceptions must not be injected as positive globs: ripgrep treats the
    // presence of any positive --glob as a whitelist for implicit searches,
    // which would hide every non-exception file from `rg pattern` searches.
    // Exception files remain reachable because ripgrep searches explicitly
    // named paths regardless of globs.
    expect(
      searchCommand({
        command: "rg --glob '**/*.ts' DATABASE_URL .",
        protectedPathRules: rules,
      }),
    ).toBe(
      "rg --glob '**/*.ts' DATABASE_URL . --iglob '!**/.env*' --iglob '!**/.git/**'",
    );
  });

  it("mutates the common TypeScript glob search safely", () => {
    expect(
      searchCommand({
        command: "rg --glob '**/*.ts' PATTERN .",
        protectedPathRules: rules,
      }),
    ).toBe(
      "rg --glob '**/*.ts' PATTERN . --iglob '!**/.env*' --iglob '!**/.git/**'",
    );
  });

  it("derives search globs from non-env profile patterns", () => {
    expect(
      searchCommand({
        command: "rg TOKEN .",
        protectedPathRules: [
          { pattern: "**/.db", decision: "deny" },
          { pattern: "**/credentials.json", decision: "deny" },
        ],
      }),
    ).toBe("rg TOKEN . --iglob '!**/.db' --iglob '!**/credentials.json'");
    const input: { glob?: string } = {};
    injectGrepProtectedPathGlob({
      input,
      roots: [locations.cwd],
      ...locations,
      protectedPathRules: [
        { pattern: "**/.db", decision: "deny" },
        { pattern: "**/credentials.json", decision: "deny" },
      ],
    });
    expect(input.glob).toBe("!{**/.db,**/credentials.json}");
  });

  it("does not inject globs when the profile has no protected paths", () => {
    expect(
      searchCommand({ command: "rg TOKEN .", protectedPathRules: [] }),
    ).toBe("rg TOKEN .");
    const input: { glob?: string } = {};
    expect(
      injectGrepProtectedPathGlob({
        input,
        roots: [locations.cwd],
        ...locations,
        protectedPathRules: [],
      }),
    ).toBeUndefined();
    expect(input.glob).toBeUndefined();
  });

  it("does not inject search globs for allow-only protected rules", () => {
    expect(
      searchCommand({
        command: "rg TOKEN .",
        protectedPathRules: allowOnlyRules,
      }),
    ).toBe("rg TOKEN .");
    const input: { glob?: string } = {};
    expect(
      injectGrepProtectedPathGlob({
        input,
        roots: [locations.cwd],
        ...locations,
        protectedPathRules: allowOnlyRules,
      }),
    ).toBeUndefined();
    expect(input.glob).toBeUndefined();
  });

  it("still injects deny globs for an allowed directory with a denied descendant", () => {
    // Pi's grep runs rg inside a directory root, so the relative rule is
    // re-spelled relative to that root (plus its absolute fallback).
    const directory = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-search-")),
    );
    onTestFinished(() => fs.rmSync(directory, { recursive: true }));
    fs.mkdirSync(path.join(directory, "safe"));
    const input: { glob?: string } = {};
    expect(
      injectGrepProtectedPathGlob({
        input,
        roots: [path.join(directory, "safe")],
        cwd: directory,
        searchCwd: directory,
        startupCwd: directory,
        protectedPathRules: allowedDirectoryWithDeniedDescendantRules,
      }),
    ).toBeUndefined();
    expect(input.glob).toBe(
      `!{**${path.join(directory, "safe/.env.secret")},.env.secret}`,
    );
  });

  it("builds the built-in grep exclusion from every configured pattern", () => {
    const input: { glob?: string } = {};

    expect(
      injectGrepProtectedPathGlob({
        input,
        roots: [locations.cwd],
        ...locations,
        protectedPathRules: rules,
      }),
    ).toBeUndefined();
    expect(input.glob).toBe("!{**/.env*,**/.git/**}");
  });

  it("explains the built-in grep single-glob limit when denying unsafe globs", () => {
    const input = { glob: "**/*" };

    expect(
      injectGrepProtectedPathGlob({
        input,
        roots: [locations.cwd],
        ...locations,
        protectedPathRules: rules,
      }),
    ).toContain("Pi's built-in grep forwards only one --glob to ripgrep");
    expect(
      injectGrepProtectedPathGlob({
        input,
        roots: [locations.cwd],
        ...locations,
        protectedPathRules: rules,
      }),
    ).toContain("rg --glob '**/*.ts' 'PATTERN' .");
    expect(input.glob).toBe("**/*");
  });

  it("still injects deny globs for direct searches of configured exceptions", () => {
    const input: { glob?: string } = {};
    expect(
      injectGrepProtectedPathGlob({
        input,
        roots: [path.join(locations.cwd, "nested/.env.template")],
        ...locations,
        protectedPathRules: rules,
      }),
    ).toBeUndefined();
    expect(input.glob).toBe("!{**/.env*,**/.git/**}");
  });
});
