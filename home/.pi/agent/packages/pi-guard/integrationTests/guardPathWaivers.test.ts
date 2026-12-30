import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseRuntimeInputs } from "../modules/core.lib";
import { defaultStateRoot, guardProtectedPaths } from "../modules/guardLayout";
import {
  loadProfileConfig,
  loadProfileConfigSnapshot,
  ProfileConfigLoadError,
} from "../modules/profileConfig";
import {
  credentialWaiverReason,
  GuardPathWaiverError,
} from "../modules/protectedPaths";
import {
  builtinProfileNames,
  type ProfileConfigFile,
} from "../modules/policyHelpers";

// D23: the floor's kernel deny on Guard paths cannot be waived. Decided at
// the profile loader, so no adopted profile can carry such a waiver.
const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-waivers-")),
);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const home = path.join(root, "home");
const stateRoot = defaultStateRoot({ home });
fs.mkdirSync(stateRoot, { recursive: true });
const runtimeInputs = parseRuntimeInputs({
  unverifiedInputs: {
    home,
    agentDir: path.join(root, "agent"),
    sessionRoot: path.join(root, "workspace"),
    guardPaths: guardProtectedPaths({ stateRoot }),
  },
});

const homeSpelling = `~/${path.relative(home, stateRoot)}`;
const underStateRoot = path.join(stateRoot, "state", "x.json");

/** A profile file whose one profile extends a built-in and waives `waiver`. */
function writeProfileFile({
  base = builtinProfileNames[0],
  waiver,
}: {
  readonly base?: (typeof builtinProfileNames)[number];
  readonly waiver?: string;
}): string {
  const configPath = path.join(
    fs.mkdtempSync(path.join(root, "config-")),
    "profiles.json",
  );
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      defaultProfile: "waived",
      profiles: {
        waived: {
          description: "Waives a path in the kernel.",
          extends: [base],
          ...(waiver === undefined
            ? {}
            : {
                // A waiver must match a protected deny rule to load at all.
                protectedPathRules: [{ pattern: waiver, decision: "deny" }],
                sandbox: { kernelUnenforcedProtectedPaths: [waiver] },
              }),
        },
      },
    } satisfies ProfileConfigFile),
  );
  return configPath;
}

describe("the shipped kernel waivers", () => {
  it.each(builtinProfileNames)("leave %s loading", (base) => {
    const configPath = writeProfileFile({ base });

    expect(() =>
      loadProfileConfig({ runtimeInputs, configPath }),
    ).not.toThrow();
  });
});

describe("a kernel waiver that names a Guard path", () => {
  it.each([
    ["an absolute path", stateRoot],
    ["a ~ path", homeSpelling],
    ["a path under the state root", underStateRoot],
  ])("is rejected by both loaders for %s", (_spelling, waiver) => {
    const configPath = writeProfileFile({ waiver });
    const expected = new GuardPathWaiverError({ waiver }).message;

    expect(() => loadProfileConfig({ runtimeInputs, configPath })).toThrow(
      expected,
    );
    expect(() =>
      loadProfileConfigSnapshot({ runtimeInputs, configPath }),
    ).toThrow(expected);
  });
});

// F11: the credential denies are absolute, in the kernel as at the gate.
describe("a kernel waiver that names a Pi credential file", () => {
  it.each([
    [
      "the runtime agent directory's",
      path.join(runtimeInputs.agentDir, "auth.json"),
    ],
    [
      "the home agent directory's",
      path.join(home, ".pi", "agent", "auth.json"),
    ],
    ["a ~ path to the home agent directory's", "~/.pi/agent/auth.json"],
  ])("is rejected by both loaders for %s", (_owner, waiver) => {
    const configPath = writeProfileFile({ waiver });
    const expected = new GuardPathWaiverError({
      waiver,
      reason: credentialWaiverReason,
    }).message;

    for (const load of [loadProfileConfig, loadProfileConfigSnapshot]) {
      const run = () => load({ runtimeInputs, configPath });
      expect(run).toThrow(ProfileConfigLoadError);
      expect(run).toThrow(expected);
    }
  });
});

describe("a kernel waiver whose path cannot be resolved", () => {
  // A link to itself: where the waiver leads cannot be known, so it is a
  // configuration error rather than a waiver that is assumed safe.
  const loopingLink = path.join(root, "loop");
  fs.symlinkSync(loopingLink, loopingLink);
  const waiver = path.join(loopingLink, "state");

  it("is rejected by both loaders as a profile-config error", () => {
    const configPath = writeProfileFile({ waiver });
    const expected = new GuardPathWaiverError({
      waiver,
      reason: "it could not be resolved",
    }).message;

    for (const load of [loadProfileConfig, loadProfileConfigSnapshot]) {
      const run = () => load({ runtimeInputs, configPath });
      expect(run).toThrow(ProfileConfigLoadError);
      expect(run).toThrow(expected);
    }
  });
});
