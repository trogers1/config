import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyProfileAuthoringCommit,
  createProfileAuthoringDraft,
  createProfileEditDraft,
  editProfileDraft,
  effectiveProfileDiff,
  validateProfileAuthoringCommit,
} from "../modules/core.lib";
import { policyConfig } from "../modules/policy";
import {
  loadProfileConfig,
  loadRawProfileConfig,
  ProfileConfigConflictError,
} from "../modules/profileConfig";
import type { ProfileConfigFile } from "../modules/policyHelpers";
import {
  installProfileUpdateFixture,
  writeConfig,
} from "./support/profileUpdateTestSupport";

installProfileUpdateFixture({});

// Phase 3 step 6: the authoring seam, UI-free. Open a draft, edit it as
// validated data, validate it against the current file, compute the
// effective change to the resolved profile, and commit.
const reviewNote = { pattern: "notes/**", decision: "ask" } as const;
const config = {
  defaultProfile: "builder",
  profiles: {
    builder: {
      description: "Builds the project",
      extends: ["builtin:default"],
      toolPathArguments: { deploy: { manifest: "readPath" } },
    },
  },
} satisfies ProfileConfigFile;

function openBuilder({ configPath }: { readonly configPath: string }) {
  const definition = loadRawProfileConfig({ configPath })?.profiles.builder;
  if (definition === undefined) throw new Error("builder did not load");
  return createProfileEditDraft({ name: "builder", definition });
}

describe("the authoring seam", () => {
  it("diffs and commits a rule edit, effective changes only", () => {
    const configPath = writeConfig({ config });
    const draft = openBuilder({ configPath });
    const edited = editProfileDraft({
      draft,
      definition: { ...draft.definition, writePaths: [reviewNote] },
    });
    const prepared = validateProfileAuthoringCommit({
      fallback: policyConfig,
      configPath,
      draft: edited,
    });
    expect(
      effectiveProfileDiff({ fallback: policyConfig, draft: edited, prepared }),
    ).toEqual({
      profile: "builder",
      previousProfile: "builder",
      rules: [{ section: "writePaths", added: [reviewNote], removed: [] }],
      fields: [],
    });

    applyProfileAuthoringCommit({
      fallback: policyConfig,
      configPath,
      expectedRevision: prepared.sourceRevision,
      draft: edited,
    });
    const committed = loadProfileConfig({ configPath, fallback: policyConfig })
      .profiles.builder?.policy;
    expect(committed?.writePaths).toContainEqual(reviewNote);
    // Fields the draft did not touch survive the commit.
    expect(committed?.toolPathArguments).toEqual(
      config.profiles.builder.toolPathArguments,
    );
  });

  it("reports inherited rules an extends change brings, not the text", () => {
    const configPath = writeConfig({ config });
    const draft = openBuilder({ configPath });
    const edited = editProfileDraft({
      draft,
      definition: { ...draft.definition, extends: ["builtin:read-only"] },
    });
    const diff = effectiveProfileDiff({
      fallback: policyConfig,
      draft: edited,
      prepared: validateProfileAuthoringCommit({
        fallback: policyConfig,
        configPath,
        draft: edited,
      }),
    });
    const writePaths = diff.rules.find(
      (change) => change.section === "writePaths",
    );
    expect(writePaths?.removed).toContainEqual({
      pattern: "*",
      decision: "allow",
    });
    expect(diff.fields.map(({ field }) => field)).toEqual(
      expect.arrayContaining(["sandbox"]),
    );
  });

  it("reports a non-rule change as a field", () => {
    const configPath = writeConfig({ config });
    const draft = openBuilder({ configPath });
    const edited = editProfileDraft({
      draft,
      definition: {
        ...draft.definition,
        toolPathArguments: { deploy: { manifest: "writePath" } },
      },
    });
    expect(
      effectiveProfileDiff({
        fallback: policyConfig,
        draft: edited,
        prepared: validateProfileAuthoringCommit({
          fallback: policyConfig,
          configPath,
          draft: edited,
        }),
      }).fields,
    ).toEqual([
      {
        field: "toolPathArguments",
        before: { deploy: { manifest: "readPath" } },
        after: { deploy: { manifest: "writePath" } },
      },
    ]);
  });

  it("reports the sandbox requirements and rule sets a runtime rule set adds", () => {
    const configPath = writeConfig({ config });
    const draft = openBuilder({ configPath });
    const edited = editProfileDraft({
      draft,
      definition: {
        ...draft.definition,
        extends: [...(draft.definition.extends ?? []), "ruleset:vitest"],
      },
    });
    const prepared = validateProfileAuthoringCommit({
      fallback: policyConfig,
      configPath,
      draft: edited,
    });
    const { fields } = effectiveProfileDiff({
      fallback: policyConfig,
      draft: edited,
      prepared,
    });
    const before = loadProfileConfig({ configPath, fallback: policyConfig })
      .profiles.builder?.runtime;
    const after = prepared.resolvedConfig.profiles.builder?.runtime;
    const requirements = fields.find(({ field }) => field === "requirements");
    expect(requirements).toEqual({
      field: "requirements",
      before: before?.requirements,
      after: after?.requirements,
    });
    expect(requirements?.after).not.toEqual(requirements?.before);
    expect(fields.find(({ field }) => field === "ruleSets")).toEqual({
      field: "ruleSets",
      before: before?.ruleSets,
      after: after?.ruleSets,
    });
    expect(after?.ruleSets).toContain("ruleset:vitest");
    expect(before?.ruleSets).not.toContain("ruleset:vitest");
  });

  it("reports a new profile with no previous name", () => {
    const configPath = writeConfig({ config });
    const draft = createProfileAuthoringDraft({
      activeProfile: "builder",
      startupCwd: process.cwd(),
      existingNames: new Set(["builder"]),
    });
    const edited = editProfileDraft({
      draft,
      definition: { ...draft.definition, description: "A child profile" },
    });
    const diff = effectiveProfileDiff({
      fallback: policyConfig,
      draft: edited,
      prepared: validateProfileAuthoringCommit({
        fallback: policyConfig,
        configPath,
        draft: edited,
      }),
    });
    expect(diff.previousProfile).toBeUndefined();
    expect(diff.rules.every((change) => change.removed.length === 0)).toBe(
      true,
    );
    expect(diff.rules.length).toBeGreaterThan(0);
  });

  it("refuses an invalid edit before any validation or commit", () => {
    const configPath = writeConfig({ config });
    const draft = openBuilder({ configPath });
    expect(() =>
      editProfileDraft({
        draft,
        definition: { ...draft.definition, writePaths: [{ pattern: "x" }] },
      }),
    ).toThrow(/Invalid edit to profile draft 'builder'/);
  });

  it("refuses to commit over a revision it did not review", () => {
    const configPath = writeConfig({ config });
    const draft = openBuilder({ configPath });
    const prepared = validateProfileAuthoringCommit({
      fallback: policyConfig,
      configPath,
      draft,
    });
    const external = structuredClone(config);
    external.profiles.builder.description = "Changed elsewhere";
    fs.writeFileSync(configPath, JSON.stringify(external));
    const before = fs.readFileSync(configPath, "utf8");
    expect(() =>
      applyProfileAuthoringCommit({
        fallback: policyConfig,
        configPath,
        expectedRevision: prepared.sourceRevision,
        draft: editProfileDraft({
          draft,
          definition: { ...draft.definition, writePaths: [reviewNote] },
        }),
      }),
    ).toThrow(ProfileConfigConflictError);
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
  });
});
