/**
 * The UI-free authoring seam (Phase 3 step 6): open a draft, edit its rules
 * through the rule-editor domain, validate it against the current file,
 * compute the effective change, and commit. Pi's TUI and a future trusted
 * UI drive the same functions; the daemon will own the commit (D21, D23).
 */
import {
  loadProfileConfigSource,
  type PreparedProfileAuthoringCommit,
  type ProfileConfigSnapshot,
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

/**
 * A rule and its index in its resolved section: of the new policy when it was
 * added, of the old one when it was removed. Between rules of equal
 * specificity the later one wins, so where it is can decide.
 */
type PlacedRule = { readonly rule: DiffedRule; readonly index: number };

/** Rules a section gained or lost, compared as values. */
type RuleSectionChange = {
  /** `readPaths`, `writePaths`, `protectedPathRules`, or `tools.<name>`. */
  readonly section: string;
  readonly added: readonly PlacedRule[];
  readonly removed: readonly PlacedRule[];
  /**
   * Set when the rules both sides hold come in another order. Between rules
   * of equal specificity the later one wins, so an order change can change a
   * decision with nothing added or removed.
   */
  readonly reordered?: true;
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

/**
 * How one user profile changes between two sources. An `added` one has no
 * before, and a `removed` one no after.
 */
type ProfileSourceChange = ResolvedProfileChange & {
  readonly change: "added" | "removed" | "changed";
  /**
   * The profile's own declaration is the same on both sides: the change comes
   * only through `extends`, from another profile or a custom rule set.
   */
  readonly inheritedOnly: boolean;
};

/**
 * Everything that differs between two whole profile sources in what sessions
 * get: resolved policies, and how a session's profile is chosen.
 */
export type ProfileSourceDiff = {
  readonly defaultProfile: {
    readonly before: string | undefined;
    readonly after: string;
  };
  /**
   * Every directory-glob declaration on each side, in source order, which
   * breaks ties between matches; `undefined` when neither changed.
   */
  readonly directoryGlobs:
    | {
        readonly before: ProfileConfigSnapshot["directoryGlobDeclarations"];
        readonly after: ProfileConfigSnapshot["directoryGlobDeclarations"];
      }
    | undefined;
  /** The user profiles whose resolved policy differs; no others. */
  readonly profiles: readonly ProfileSourceChange[];
};

const ruleSectionNames = [
  "readPaths",
  "writePaths",
  "protectedPathRules",
] as const satisfies ReadonlyArray<keyof RuleSections>;

/**
 * `from` as a multiset, split by whether `other` holds each value too, keyed
 * by its JSON form.
 */
function splitRules({
  from,
  other,
}: {
  readonly from: readonly DiffedRule[];
  readonly other: readonly DiffedRule[];
}): { readonly only: PlacedRule[]; readonly shared: string[] } {
  const remaining = new Map<string, number>();
  for (const rule of other) {
    const key = JSON.stringify(rule);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const only: PlacedRule[] = [];
  const shared: string[] = [];
  for (const [index, rule] of from.entries()) {
    const key = JSON.stringify(rule);
    const count = remaining.get(key) ?? 0;
    if (count === 0) only.push({ rule, index });
    else {
      remaining.set(key, count - 1);
      shared.push(key);
    }
  }
  return { only, shared };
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
  const { only: added, shared: sharedAfter } = splitRules({
    from: after,
    other: before,
  });
  const { only: removed, shared: sharedBefore } = splitRules({
    from: before,
    other: after,
  });
  const reordered = sharedAfter.some(
    (rule, index) => rule !== sharedBefore[index],
  );
  return added.length + removed.length === 0 && !reordered
    ? []
    : [{ section, added, removed, ...(reordered && { reordered }) }];
}

function toolRules({
  policy,
  toolName,
}: {
  readonly policy: ResolvedProfile["policy"] | undefined;
  readonly toolName: string;
}): readonly DiffedRule[] {
  return policy !== undefined && Object.hasOwn(policy.tools, toolName)
    ? (policy.tools[toolName] ?? [])
    : [];
}

/**
 * Compare two resolved profiles; `before` is absent for a new profile, and
 * `after` for a removed one.
 */
function diffResolvedProfiles({
  before,
  after,
}: {
  readonly before: ResolvedProfile | undefined;
  readonly after: ResolvedProfile | undefined;
}): Pick<ResolvedProfileChange, "rules" | "fields"> {
  const beforePolicy = before?.policy;
  const afterPolicy = after?.policy;
  const toolNames = [
    ...new Set([
      ...Object.keys(beforePolicy?.tools ?? {}),
      ...Object.keys(afterPolicy?.tools ?? {}),
    ]),
  ].sort();
  const rules = [
    ...ruleSectionNames.flatMap((section) =>
      sectionChange({
        section,
        before: beforePolicy?.[section] ?? [],
        after: afterPolicy?.[section] ?? [],
      }),
    ),
    ...toolNames.flatMap((toolName) =>
      sectionChange({
        section: `tools.${toolName}`,
        before: toolRules({ policy: beforePolicy, toolName }),
        after: toolRules({ policy: afterPolicy, toolName }),
      }),
    ),
  ];
  // Keyed by type: a new policy or runtime field fails to compile until the
  // diff reports it. Provenance only explains requirements, so it is left out.
  const policySettings = {
    description: [beforePolicy?.description, afterPolicy?.description],
    color: [beforePolicy?.color, afterPolicy?.color],
    emoji: [beforePolicy?.emoji, afterPolicy?.emoji],
    promptFile: [beforePolicy?.promptFile, afterPolicy?.promptFile],
    sandbox: [beforePolicy?.sandbox, afterPolicy?.sandbox],
    toolPathArguments: [
      beforePolicy?.toolPathArguments,
      afterPolicy?.toolPathArguments,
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
      after?.runtime.implicitAskDecision,
    ],
    // A runtime rule set's requirement adds writable sandbox roots.
    requirements: [before?.runtime.requirements, after?.runtime.requirements],
    // The shipped rule sets selected, which also choose sandbox-denial hints.
    ruleSets: [before?.runtime.ruleSets, after?.runtime.ruleSets],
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

function isUnchanged({
  change,
}: {
  readonly change: Pick<ResolvedProfileChange, "rules" | "fields">;
}): boolean {
  return change.rules.length + change.fields.length === 0;
}

/** A snapshot's user profiles by name: how each is declared and what it gives. */
function userProfiles({
  snapshot,
}: {
  readonly snapshot: ProfileConfigSnapshot | undefined;
}) {
  return new Map(
    snapshot?.declarations.map(({ profile, definition }) => [
      profile,
      { definition, resolved: snapshot.config.profiles[profile] },
    ]),
  );
}

/**
 * Everything a new whole source changes. `before` is absent when there is no
 * trusted source to compare with: every user profile is then `added`. Both
 * snapshots must be loaded for the same runtime inputs; the shipped profiles
 * are then the same on both sides and are not listed.
 */
export function profileSourceDiff({
  before,
  after,
}: {
  readonly before: ProfileConfigSnapshot | undefined;
  readonly after: ProfileConfigSnapshot;
}): ProfileSourceDiff {
  const previousProfiles = userProfiles({ snapshot: before });
  const nextProfiles = userProfiles({ snapshot: after });
  const names = new Set([...nextProfiles.keys(), ...previousProfiles.keys()]);
  const profiles = [...names].flatMap((profile): ProfileSourceChange[] => {
    const previous = previousProfiles.get(profile);
    const next = nextProfiles.get(profile);
    const change = diffResolvedProfiles({
      before: previous?.resolved,
      after: next?.resolved,
    });
    if (previous !== undefined && next !== undefined && isUnchanged({ change }))
      return [];
    return [
      {
        profile,
        change:
          previous === undefined
            ? "added"
            : next === undefined
              ? "removed"
              : "changed",
        inheritedOnly:
          JSON.stringify(previous?.definition) ===
          JSON.stringify(next?.definition),
        ...change,
      },
    ];
  });
  const globs = {
    before: before?.directoryGlobDeclarations ?? [],
    after: after.directoryGlobDeclarations,
  };
  return {
    defaultProfile: {
      before: before?.config.defaultProfile,
      after: after.config.defaultProfile,
    },
    directoryGlobs:
      JSON.stringify(globs.before) === JSON.stringify(globs.after)
        ? undefined
        : globs,
    profiles,
  };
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
      return isUnchanged({ change }) ? [] : [{ profile, ...change }];
    });
  return {
    profile: prepared.profile,
    previousProfile,
    ...diffResolvedProfiles({ before, after }),
    extendingProfiles,
  };
}
