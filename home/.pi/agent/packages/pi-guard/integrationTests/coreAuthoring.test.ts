import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyProfileAuthoringCommit,
  BeforeSourceUnresolvableError,
  createProfileAuthoringDraft,
  createProfileEditDraft,
  editProfileDraft,
  effectiveProfileDiff,
  validateProfileAuthoringCommit,
} from "../modules/core.lib";
import {
  loadProfileConfig,
  loadProfileConfigSnapshot,
  loadRawProfileConfig,
  ProfileConfigConflictError,
} from "../modules/profileConfig";
import type { ProfileConfigFile } from "../modules/policyHelpers";
import {
  installProfileUpdateFixture,
  writeConfig,
} from "./support/profileUpdateTestSupport";
import { thrownBy } from "./support/thrownBy";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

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
      runtimeInputs: piRuntimeInputs({}),
      configPath,
      draft: edited,
    });
    expect(
      effectiveProfileDiff({
        runtimeInputs: piRuntimeInputs({}),
        draft: edited,
        prepared,
      }),
    ).toEqual({
      profile: "builder",
      previousProfile: "builder",
      rules: [{ section: "writePaths", added: [reviewNote], removed: [] }],
      fields: [],
      extendingProfiles: [],
    });

    applyProfileAuthoringCommit({
      runtimeInputs: piRuntimeInputs({}),
      configPath,
      expectedRevision: prepared.sourceRevision,
      draft: edited,
    });
    const committed = loadProfileConfig({
      configPath,
      runtimeInputs: piRuntimeInputs({}),
    }).profiles.builder?.policy;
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
      runtimeInputs: piRuntimeInputs({}),
      draft: edited,
      prepared: validateProfileAuthoringCommit({
        runtimeInputs: piRuntimeInputs({}),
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
        runtimeInputs: piRuntimeInputs({}),
        draft: edited,
        prepared: validateProfileAuthoringCommit({
          runtimeInputs: piRuntimeInputs({}),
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
      runtimeInputs: piRuntimeInputs({}),
      configPath,
      draft: edited,
    });
    const { fields } = effectiveProfileDiff({
      runtimeInputs: piRuntimeInputs({}),
      draft: edited,
      prepared,
    });
    const before = loadProfileConfig({
      configPath,
      runtimeInputs: piRuntimeInputs({}),
    }).profiles.builder?.runtime;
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

  // D23: the trusted UI reviews every profile an edit changes, so a profile
  // that inherits the edited one is reported with its own effective change.
  it("reports each profile that extends the edited one, directly or not", () => {
    const configPath = writeConfig({
      config: {
        ...config,
        profiles: {
          ...config.profiles,
          child: { description: "Extends builder", extends: ["builder"] },
          grandchild: { description: "Extends child", extends: ["child"] },
          sibling: {
            description: "Extends what builder extends",
            extends: ["builtin:default"],
          },
        },
      },
    });
    const draft = openBuilder({ configPath });
    const edited = editProfileDraft({
      draft,
      definition: { ...draft.definition, writePaths: [reviewNote] },
    });
    const diff = effectiveProfileDiff({
      runtimeInputs: piRuntimeInputs({}),
      draft: edited,
      prepared: validateProfileAuthoringCommit({
        runtimeInputs: piRuntimeInputs({}),
        configPath,
        draft: edited,
      }),
    });
    const inherited = {
      rules: [{ section: "writePaths", added: [reviewNote], removed: [] }],
      fields: [],
    };
    expect(diff.extendingProfiles).toEqual(
      expect.arrayContaining([
        { profile: "child", ...inherited },
        { profile: "grandchild", ...inherited },
      ]),
    );
    expect(diff.extendingProfiles).toHaveLength(2);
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
      runtimeInputs: piRuntimeInputs({}),
      draft: edited,
      prepared: validateProfileAuthoringCommit({
        runtimeInputs: piRuntimeInputs({}),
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

  describe("on a profile file that does not exist yet", () => {
    function createDraftFor({
      configPath,
    }: {
      readonly configPath: string;
    }): ReturnType<typeof editProfileDraft> {
      expect(fs.existsSync(configPath)).toBe(false);
      const created = createProfileAuthoringDraft({
        activeProfile: "builtin:default",
        startupCwd: process.cwd(),
        existingNames: new Set(),
      });
      return editProfileDraft({
        draft: created,
        definition: { ...created.definition, description: "The first profile" },
      });
    }

    function absentConfigPath(): string {
      const configPath = writeConfig({ config });
      fs.rmSync(configPath);
      return configPath;
    }

    it("commits the first profile", () => {
      const configPath = absentConfigPath();
      const draft = createDraftFor({ configPath });

      applyProfileAuthoringCommit({
        runtimeInputs: piRuntimeInputs({}),
        configPath,
        draft,
      });

      expect(loadRawProfileConfig({ configPath })?.profiles).toHaveProperty(
        draft.name,
      );
    });

    it("commits against the revision a snapshot of the absent file reported", () => {
      const configPath = absentConfigPath();
      const draft = createDraftFor({ configPath });
      const { sourceRevision } = loadProfileConfigSnapshot({
        runtimeInputs: piRuntimeInputs({}),
        configPath,
      });

      applyProfileAuthoringCommit({
        runtimeInputs: piRuntimeInputs({}),
        configPath,
        draft,
        expectedRevision: sourceRevision,
      });

      expect(loadRawProfileConfig({ configPath })?.profiles).toHaveProperty(
        draft.name,
      );
    });
  });

  // A rename rewrites the names that refer to the renamed profile, so a
  // profile extending it resolves exactly as before.
  it("reports no extending change when a rename keeps what extends it", () => {
    const configPath = writeConfig({
      config: {
        ...config,
        profiles: {
          ...config.profiles,
          child: { description: "Extends builder", extends: ["builder"] },
        },
      },
    });
    const renamed = { ...openBuilder({ configPath }), name: "renamed" };
    const diff = effectiveProfileDiff({
      runtimeInputs: piRuntimeInputs({}),
      draft: renamed,
      prepared: validateProfileAuthoringCommit({
        runtimeInputs: piRuntimeInputs({}),
        configPath,
        draft: renamed,
      }),
    });
    expect(diff).toMatchObject({
      profile: renamed.name,
      previousProfile: "builder",
    });
    expect(diff.extendingProfiles).toEqual([]);
  });

  describe("when the source the draft was validated against does not resolve", () => {
    const missingParent = "missing-parent";
    const unresolvableConfig = {
      ...config,
      profiles: {
        ...config.profiles,
        child: {
          description: "Extends a profile the file does not define",
          extends: [missingParent],
        },
      },
    } satisfies ProfileConfigFile;

    function diffError({
      configPath,
      draft,
    }: {
      readonly configPath: string;
      readonly draft: Parameters<typeof effectiveProfileDiff>[0]["draft"];
    }): unknown {
      const prepared = validateProfileAuthoringCommit({
        runtimeInputs: piRuntimeInputs({}),
        configPath,
        draft,
      });
      return thrownBy({
        run: () =>
          effectiveProfileDiff({
            runtimeInputs: piRuntimeInputs({}),
            draft,
            prepared,
          }),
      });
    }

    it("refuses a create draft that adds the missing parent with a typed error", () => {
      const configPath = writeConfig({ config: unresolvableConfig });
      const created = createProfileAuthoringDraft({
        activeProfile: "builder",
        startupCwd: process.cwd(),
        existingNames: new Set(Object.keys(unresolvableConfig.profiles)),
      });
      const draft = editProfileDraft({
        draft: { ...created, name: missingParent },
        definition: {
          ...created.definition,
          description: "Defines the parent child names",
        },
      });
      const error = diffError({ configPath, draft });
      expect(error).toBeInstanceOf(BeforeSourceUnresolvableError);
      expect(error).toMatchObject({ configPath });
      expect(error).toHaveProperty("cause", expect.any(Error));
    });

    it("refuses an edit draft that repairs the broken extends the same way", () => {
      const configPath = writeConfig({ config: unresolvableConfig });
      const definition = loadRawProfileConfig({ configPath })?.profiles.child;
      if (definition === undefined) throw new Error("child did not load");
      const draft = editProfileDraft({
        draft: createProfileEditDraft({ name: "child", definition }),
        definition: { ...definition, extends: ["builder"] },
      });
      const error = diffError({ configPath, draft });
      expect(error).toBeInstanceOf(BeforeSourceUnresolvableError);
      expect(error).toMatchObject({ configPath });
      expect(error).toHaveProperty("cause", expect.any(Error));
    });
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
      runtimeInputs: piRuntimeInputs({}),
      configPath,
      draft,
    });
    const external = structuredClone(config);
    external.profiles.builder.description = "Changed elsewhere";
    fs.writeFileSync(configPath, JSON.stringify(external));
    const before = fs.readFileSync(configPath, "utf8");
    expect(() =>
      applyProfileAuthoringCommit({
        runtimeInputs: piRuntimeInputs({}),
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
