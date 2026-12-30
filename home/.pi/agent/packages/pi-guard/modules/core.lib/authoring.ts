/**
 * The UI-free authoring seam (Phase 3 step 6): open a draft, edit its rules
 * through the rule-editor domain, validate it against the current file,
 * compute the effective change, and commit. Pi's TUI and a future trusted
 * UI drive the same functions; the daemon will own the commit (D21, D23).
 */
import {
  loadProfileConfigSource,
  type PreparedProfileAuthoringCommit,
} from "../profileConfig";
import type { ProfileAuthoringDraft } from "../profileAuthoringModel";
import type { ResolvedProfile } from "../policyHelpers";
import type { RuntimeInputs } from "../runtimeInputs";

type RuleSections = Pick<
  ResolvedProfile["policy"],
  "readPaths" | "writePaths" | "protectedPathRules"
>;
type DiffedRule =
  | NonNullable<RuleSections[keyof RuleSections]>[number]
  | NonNullable<ResolvedProfile["policy"]["tools"][string]>[number];

/** Rules a section gained or lost, compared as values. */
type RuleSectionChange = {
  /** `readPaths`, `writePaths`, `protectedPathRules`, or `tools.<name>`. */
  readonly section: string;
  readonly added: readonly DiffedRule[];
  readonly removed: readonly DiffedRule[];
};

/** A non-rule setting whose resolved value changed. */
type FieldChange = {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
};

/** How one profile's resolved policy changes. */
type ResolvedProfileChange = {
  readonly profile: string;
  readonly rules: readonly RuleSectionChange[];
  readonly fields: readonly FieldChange[];
};

/**
 * The change a draft makes to its profile's resolved policy, inherited
 * rules included: what the user approves, not how the file text changes.
 */
export type EffectiveProfileDiff = ResolvedProfileChange & {
  /** The profile's name before the draft; absent when it creates one. */
  readonly previousProfile: string | undefined;
  /**
   * Every other profile whose resolved policy the draft changes: those that
   * extend the edited profile, directly or through another (D23). Profiles
   * the draft leaves unchanged are not listed.
   */
  readonly extendingProfiles: readonly ResolvedProfileChange[];
};

const ruleSectionNames = [
  "readPaths",
  "writePaths",
  "protectedPathRules",
] as const satisfies ReadonlyArray<keyof RuleSections>;

