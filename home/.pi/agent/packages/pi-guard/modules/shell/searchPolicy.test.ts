import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { injectRipgrepProtectedPathGlobs } from "./searchPolicy";
import { loadGuardFloor } from "../../integrationTests/support/loadGuardFloor";

const pathState = loadGuardFloor();

/** Where the searches start: this package, which every relative rule names. */
const packageDirectory = process.cwd();

/** The command after Guard appends its exclusions; throws if it refuses. */
function searchCommand({
  command,
  protectedPathRules,
  cwd = packageDirectory,
}: Pick<
  Parameters<typeof injectRipgrepProtectedPathGlobs>[0],
  "command" | "protectedPathRules"
> & { readonly cwd?: string }): string {
  const injected = injectRipgrepProtectedPathGlobs({
    pathState,
    command,
    cwd,
    startupCwd: cwd,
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
  });

  it("does not inject globs when the profile has no protected paths", () => {
    expect(
      searchCommand({ command: "rg TOKEN .", protectedPathRules: [] }),
    ).toBe("rg TOKEN .");
  });

  it("does not inject search globs for allow-only protected rules", () => {
    expect(
      searchCommand({
        command: "rg TOKEN .",
        protectedPathRules: allowOnlyRules,
      }),
    ).toBe("rg TOKEN .");
  });

  describe("in a project directory", () => {
    let directory: string;
    beforeEach(() => {
      directory = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-search-")),
      );
      fs.mkdirSync(path.join(directory, "safe"));
      fs.writeFileSync(path.join(directory, "safe/.env.template"), "");
    });
    afterEach(() => fs.rmSync(directory, { recursive: true }));

    // The denied descendant, as an absolute spelling and relative to the root.
    const exclusions = () =>
      `--iglob '!**${path.join(directory, "safe/.env.secret")}' --iglob '!safe/.env.secret'`;

    function injected({ command }: { readonly command: string }): string {
      return searchCommand({
        command,
        protectedPathRules: allowedDirectoryWithDeniedDescendantRules,
        cwd: directory,
      });
    }

    it("excludes a denied descendant of an allowed directory root", () => {
      const command = "rg TOKEN safe";
      expect(injected({ command })).toBe(`${command} ${exclusions()}`);
    });

    it("excludes it for a file root too", () => {
      const command = "rg TOKEN safe/.env.template";
      expect(injected({ command })).toBe(`${command} ${exclusions()}`);
    });

    it("refuses a root that does not exist, with the reason", () => {
      expect(() => injected({ command: "rg TOKEN missing" })).toThrow(
        "it does not exist when Guard checks the command",
      );
    });
  });
});
