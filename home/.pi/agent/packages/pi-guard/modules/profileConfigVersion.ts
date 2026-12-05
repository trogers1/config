import {
  currentProfileConfigVersion,
  parseOrThrow,
  profileConfigFileSchema,
  type ProfileConfigFile,
} from "./policyHelpers";

/**
 * One breaking profile-file change and how to carry a file across it (D22).
 * The daemon proposes the result as a reviewed diff; Guard never applies a
 * migration silently.
 */
type ProfileConfigMigration = {
  readonly from: number;
  readonly to: number;
  readonly description: string;
  readonly migrate: ({
    config,
  }: {
    readonly config: Readonly<Record<string, unknown>>;
  }) => Record<string, unknown>;
};

/** Error raised for a version this Guard cannot read as it is. */
export class ProfileConfigVersionError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The rule arrays of a profile or rule-set definition. */
const ruleSectionKeys = ["readPaths", "writePaths", "protectedPathRules"];

/**
 * Version 1 to 2 (the 2026-11-02 `alternatives` removal): each former
 * alternative is appended to the rule's guidance after a blank line under
 * `Suggested alternatives:`, one `- item` each; blank guidance keeps only
 * the suggestions.
 */
function foldAlternatives({
  rule,
  at,
}: {
  readonly rule: unknown;
  readonly at: string;
}): unknown {
  if (!isRecord(rule) || !Object.hasOwn(rule, "alternatives")) return rule;
  const { alternatives, guidance, ...rest } = rule;
  if (
    !Array.isArray(alternatives) ||
    !alternatives.every((item) => typeof item === "string")
  )
    throw new ProfileConfigVersionError(
      `${at}/alternatives must be an array of strings to migrate`,
    );
  if (guidance !== undefined && typeof guidance !== "string")
    throw new ProfileConfigVersionError(`${at}/guidance must be a string`);
  const suggestions = [
    "Suggested alternatives:",
    ...alternatives.map((item) => `- ${item}`),
  ].join("\n");
  return {
    ...rest,
    guidance:
      guidance !== undefined && guidance.trim().length > 0
        ? `${guidance}\n\n${suggestions}`
        : suggestions,
  };
}

function foldDefinition({
  definition,
  at,
}: {
  readonly definition: unknown;
  readonly at: string;
}): unknown {
  if (!isRecord(definition)) return definition;
  const folded: Record<string, unknown> = { ...definition };
  for (const key of ruleSectionKeys) {
    const rules = definition[key];
    if (Array.isArray(rules))
      folded[key] = rules.map((rule, index) =>
        foldAlternatives({ rule, at: `${at}/${key}/${index}` }),
      );
  }
  const tools = definition.tools;
  if (isRecord(tools))
    folded.tools = Object.fromEntries(
      Object.entries(tools).map(([toolName, rules]) => [
        toolName,
        Array.isArray(rules)
          ? rules.map((rule, index) =>
              foldAlternatives({
                rule,
                at: `${at}/tools/${toolName}/${index}`,
              }),
            )
          : rules,
      ]),
    );
  return folded;
}

function foldSection({
  config,
  section,
}: {
  readonly config: Readonly<Record<string, unknown>>;
  readonly section: "profiles" | "rulesets";
}): Record<string, unknown> {
  const definitions = config[section];
  if (!isRecord(definitions)) return {};
  return {
    [section]: Object.fromEntries(
      Object.entries(definitions).map(([name, definition]) => [
        name,
        foldDefinition({ definition, at: `/${section}/${name}` }),
      ]),
    ),
  };
}

/** Every migration, in order; each carries a file one version forward. */
export const profileConfigMigrations: readonly ProfileConfigMigration[] = [
  {
    from: 1,
    to: 2,
    description:
      "Fold each rule's `alternatives` into its guidance under 'Suggested alternatives:'",
    migrate: ({ config }) => ({
      ...config,
      ...foldSection({ config, section: "profiles" }),
      ...foldSection({ config, section: "rulesets" }),
    }),
  },
] satisfies readonly ProfileConfigMigration[];

/** A file's declared version; a file without one is current. */
function declaredVersion({
  unverifiedConfig,
}: {
  readonly unverifiedConfig: unknown;
}): number {
  if (
    !isRecord(unverifiedConfig) ||
    !Object.hasOwn(unverifiedConfig, "version")
  )
    return currentProfileConfigVersion;
  const { version } = unverifiedConfig;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1)
    throw new ProfileConfigVersionError(
      `/version must be a positive integer, received ${JSON.stringify(version)}`,
    );
  return version;
}

function migrationsFrom({ version }: { readonly version: number }) {
  if (version > currentProfileConfigVersion)
    throw new ProfileConfigVersionError(
      `version ${version} is newer than this Guard supports (${currentProfileConfigVersion}); permissions fail closed until Guard is upgraded`,
    );
  const steps: ProfileConfigMigration[] = [];
  for (let from = version; from < currentProfileConfigVersion; from++) {
    const step = profileConfigMigrations.find(
      (migration) => migration.from === from,
    );
    if (step === undefined)
      throw new ProfileConfigVersionError(`no migration from version ${from}`);
    steps.push(step);
  }
  return steps;
}

/**
 * Refuse a file that is not at the current version: an older one names the
 * migrations it needs, and Guard does not apply them itself (D22).
 */
export function assertCurrentProfileConfigVersion({
  unverifiedConfig,
}: {
  readonly unverifiedConfig: unknown;
}): void {
  const version = declaredVersion({ unverifiedConfig });
  const steps = migrationsFrom({ version });
  if (steps.length > 0)
    throw new ProfileConfigVersionError(
      `version ${version} needs migration to ${currentProfileConfigVersion} before it can be used: ${steps
        .map((step) => `${step.from}→${step.to} ${step.description}`)
        .join("; ")}`,
    );
}

/**
 * Carry a profile file to the current version: the proposal a reviewed
 * migration shows (D22). The result is validated as a current file.
 */
export function migrateProfileConfig({
  unverifiedConfig,
}: {
  readonly unverifiedConfig: unknown;
}): {
  readonly config: ProfileConfigFile;
  readonly applied: readonly string[];
} {
  if (!isRecord(unverifiedConfig))
    throw new ProfileConfigVersionError("a profile file must be an object");
  const steps = migrationsFrom({
    version: declaredVersion({ unverifiedConfig }),
  });
  const migrated = steps.reduce<Record<string, unknown>>(
    (config, step) => step.migrate({ config }),
    { ...unverifiedConfig },
  );
  const config = parseOrThrow({
    unverifiedData:
      steps.length > 0
        ? { ...migrated, version: currentProfileConfigVersion }
        : migrated,
    schema: profileConfigFileSchema,
    message: "Migrated profile file is invalid",
  });
  return {
    config,
    applied: steps.map((step) => step.description),
  };
}