/** Each value's multiset difference, keyed by its JSON form. */
function ruleDifference({
  from,
  without,
}: {
  readonly from: readonly DiffedRule[];
  readonly without: readonly DiffedRule[];
}): DiffedRule[] {
  const remaining = new Map<string, number>();
  for (const rule of without) {
    const key = JSON.stringify(rule);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  return from.filter((rule) => {
    const key = JSON.stringify(rule);
    const count = remaining.get(key) ?? 0;
    if (count === 0) return true;
    remaining.set(key, count - 1);
    return false;
  });
}

function sectionChange({
  section,
  before,
  after,
}: {
  readonly section: string;
  readonly before: readonly DiffedRule[];
  readonly after: readonly DiffedRule[];
}): RuleSectionChange[] {
  const added = ruleDifference({ from: after, without: before });
  const removed = ruleDifference({ from: before, without: after });
  return added.length + removed.length === 0
    ? []
    : [{ section, added, removed }];
}

/** Compare two resolved profiles; `before` is absent for a new profile. */
function diffResolvedProfiles({
  before,
  after,
}: {
  readonly before: ResolvedProfile | undefined;
  readonly after: ResolvedProfile;
}): Pick<EffectiveProfileDiff, "rules" | "fields"> {
  const beforePolicy = before?.policy;
  const toolNames = [
    ...new Set([
      ...Object.keys(beforePolicy?.tools ?? {}),
      ...Object.keys(after.policy.tools),
    ]),
  ].sort();
  const rules = [
    ...ruleSectionNames.flatMap((section) =>
      sectionChange({
        section,
        before: beforePolicy?.[section] ?? [],
        after: after.policy[section] ?? [],
      }),
    ),
    ...toolNames.flatMap((toolName) =>
      sectionChange({
        section: `tools.${toolName}`,
        before:
          beforePolicy && Object.hasOwn(beforePolicy.tools, toolName)
            ? (beforePolicy.tools[toolName] ?? [])
            : [],
        after: Object.hasOwn(after.policy.tools, toolName)
          ? (after.policy.tools[toolName] ?? [])
          : [],
      }),
    ),
  ];
  // Keyed by type: a new policy or runtime field fails to compile until the
  // diff reports it. Provenance only explains requirements, so it is left out.
  const policySettings = {
    description: [beforePolicy?.description, after.policy.description],
    color: [beforePolicy?.color, after.policy.color],
    emoji: [beforePolicy?.emoji, after.policy.emoji],
    promptFile: [beforePolicy?.promptFile, after.policy.promptFile],
    sandbox: [beforePolicy?.sandbox, after.policy.sandbox],
    toolPathArguments: [
      beforePolicy?.toolPathArguments,
      after.policy.toolPathArguments,
    ],
  } satisfies Record<
    Exclude<
      keyof ResolvedProfile["policy"],
      (typeof ruleSectionNames)[number] | "tools"
    >,
    readonly [unknown, unknown]
  >;
  const runtimeSettings = {
    implicitAskDecision: [
      before?.runtime.implicitAskDecision,
      after.runtime.implicitAskDecision,
    ],
    // A runtime rule set's requirement adds writable sandbox roots.
    requirements: [before?.runtime.requirements, after.runtime.requirements],
    // The shipped rule sets selected, which also choose sandbox-denial hints.
    ruleSets: [before?.runtime.ruleSets, after.runtime.ruleSets],
  } satisfies Record<
    Exclude<keyof ResolvedProfile["runtime"], "provenance">,
    readonly [unknown, unknown]
  >;
  const settings = { ...policySettings, ...runtimeSettings };
  const fields = Object.entries(settings)
    .filter(
      ([, [previous, next]]) =>
        JSON.stringify(previous) !== JSON.stringify(next),
    )
    .map(([field, [previous, next]]) => ({
      field,
      before: previous,
      after: next,
    }));
  return { rules, fields };
}

/**
 * The source a draft was validated against does not resolve on its own, so
 * there is no before-profile to diff against: for example, a draft that
 * adds the missing `extends` parent another profile already names. The
 * draft itself may still be valid; a UI can show it without a diff.
 */
export class BeforeSourceUnresolvableError extends Error {
  readonly configPath: string;

  constructor({
    configPath,
    cause,
  }: {
    readonly configPath: string;
    readonly cause: unknown;
  }) {
    super(
      `The profile source the draft was validated against does not resolve, so it has no effective diff: ${configPath}`,
      { cause },
    );
    this.name = "BeforeSourceUnresolvableError";
    this.configPath = configPath;
  }
}

function loadBeforeSource({
  runtimeInputs,
  prepared,
}: {
  readonly runtimeInputs: RuntimeInputs;
  readonly prepared: PreparedProfileAuthoringCommit;
}): ReturnType<typeof loadProfileConfigSource> {
  try {
    return loadProfileConfigSource({
      runtimeInputs,
      configPath: prepared.configPath,
      source: prepared.source,
      lintConflicts: false,
    });
  } catch (cause) {
    throw new BeforeSourceUnresolvableError({
      configPath: prepared.configPath,
      cause,
    });
  }
}

/**
 * The effective change a validated draft makes: its profile, and every
 * profile that extends it, resolved from the source it was validated
 * against and from the updated source. Throws
 * `BeforeSourceUnresolvableError` when that source does not resolve.
 */
export function effectiveProfileDiff({
  runtimeInputs,
  draft,
  prepared,
}: {
  readonly runtimeInputs: RuntimeInputs;
  readonly draft: ProfileAuthoringDraft;
  /** From `validateProfileAuthoringCommit` for the same draft. */
  readonly prepared: PreparedProfileAuthoringCommit;
}): EffectiveProfileDiff {
  const previousProfile =
    draft.mode === "edit" ? draft.originalName : undefined;
  const beforeConfig = loadBeforeSource({ runtimeInputs, prepared });
  const before =
    previousProfile === undefined
      ? undefined
      : beforeConfig.profiles[previousProfile];
  if (previousProfile !== undefined && before === undefined)
    throw new Error(
      `Profile '${previousProfile}' is not in the source the draft was validated against`,
    );
  const after = prepared.resolvedConfig.profiles[prepared.profile];
  if (after === undefined)
    throw new Error(
      `Profile '${prepared.profile}' was prepared but could not be resolved`,
    );
  // A draft changes only its own declaration (a rename also rewrites the
  // names that refer to it), so any other profile whose resolution changes
  // reaches the edited profile through `extends`.
  const extendingProfiles = Object.entries(prepared.resolvedConfig.profiles)
    .filter(([profile]) => profile !== prepared.profile)
    .flatMap(([profile, resolved]): ResolvedProfileChange[] => {
      const unchanged = beforeConfig.profiles[profile];
      if (unchanged === undefined)
        throw new Error(
          `Profile '${profile}' appeared although the draft only changes '${prepared.profile}'`,
        );
      const change = diffResolvedProfiles({
        before: unchanged,
        after: resolved,
      });
      return change.rules.length + change.fields.length === 0
        ? []
        : [{ profile, ...change }];
    });
  return {
    profile: prepared.profile,
    previousProfile,
    ...diffResolvedProfiles({ before, after }),
    extendingProfiles,
  };
}
