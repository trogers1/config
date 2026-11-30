import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "jsonc-parser";
import { policyConfig } from "../modules/policy";
import {
  parseOrThrow,
  profileConfigFileSchema,
} from "../modules/policyHelpers";
import { loadProfileConfig } from "../modules/profileConfig";
import {
  productionProfileFixturePath,
  repositoryProfilesPath,
} from "./support/productionProfiles";

function readConfigFile({ configPath }: { readonly configPath: string }) {
  return parseOrThrow({
    unverifiedData: parse(fs.readFileSync(configPath, "utf8")),
    schema: profileConfigFileSchema,
    message: `Invalid profile config ${configPath}`,
  });
}

describe("production-profile fixture", () => {
  it("is a valid profile config that composes", () => {
    const fixture = readConfigFile({
      configPath: productionProfileFixturePath,
    });
    const loaded = loadProfileConfig({
      fallback: policyConfig,
      configPath: productionProfileFixturePath,
    });
    for (const name of Object.keys(fixture.profiles))
      expect(loaded.profiles[name], name).toBeDefined();
  });
});

// Opt-in: the repository's profiles file is personal and may change at any
// time, so the default run never reads it. Enable this to check that it
// still parses and that the fixture still matches what it copied.
describe.runIf(process.env.PI_GUARD_CHECK_REPOSITORY_PROFILES === "1")(
  "repository profiles file (opt-in)",
  () => {
    it("still parses, composes, and matches the copied fixture", () => {
      const repository = readConfigFile({ configPath: repositoryProfilesPath });
      loadProfileConfig({
        fallback: policyConfig,
        configPath: repositoryProfilesPath,
      });
      const fixture = readConfigFile({
        configPath: productionProfileFixturePath,
      });
      for (const [name, profile] of Object.entries(fixture.profiles)) {
        const source = repository.profiles[name];
        // The fixture drops socrates' home-relative prompt file.
        // toEqual treats an undefined property as absent.
        expect(
          name === "socrates" ? { ...source, promptFile: undefined } : source,
          name,
        ).toEqual(profile);
      }
      for (const [name, ruleSet] of Object.entries(fixture.rulesets ?? {}))
        expect(repository.rulesets?.[name], name).toEqual(ruleSet);
    });
  },
);
