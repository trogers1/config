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
import type { PolicyConfig, ResolvedProfile } from "../policyHelpers";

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

/**
 * The change a draft makes to its profile's resolved policy, inherited
 * rules included: what the user approves, not how the file text changes.
 */
export type EffectiveProfileDiff = {
  readonly profile: string;
  /** The profile's name before the draft; absent when it creates one. */
  readonly previousProfile: string | undefined;
  readonly rules: readonly RuleSectionChange[];
  readonly fields: readonly FieldChange[];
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
 * The effective change a validated draft makes: its profile resolved from
 * the source it was validated against, and from the updated source.
 */
export function effectiveProfileDiff({
  fallback,
  draft,
  prepared,
}: {
  readonly fallback: PolicyConfig;
  readonly draft: ProfileAuthoringDraft;
  /** From `validateProfileAuthoringCommit` for the same draft. */
  readonly prepared: PreparedProfileAuthoringCommit;
}): EffectiveProfileDiff {
  const previousProfile =
    draft.mode === "edit" ? draft.originalName : undefined;
  const before =
    previousProfile === undefined
      ? undefined
      : loadProfileConfigSource({
          fallback,
          configPath: prepared.configPath,
          source: prepared.source,
          lintConflicts: false,
        }).profiles[previousProfile];
  if (previousProfile !== undefined && before === undefined)
    throw new Error(
      `Profile '${previousProfile}' is not in the source the draft was validated against`,
    );
  const after = prepared.resolvedConfig.profiles[prepared.profile];
  if (after === undefined)
    throw new Error(
      `Profile '${prepared.profile}' was prepared but could not be resolved`,
    );
  return {
    profile: prepared.profile,
    previousProfile,
    ...diffResolvedProfiles({ before, after }),
  };
}
