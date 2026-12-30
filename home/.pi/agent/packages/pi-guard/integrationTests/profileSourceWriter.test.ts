import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendCustomToolRules,
  applyProfileAuthoringCommit,
  applyProfileRuleChanges,
  createProfileEditDraft,
  editProfileDraft,
  ProfileConfigConflictError,
  profileSourceRevision,
  type ProfileSourceWriter,
} from "../modules/core.lib";
import {
  loadProfileConfig,
  loadRawProfileConfig,
  profileConfigLockSettings,
} from "../modules/profileConfig";
import type {
  CustomToolRule,
  ProfileConfigFile,
} from "../modules/policyHelpers";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import {
  installProfileUpdateFixture,
  writeConfig,
} from "./support/profileUpdateTestSupport";
import { thrownBy } from "./support/thrownBy";

installProfileUpdateFixture({});

// A caller-supplied writer replaces the lockfile writer on all three commit
// paths. This one is a minimal real implementation (temp file and rename, no
// lock), the shape the daemon's single-threaded writer takes; the daemon's own
// durable writer is exercised with the daemon store.
const config = {
  defaultProfile: "builder",
  profiles: {
    builder: {
      description: "Builds the project",
      extends: ["builtin:default"],
    },
  },
} satisfies ProfileConfigFile;
const reviewNote = { pattern: "notes/**", decision: "ask" } as const;
const deployRule = {
  decision: "allow",
  match: { environment: "prod" },
} satisfies CustomToolRule;

const bashChange = {
  kind: "bash",
  pattern: "echo writer-seam",
  decision: "allow",
} as const;

type RecordedWriter = {
  readonly writer: ProfileSourceWriter;
  readonly runs: { readonly count: number; readonly writes: number };
};

function atomicWriter(): RecordedWriter {
  const runs = { count: 0, writes: 0 };
  const writer: ProfileSourceWriter = {
    run: ({ configPath, operation }) => {
      runs.count += 1;
      return operation({
        assertExclusive: () => undefined,
        write: ({ source, expectedRevision }) => {
          const current = fs.existsSync(configPath)
            ? fs.readFileSync(configPath, "utf8")
            : undefined;
          if (
            expectedRevision !== undefined &&
            profileSourceRevision({ source: current }) !== expectedRevision
          )
            throw new ProfileConfigConflictError(configPath);
          const temporaryPath = `${configPath}.writer-test.tmp`;
          fs.writeFileSync(temporaryPath, source, "utf8");
          fs.renameSync(temporaryPath, configPath);
          runs.writes += 1;
        },
      });
    },
  };
  return { writer, runs };
}

function lockFilesBesides({
  configPath,
}: {
  readonly configPath: string;
}): readonly string[] {
  return fs
    .readdirSync(path.dirname(configPath))
    .filter(
      (name) =>
        name.endsWith(profileConfigLockSettings.suffix) ||
        name.includes(profileConfigLockSettings.ownerSuffix),
    );
}

function builderPolicy({ configPath }: { readonly configPath: string }) {
  const policy = loadProfileConfig({
    configPath,
    runtimeInputs: piRuntimeInputs({}),
  }).profiles.builder?.policy;
  if (policy === undefined) throw new Error("builder did not load");
  return policy;
}

describe("a caller-supplied profile source writer", () => {
  it("commits an authoring draft without the lockfile writer's files", () => {
    const configPath = writeConfig({ config });
    const { writer, runs } = atomicWriter();
    const definition = loadRawProfileConfig({ configPath })?.profiles.builder;
    if (definition === undefined) throw new Error("builder did not load");
    const draft = editProfileDraft({
      draft: createProfileEditDraft({ name: "builder", definition }),
      definition: { ...definition, writePaths: [reviewNote] },
    });

    applyProfileAuthoringCommit({
      runtimeInputs: piRuntimeInputs({}),
      configPath,
      draft,
      writer,
    });

    expect(builderPolicy({ configPath }).writePaths).toContainEqual(reviewNote);
    expect(runs).toEqual({ count: 1, writes: 1 });
    expect(lockFilesBesides({ configPath })).toEqual([]);
  });

  it("applies rule changes through it", () => {
    const configPath = writeConfig({ config });
    const { writer, runs } = atomicWriter();

    applyProfileRuleChanges({
      runtimeInputs: piRuntimeInputs({}),
      configPath,
      target: { mode: "update", profile: "builder" },
      changes: [bashChange],
      writer,
    });

    expect(
      builderPolicy({ configPath }).tools?.bash?.some(
        ({ pattern }) => pattern === bashChange.pattern,
      ),
    ).toBe(true);
    expect(runs).toEqual({ count: 1, writes: 1 });
    expect(lockFilesBesides({ configPath })).toEqual([]);
  });

  it("appends custom-tool rules through it and reports a stale revision", () => {
    const configPath = writeConfig({ config });
    const { writer, runs } = atomicWriter();
    const staleRevision = profileSourceRevision({
      source: fs.readFileSync(configPath, "utf8"),
    });
    const request = {
      runtimeInputs: piRuntimeInputs({}),
      configPath,
      expectedRevision: staleRevision,
      profile: "builder",
      toolName: "deploy",
      rules: [deployRule],
      writer,
    };

    expect(appendCustomToolRules(request)).toEqual({ status: "committed" });
    expect(builderPolicy({ configPath }).tools?.deploy).toContainEqual(
      deployRule,
    );
    // The first append changed the source, so the same revision is stale and
    // nothing more is written.
    expect(appendCustomToolRules(request)).toEqual({ status: "stale" });
    expect(runs.writes).toBe(1);
    expect(lockFilesBesides({ configPath })).toEqual([]);
  });

  it("surfaces the writer's own conflict, leaving the source unchanged", () => {
    const configPath = writeConfig({ config });
    const { writer } = atomicWriter();
    const before = fs.readFileSync(configPath, "utf8");
    const definition = loadRawProfileConfig({ configPath })?.profiles.builder;
    if (definition === undefined) throw new Error("builder did not load");
    const draft = editProfileDraft({
      draft: createProfileEditDraft({ name: "builder", definition }),
      definition: { ...definition, writePaths: [reviewNote] },
    });

    const error = thrownBy({
      run: () =>
        applyProfileAuthoringCommit({
          runtimeInputs: piRuntimeInputs({}),
          configPath,
          draft,
          expectedRevision: profileSourceRevision({ source: "stale" }),
          writer,
        }),
    });

    expect(error).toBeInstanceOf(ProfileConfigConflictError);
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
  });
});
