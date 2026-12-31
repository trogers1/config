import { ownHomeOnlyPattern } from "./canonicalPath";
import { splitUnsandboxedTail, unsandboxedPattern } from "./shell/parse";
import { Type, type Static, type TSchema } from "typebox";
import { Compile, type Validator } from "typebox/compile";
import { Value } from "typebox/value";
import { directoryGlobsSchema, type DirectoryGlobs } from "./directoryGlobs";
import {
  isRuntimeRequirementName,
  runtimeRequirementNames,
  type RuntimeRequirementName,
} from "./runtimeRequirements";

const policyReferencePrefixSchemas = {
  builtinProfile: Type.Literal("builtin:"),
  shippedRuleset: Type.Literal("ruleset:"),
  customRuleset: Type.Literal("customruleset:"),
  transform: Type.Literal("transform:"),
} as const;

export const policyReferencePrefixSchema = Type.Union([
  policyReferencePrefixSchemas.builtinProfile,
  policyReferencePrefixSchemas.shippedRuleset,
  policyReferencePrefixSchemas.customRuleset,
  policyReferencePrefixSchemas.transform,
]);
export type PolicyReferencePrefix = Static<typeof policyReferencePrefixSchema>;
export type PolicyReferenceKind = keyof typeof policyReferencePrefixSchemas;

const reservedProfilePrefixKinds = [
  "builtinProfile",
  "shippedRuleset",
  "customRuleset",
  "transform",
] as const satisfies readonly PolicyReferenceKind[];
const compositionFragmentKinds = [
  "shippedRuleset",
  "customRuleset",
  "transform",
] as const satisfies readonly PolicyReferenceKind[];

export function policyReferencePrefix({
  kind,
}: {
  readonly kind: PolicyReferenceKind;
}): PolicyReferencePrefix {
  return policyReferencePrefixSchemas[kind].const;
}

export function hasPolicyReferencePrefix({
  name,
  kind,
}: {
  readonly name: string;
  readonly kind: PolicyReferenceKind;
}): boolean {
  return name.startsWith(policyReferencePrefix({ kind }));
}

export function isBuiltinProfileName({
  name,
}: {
  readonly name: string;
}): boolean {
  return hasPolicyReferencePrefix({ name, kind: "builtinProfile" });
}

function escapeRegExp({ value }: { readonly value: string }): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The longest custom profile name, in code points: the unit a schema
 * `pattern` counts, since TypeBox compiles it with the `u` flag. The wire
 * protocol's identifier bound is this number (`maxSoftwareFieldLength`), and
 * its `maxLength` counts graphemes, never more than code points, so every
 * name the store accepts fits the protocol's `profile` field.
 */
export const maxCustomProfileNameLength = 256;

/** A custom profile name is longer than `maxCustomProfileNameLength`. */
export class ProfileNameTooLongError extends Error {
  constructor({ length }: { readonly length: number }) {
    super(
      `profile name is ${length} characters long; the longest allowed is ${maxCustomProfileNameLength}`,
    );
    this.name = "ProfileNameTooLongError";
  }
}

/**
 * Throw `ProfileNameTooLongError` for a name past the bound, counted in
 * code points as `customProfileNamePattern` counts them.
 */
export function assertProfileNameLength({
  name,
}: {
  readonly name: string;
}): void {
  const length = [...name].length;
  if (length > maxCustomProfileNameLength)
    throw new ProfileNameTooLongError({ length });
}

export const customProfileNamePattern = `^(?!(?:${reservedProfilePrefixKinds
  .map((kind) => escapeRegExp({ value: policyReferencePrefix({ kind }) }))
  .join("|")})).{1,${maxCustomProfileNameLength}}$`;

export const builtinProfileNames = [
  "builtin:default",
  "builtin:default-with-net",
  "builtin:worker",
  "builtin:read-only",
  "builtin:tests-hidden",
  "builtin:tests-only",
  "builtin:committer",
  "builtin:reviewer",
  "builtin:scribe-only",
  "builtin:deps-mutator",
  "builtin:no-shell",
  "builtin:implementation-only",
  "builtin:git-full",
] as const;
export type BuiltinProfileName = (typeof builtinProfileNames)[number];

export function reservedProfilePrefix({
  name,
}: {
  readonly name: string;
}): PolicyReferencePrefix | undefined {
  const kind = reservedProfilePrefixKinds.find((candidate) =>
    hasPolicyReferencePrefix({ name, kind: candidate }),
  );
  return kind ? policyReferencePrefix({ kind }) : undefined;
}

export function isReservedProfileName({
  name,
}: {
  readonly name: string;
}): boolean {
  return reservedProfilePrefix({ name }) !== undefined;
}

/** True for a non-profile element rendered directly in a composition chain. */
export function isCompositionFragmentName({
  name,
}: {
  readonly name: string;
}): boolean {
  return compositionFragmentKinds.some((kind) =>
    hasPolicyReferencePrefix({ name, kind }),
  );
}

export const profileTransformNameSchema = Type.Union([
  Type.Literal("transform:deny-asks"),
  Type.Literal("transform:allow-asks"),
  Type.Literal("transform:ask-all"),
  Type.Literal("transform:deny-all"),
]);
export type ProfileTransformName = Static<typeof profileTransformNameSchema>;
export const profileTransformNames = profileTransformNameSchema.anyOf.map(
  (schema) => schema.const,
) satisfies readonly ProfileTransformName[];

const readPathContextSchema = Type.Union([
  Type.Literal("read"),
  Type.Literal("grep"),
  Type.Literal("find"),
  Type.Literal("ls"),
]);
const writePathContextSchema = Type.Union([
  Type.Literal("edit"),
  Type.Literal("write"),
  Type.Literal("bash"),
]);
export const decisionSchema = Type.Union([
  Type.Literal("allow"),
  Type.Literal("ask"),
  Type.Literal("deny"),
]);
export const profileColorSchema = Type.Union([
  Type.Literal("black"),
  Type.Literal("red"),
  Type.Literal("green"),
  Type.Literal("yellow"),
  Type.Literal("orange"),
  Type.Literal("blue"),
  Type.Literal("magenta"),
  Type.Literal("cyan"),
  Type.Literal("white"),
]);
export type ProfileColor = Static<typeof profileColorSchema>;
export const profileColorNames = profileColorSchema.anyOf.map(
  (schema) => schema.const,
) satisfies readonly ProfileColor[];

/** A sandbox's network: allowed or denied; profiles have no domain list. */
export const sandboxNetworkModeSchema = Type.Union([
  Type.Literal("allow"),
  Type.Literal("deny"),
]);

const sandboxConfigSchema = Type.Object(
  {
    network: sandboxNetworkModeSchema,
    extraWritePaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    extraDenyReadPaths: Type.Optional(
      Type.Array(Type.String({ minLength: 1 })),
    ),
    extraDenyWritePaths: Type.Optional(
      Type.Array(Type.String({ minLength: 1 })),
    ),
    kernelUnenforcedProtectedPaths: Type.Optional(
      Type.Array(Type.String({ minLength: 1 })),
    ),
    // Lets sandboxed tools create local Unix-domain or loopback listeners
    // (for example tsx's IPC socket) without enabling external networking.
    allowLocalBinding: Type.Optional(
      Type.Boolean({
        description:
          "Permits local Unix-domain and loopback socket listeners while network access remains denied.",
      }),
    ),
    // macOS-only escape hatch for GUI/Apple-event handoffs, such as `open`.
    // This does not weaken filesystem restrictions.
    allowAppleEvents: Type.Optional(
      Type.Boolean({
        description:
          "Permits macOS Apple Events and LaunchServices handoffs (for example the open command) from sandboxed Bash.",
      }),
    ),
    onUnavailable: Type.Optional(
      Type.Union([Type.Literal("block"), Type.Literal("warn")]),
    ),
  },
  { additionalProperties: false },
);

const decisionRuleProperties = {
  decision: decisionSchema,
  guidance: Type.Optional(Type.String()),
};

/**
 * A path rule's pattern. Another account's `~name` is rejected: Guard
 * expands only the user's own `~`, so such a rule would silently match
 * nothing.
 */
const pathPatternSchema = Type.String({ pattern: ownHomeOnlyPattern });

export const ruleSchema = Type.Object(
  {
    pattern: Type.String(),
    argumentPolicy: Type.Optional(
      Type.Union([
        Type.Literal("date-display"),
        Type.Literal("xcode-development"),
      ]),
    ),
    // Matched like a path rule's pattern against the directory each command
    // runs in, as the gate's `cd` tracking reaches it.
    cwd: Type.Optional(
      Type.String({
        pattern: ownHomeOnlyPattern,
        minLength: 1,
        description:
          "Path pattern the command's working directory must match, with path-rule syntax.",
      }),
    ),
    sandbox: Type.Optional(
      Type.Literal("off", {
        description:
          'Runs a command this rule decides outside the kernel sandbox. Requires cwd and an exact command pattern, optionally ending in " -- *" for literal trailing arguments. Applies only to a lone literal command, optionally after "cd <dir> &&": no redirects, expansions, globs, groups, wrappers, pipes, ";" sequencing or background jobs.',
      }),
    ),
    ...decisionRuleProperties,
  },
  { additionalProperties: false },
);

export const durableDecisionSchema = Type.Exclude(
  decisionSchema,
  Type.Literal("ask"),
);

export const protectedPathRuleSchema = Type.Object(
  {
    pattern: pathPatternSchema,
    decision: durableDecisionSchema,
    guidance: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const customToolMatchSchema = Type.Unsafe<Record<string, string>>({
  type: "object",
  patternProperties: {
    "^.+$": { type: "string" },
  },
  additionalProperties: false,
  minProperties: 1,
});

export const customToolRuleSchema = Type.Object(
  {
    ...decisionRuleProperties,
    match: Type.Optional(customToolMatchSchema),
  },
  { additionalProperties: false },
);

type ToolPolicies = {
  bash?: Static<typeof ruleSchema>[];
  [toolName: string]:
    | Static<typeof ruleSchema>[]
    | Static<typeof customToolRuleSchema>[]
    | undefined;
};

/** Tool names with their own policy shape; every other name is a custom tool. */
export const builtInToolNames = [
  "bash",
  "read",
  "grep",
  "find",
  "ls",
  "edit",
  "write",
] as const;

/**
 * A declaration name that object assignment treats as a prototype rather than
 * an own key. It is reserved for profiles and custom tools alike.
 */
export const prototypeDeclarationName = "__proto__";

export const customToolNamePattern = `^(?!(?:${[...builtInToolNames, prototypeDeclarationName].join("|")})$).+$`;
export const customToolNameSchema = Type.String({
  minLength: 1,
  pattern: customToolNamePattern,
});

/** Why a name cannot hold custom-tool rules, or undefined when it can. */
export function customToolNameError({
  name,
}: {
  readonly name: string;
}): string | undefined {
  if (name.trim().length === 0) return "custom tool name is required";
  if (
    builtInToolNames.some((builtIn) => builtIn === name) ||
    name === prototypeDeclarationName
  )
    return `'${name}' is a reserved tool name`;
  // Build the message first: a failed schema check narrows `name` to never.
  const invalid = `invalid custom tool name '${name}'`;
  return Value.Check(customToolNameSchema, name) ? undefined : invalid;
}

export const customToolRuleArraySchema = Type.Array(customToolRuleSchema);
export const bashRuleArraySchema = Type.Array(ruleSchema);

export const toolsSchema = Type.Unsafe<ToolPolicies>({
  type: "object",
  properties: {
    bash: bashRuleArraySchema,
  },
  patternProperties: {
    [customToolNamePattern]: customToolRuleArraySchema,
  },
  additionalProperties: false,
});

/** How a path-annotated tool argument is governed (D15). */
export const pathArgumentRoleSchema = Type.Union([
  Type.Literal("readPath"),
  Type.Literal("writePath"),
]);
export type PathArgumentRole = Static<typeof pathArgumentRoleSchema>;
type ToolPathArguments = Record<string, Record<string, PathArgumentRole>>;

/**
 * Per-tool path annotations (D15): argument key to role. A custom, MCP, or
 * unmapped native tool's annotated arguments get path and protected-path
 * rules as Pi's path tools do; an unannotated tool gets no path protection.
 * Tools with their own policy shape are already mapped, so they are not
 * keys here.
 */
export const toolPathArgumentsSchema = Type.Unsafe<ToolPathArguments>({
  type: "object",
  patternProperties: {
    [customToolNamePattern]: {
      type: "object",
      patternProperties: {
        [`^(?!${prototypeDeclarationName}$).+$`]: pathArgumentRoleSchema,
      },
      additionalProperties: false,
      minProperties: 1,
    },
  },
  additionalProperties: false,
});

const pathRuleSchema = <ContextSchema extends TSchema>(
  contextSchema: ContextSchema,
) =>
  Type.Object(
    {
      pattern: pathPatternSchema,
      ...decisionRuleProperties,
      contexts: Type.Optional(
        Type.Array(contextSchema, { minItems: 1, uniqueItems: true }),
      ),
    },
    { additionalProperties: false },
  );

export const readPathRuleSchema = Type.Object(
  {
    ...pathRuleSchema(readPathContextSchema).properties,
    pathMatch: Type.Optional(
      Type.Union([Type.Literal("literal"), Type.Literal("subtree")]),
    ),
  },
  { additionalProperties: false },
);
export const writePathRuleSchema = pathRuleSchema(writePathContextSchema);

/**
 * One reviewed rule to save to a profile: a row in the profile file's own
 * rule schema, for the collection named by `kind`.
 */
export const profileRuleEditSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal("bash"), rule: ruleSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("read"), rule: readPathRuleSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("write"), rule: writePathRuleSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("protected"), rule: protectedPathRuleSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("customTool"),
      toolName: customToolNameSchema,
      rule: customToolRuleSchema,
    },
    { additionalProperties: false },
  ),
]);
export type ProfileRuleEdit = Static<typeof profileRuleEditSchema>;

/** The ordinary path-rule collections: readPaths and writePaths. */
export const ordinaryPathRuleKindSchema = Type.Union([
  Type.Literal("read"),
  Type.Literal("write"),
]);
export type OrdinaryPathRuleKind = Static<typeof ordinaryPathRuleKindSchema>;

const sandboxPathArrayNameSchema = Type.Union([
  Type.Literal("extraWritePaths"),
  Type.Literal("extraDenyReadPaths"),
  Type.Literal("extraDenyWritePaths"),
  Type.Literal("kernelUnenforcedProtectedPaths"),
]);
const sandboxConfigOverrideBaseSchema = Type.Partial(sandboxConfigSchema);
const sandboxConfigOverrideSchema = Type.Object(
  {
    ...sandboxConfigOverrideBaseSchema.properties,
    overwritePathArrays: Type.Optional(
      Type.Array(sandboxPathArrayNameSchema, { uniqueItems: true }),
    ),
  },
  { additionalProperties: false },
);

export const userPromptFilePathSchema = Type.String({
  minLength: 2,
  pattern: String.raw`^(?:/.+|~/.+)$`,
  description:
    "An absolute path or a path beginning with ~/. Relative paths are reserved for shipped profiles.",
});
export type UserPromptFilePath = Static<typeof userPromptFilePathSchema>;

const profileProperties = {
  description: Type.Optional(Type.String({ minLength: 1 })),
  promptFile: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  color: Type.Optional(profileColorSchema),
  emoji: Type.Optional(Type.String()),
  // Command and custom-tool policy remain separate from path policy.
  // Dedicated path tools are governed exclusively by readPaths/writePaths.
  tools: toolsSchema,
  readPaths: Type.Array(readPathRuleSchema, { minItems: 1 }),
  writePaths: Type.Array(writePathRuleSchema, { minItems: 1 }),
  protectedPathRules: Type.Optional(Type.Array(protectedPathRuleSchema)),
  toolPathArguments: Type.Optional(toolPathArgumentsSchema),
  sandbox: Type.Optional(
    Type.Union([sandboxConfigSchema, Type.Literal(false)]),
  ),
};

const profileSchema = Type.Object(profileProperties, {
  additionalProperties: false,
});

const profileExtendsSchema = Type.Array(Type.String(), { minItems: 1 });

const profileTransformsSchema = Type.Array(profileTransformNameSchema);

export const profileConfigProfileSchema = Type.Object(
  {
    ...profileProperties,
    directoryGlobs: Type.Optional(directoryGlobsSchema),
    description: Type.String({ minLength: 1 }),
    promptFile: Type.Optional(
      Type.Union([userPromptFilePathSchema, Type.Null()]),
    ),
    extends: Type.Optional(profileExtendsSchema),
    transforms: Type.Optional(profileTransformsSchema),
    tools: Type.Optional(profileProperties.tools),
    readPaths: Type.Optional(Type.Array(readPathRuleSchema)),
    writePaths: Type.Optional(Type.Array(writePathRuleSchema)),
    sandbox: Type.Optional(
      Type.Union([sandboxConfigOverrideSchema, Type.Literal(false)]),
    ),
  },
  {
    additionalProperties: false,
    dependentRequired: { transforms: ["extends"] },
  },
);

/** A user-owned, partial policy fragment for composition through extends. */
const customRuleSetPolicySchema = Type.Object(
  {
    tools: Type.Optional(profileProperties.tools),
    readPaths: Type.Optional(profileProperties.readPaths),
    writePaths: Type.Optional(profileProperties.writePaths),
    protectedPathRules: Type.Optional(profileProperties.protectedPathRules),
    toolPathArguments: Type.Optional(toolPathArgumentsSchema),
  },
  { additionalProperties: false, minProperties: 1 },
);

export type Decision = Static<typeof decisionSchema>;
/**
 * The decision a protected-path rule holds, and the only choices when a rule
 * is saved from an ASK prompt: allow or deny.
 */
export type DurableDecision = Static<typeof durableDecisionSchema>;
export const durableDecisions: readonly DurableDecision[] =
  durableDecisionSchema.anyOf.map((schema) => schema.const);

/** `skip` is editor-only: a row the user chose not to save. */
export type RuleDecision = Decision | "skip";

/** The one decision a save of several rules is recorded as. */
export function savedDecisionOf({
  rules,
}: {
  readonly rules: ReadonlyArray<{ readonly decision: RuleDecision }>;
}): DurableDecision {
  return rules.some(({ decision }) => decision === "deny") ? "deny" : "allow";
}

/** How restrictive each decision is; a larger value is stricter. */
export const decisionStrictness = {
  allow: 0,
  ask: 1,
  deny: 2,
} as const satisfies Record<Decision, number>;
export type Rule = Static<typeof ruleSchema>;

/**
 * Where a Bash rule applies: every field of `ruleSchema` except its pattern,
 * decision and guidance (Taylor, 2026-12-10). A rule's identity is its
 * pattern with these fields, so rules that differ in any of them are
 * different rules, and a scoping field added to `ruleSchema` joins the
 * identity without a change here.
 */
export const bashRuleScopeSchema = Type.Omit(
  ruleSchema,
  Type.Union([
    Type.Literal("pattern"),
    Type.KeyOf(Type.Object(decisionRuleProperties)),
  ]),
);
export type BashRuleScope = Static<typeof bashRuleScopeSchema>;

/**
 * One rule an ASK prompt offers to save, before the user edits it. It is
 * plain data so a recorded decision can reopen the same editor later.
 */
export const askRuleCandidateSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("bash"),
      requestedValue: Type.String(),
      initialPattern: Type.String(),
      currentDecision: Type.Literal("ask"),
      /** The matched rule's scope, which a save replaces and keeps. */
      scope: Type.Optional(bashRuleScopeSchema),
      matchedRule: Type.Optional(Type.String()),
      /** Exact persisted pattern identity used by context-aware replacement. */
      matchedPattern: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: ordinaryPathRuleKindSchema,
      pathMatch: readPathRuleSchema.properties.pathMatch,
      context: Type.Union([readPathContextSchema, writePathContextSchema]),
      requestedValue: Type.String(),
      initialPattern: Type.String(),
      currentDecision: Type.Literal("ask"),
      matchedRule: Type.Optional(Type.String()),
      /** Exact persisted pattern identity used by context-aware replacement. */
      matchedPattern: Type.Optional(Type.String()),
      source: Type.Object(
        { tool: Type.String(), role: Type.Optional(Type.String()) },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
]);
export type AskRuleCandidate = Static<typeof askRuleCandidateSchema>;

/** Selects the prompt's heading and remember wording; never inferred from text. */
export const permissionRequestKindSchema = Type.Union([
  Type.Literal("bash"),
  Type.Literal("read"),
  Type.Literal("write"),
  Type.Literal("custom"),
]);
export type PermissionRequestKind = Static<typeof permissionRequestKindSchema>;

/** What the prompt would have offered to save, as replayable data. */
export const decisionSuggestionSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("rules"),
      candidates: Type.Array(askRuleCandidateSchema, { minItems: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("custom"),
      toolName: Type.String({ minLength: 1 }),
      input: Type.Unknown(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("none"), reason: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
]);
export type DecisionSuggestion = Static<typeof decisionSuggestionSchema>;

/** What answered an ASK. */
export const decisionSourceSchema = Type.Union([
  Type.Literal("posture"),
  Type.Literal("user"),
  Type.Literal("no-ui"),
]);
export type DecisionSource = Static<typeof decisionSourceSchema>;

/** How an ASK ended. */
export const decisionOutcomeSchema = Type.Union([
  Type.Literal("deny"),
  Type.Literal("allow"),
  Type.Literal("allow-once"),
  Type.Literal("saved-allow"),
  Type.Literal("saved-deny"),
]);
export type DecisionOutcome = Static<typeof decisionOutcomeSchema>;

/** The names of the fields in {@link bashRuleScopeSchema}. */
export const bashRuleScopeFields = Type.KeyOf(bashRuleScopeSchema).anyOf.map(
  (schema) => schema.const,
) satisfies readonly (keyof BashRuleScope)[];

/** The scope of `rule`, with only the fields it sets. */
export function bashRuleScope({
  rule,
}: {
  readonly rule: BashRuleScope;
}): BashRuleScope {
  return parseOrThrow({
    unverifiedData: Object.fromEntries(
      bashRuleScopeFields.flatMap((field) => {
        const value = rule[field];
        return value === undefined ? [] : [[field, value]];
      }),
    ),
    schema: bashRuleScopeSchema,
    message: "Invalid Bash rule scope",
  });
}

/**
 * A Bash rule's identity: its pattern and every scope field, with absent
 * fields as null. Equal keys mean the same rule.
 */
export function bashRuleIdentityKey({
  pattern,
  scope,
}: {
  readonly pattern: string;
  /** Values are unchecked, so raw config rows can be keyed before parsing. */
  readonly scope:
    { readonly [Field in keyof BashRuleScope]?: unknown } | undefined;
}): string {
  return JSON.stringify([
    // Absent, undefined and null fields are all null.
    pattern,
    ...bashRuleScopeFields.map((field) => scope?.[field] ?? null),
  ]);
}

/** `scope` as shown after a rule's pattern: ` field=value` for each field set. */
export function formatBashRuleScope({
  scope,
}: {
  readonly scope: BashRuleScope;
}): string {
  return bashRuleScopeFields
    .flatMap((field) => {
      const value = scope[field];
      return value === undefined ? [] : [` ${field}=${value}`];
    })
    .join("");
}
export type CustomToolRule = Static<typeof customToolRuleSchema>;
export type ToolPolicy = Static<typeof toolsSchema>;
export type ReadPathContext = Static<typeof readPathContextSchema>;
export type WritePathContext = Static<typeof writePathContextSchema>;
export type PathContext = ReadPathContext | WritePathContext;
/** The contexts Pi's path tools are decided in. */
export type ToolPathContext = Exclude<PathContext, "bash">;
export const readPathContexts: readonly ReadPathContext[] =
  readPathContextSchema.anyOf.map((schema) => schema.const);
export const writePathContexts: readonly WritePathContext[] =
  writePathContextSchema.anyOf.map((schema) => schema.const);

/** Narrows `{ context }` to a read context, from `readPathContexts`. */
export function hasReadPathContext(argument: {
  readonly context: PathContext;
}): argument is { readonly context: ReadPathContext } {
  return readPathContexts.some((context) => context === argument.context);
}

/** Narrows `{ context }` to a write context, from `writePathContexts`. */
export function hasWritePathContext(argument: {
  readonly context: PathContext;
}): argument is { readonly context: WritePathContext } {
  return writePathContexts.some((context) => context === argument.context);
}
export type ReadPathRule = Static<typeof readPathRuleSchema>;
export type WritePathRule = Static<typeof writePathRuleSchema>;
export type PathRule = ReadPathRule | WritePathRule;
export type ProtectedPathRule = Static<typeof protectedPathRuleSchema>;
export type SandboxConfig = Static<typeof sandboxConfigSchema>;
export type SandboxConfigOverride = Static<typeof sandboxConfigOverrideSchema>;
export type SandboxPathArrayName = Static<typeof sandboxPathArrayNameSchema>;
export type ProfilePolicy = Static<typeof profileSchema>;
export type CustomRuleSetPolicy = Static<typeof customRuleSetPolicySchema>;

const runtimeRequirementSchema = Type.String({
  enum: runtimeRequirementNames,
});
const runtimeMetadataSchema = Type.Object(
  {
    // Decision for permission states synthesized by enforcement rather than an
    // authorable policy rule (for example opaque Bash paths or parse errors).
    implicitAskDecision: decisionSchema,
    requirements: Type.Array(runtimeRequirementSchema, { uniqueItems: true }),
    // Every shipped rule set the profile selects, deduplicated. Names
    // are checked against the registry where it is available (it depends on
    // this module), e.g. when selecting sandbox-denial hints.
    ruleSets: Type.Array(Type.String({ pattern: "^ruleset:.+$" }), {
      uniqueItems: true,
    }),
    provenance: Type.Record(
      Type.String(),
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        uniqueItems: true,
      }),
    ),
  },
  { additionalProperties: false },
);
export const resolvedProfileSchema = Type.Object(
  { policy: profileSchema, runtime: runtimeMetadataSchema },
  { additionalProperties: false },
);
export type RuntimeRequirementProvenance = Readonly<
  Partial<Record<RuntimeRequirementName, readonly string[]>>
>;
export type ImplicitAskDecision = Decision;
/** Explicit, serializable state consumed by sandbox and extension boundaries. */
export type ResolvedProfile = {
  readonly policy: ProfilePolicy;
  readonly runtime: {
    readonly implicitAskDecision: ImplicitAskDecision;
    readonly requirements: readonly RuntimeRequirementName[];
    readonly ruleSets: readonly string[];
    readonly provenance: RuntimeRequirementProvenance;
  };
};
export const emptyResolvedRuntime = {
  implicitAskDecision: "ask",
  requirements: [],
  ruleSets: [],
  provenance: {},
} as const satisfies ResolvedProfile["runtime"];
export const policyConfigSchema = Type.Object(
  {
    defaultProfile: Type.String(),
    profiles: Type.Record(Type.String(), resolvedProfileSchema),
  },
  { additionalProperties: false },
);
export type PolicyConfig<Names extends string = string> = {
  defaultProfile: Names;
  profiles: Record<Names, ResolvedProfile>;
};
type ProfileConfigProfileShape = Static<typeof profileConfigProfileSchema>;
export type ProfileConfigProfile = Omit<
  ProfileConfigProfileShape,
  "sandbox" | "transforms" | "directoryGlobs"
> & {
  directoryGlobs?: DirectoryGlobs;
  sandbox?: SandboxConfigOverride | false;
  transforms?: readonly ProfileTransformName[];
};
export type ProfilePolicyOverride = Omit<
  ProfileConfigProfile,
  "description" | "extends" | "transforms" | "directoryGlobs"
> & {
  description?: string;
};

export type ProfilePolicyFragment = Omit<Partial<ProfilePolicy>, "sandbox"> & {
  /** Raw authoring metadata is accepted while resolving, but never runtime policy. */
  directoryGlobs?: DirectoryGlobs;
  sandbox?: SandboxConfigOverride | false;
};

/**
 * The profile-file schema version this Guard reads (D22). A file without a
 * version is at this version; older ones need a migration
 * (`profileConfigVersion.ts`) and newer ones fail closed.
 */
export const currentProfileConfigVersion = 2;

/** JSON Schema source of truth for ~/.pi/agent/pi-guard/profiles.jsonc. */
export const profileConfigFileSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String()),
    version: Type.Optional(Type.Literal(currentProfileConfigVersion)),
    defaultProfile: Type.Optional(Type.String()),
    rulesets: Type.Optional(
      Type.Unsafe<Record<string, CustomRuleSetPolicy>>({
        type: "object",
        patternProperties: {
          "^.+$": customRuleSetPolicySchema,
        },
        additionalProperties: false,
      }),
    ),
    profiles: Type.Unsafe<Record<string, ProfileConfigProfile>>({
      type: "object",
      patternProperties: {
        [customProfileNamePattern]: profileConfigProfileSchema,
      },
      additionalProperties: false,
    }),
  },
  {
    $id: "https://raw.githubusercontent.com/trogers1/config/main/home/.pi/agent/packages/pi-guard/schemas/profiles.schema.json",
    title: "pi-guard profile configuration",
    additionalProperties: false,
  },
);
type ProfileConfigFileShape = Static<typeof profileConfigFileSchema>;
export type ProfileConfigFile = Omit<
  ProfileConfigFileShape,
  "profiles" | "rulesets"
> & {
  rulesets?: Record<string, CustomRuleSetPolicy>;
  profiles: Record<string, ProfileConfigProfile>;
};

export class PolicySchemaValidationError extends Error {
  readonly instancePath: string;

  constructor({
    message,
    instancePath,
  }: {
    readonly message: string;
    readonly instancePath: string;
  }) {
    super(message);
    this.instancePath = instancePath;
  }
}

const validators = new WeakMap<TSchema, Validator>();

/**
 * Narrows `{ value }` to what `schema` describes, by a validator compiled once
 * per schema object: a profile load checks tens of thousands of rules several
 * times, and walking the schema for each takes ten times as long. A schema
 * built for one call would be compiled for one call, so keep schemas at module
 * level.
 *
 * `value` must be plain data, such as parsed JSON. The compiled check can miss
 * an unknown own key on an object that inherits a required one.
 */
function fitsSchema<Schema extends TSchema>(argument: {
  readonly schema: Schema;
  readonly value: unknown;
}): argument is { readonly schema: Schema; readonly value: Static<Schema> } {
  const { schema, value } = argument;
  let validator = validators.get(schema);
  if (!validator) {
    validator = Compile(schema);
    validators.set(schema, validator);
  }
  return validator.Check(value);
}

export function parseOrThrow<Schema extends TSchema>({
  unverifiedData,
  schema,
  message,
}: {
  readonly unverifiedData: unknown;
  readonly schema: Schema;
  readonly message: string;
}): Static<Schema> {
  const candidate = { schema, value: unverifiedData };
  if (fitsSchema(candidate)) return candidate.value;
  const validationError = Value.Errors(schema, unverifiedData)[0];
  if (!validationError) throw new Error(`${message}: schema validation failed`);
  throw new PolicySchemaValidationError({
    message: `${message} at ${validationError.instancePath || "/"}: ${validationError.message}`,
    instancePath: validationError.instancePath,
  });
}

/** Validate an ordinary policy before it enters resolved state. */
export function parseProfilePolicy({
  unverifiedPolicy,
}: {
  readonly unverifiedPolicy: unknown;
}): ProfilePolicy {
  const policy = parseOrThrow({
    unverifiedData: unverifiedPolicy,
    schema: profileSchema,
    message: "Invalid pi-guard profile",
  });
  assertNoProtectedPathRuleConflicts(policy.protectedPathRules ?? []);
  assertSandboxConfig(policy);
  assertUnsandboxedBashRules({ rules: policy.tools.bash ?? [] });
  return policy;
}

/**
 * A rule that runs commands outside the kernel sandbox names one exact
 * command and where it runs, so it cannot grow to cover other commands or
 * other projects' code.
 */
function assertUnsandboxedBashRules({
  rules,
}: {
  readonly rules: readonly Rule[];
}): void {
  for (const rule of rules) {
    if (rule.sandbox !== "off") continue;
    if (rule.cwd === undefined)
      throw new Error(
        `Invalid pi-guard profile: bash rule '${rule.pattern}' sets sandbox "off" without a cwd`,
      );
    // One exact command, optionally followed by " -- *" for arguments past
    // the end of its options; no other wildcard can widen it to another
    // command or let the tail reach the program's own options.
    const { command } = splitUnsandboxedTail({ pattern: rule.pattern });
    if (/[*?]/.test(command))
      throw new Error(
        `Invalid pi-guard profile: bash rule '${rule.pattern}' sets sandbox "off" but its pattern has a wildcard other than a trailing " -- *"; name one exact command`,
      );
    if (!unsandboxedPattern({ pattern: rule.pattern }))
      throw new Error(
        `Invalid pi-guard profile: bash rule '${rule.pattern}' sets sandbox "off" but its pattern is not one literal command (no expansion, glob, tilde, wrapper, redirect or compound syntax)`,
      );
  }
}

function assertResolvedProfileSemantics({
  resolved,
}: {
  readonly resolved: {
    readonly runtime: {
      readonly requirements: readonly string[];
      readonly provenance: Readonly<Record<string, readonly string[]>>;
    };
  };
}): void {
  const selected = new Set(resolved.runtime.requirements);
  for (const requirement of selected) {
    if (!isRuntimeRequirementName({ value: requirement })) {
      throw new Error(
        `Invalid pi-guard resolved profile: unknown runtime requirement '${requirement}'`,
      );
    }
    if (!resolved.runtime.provenance[requirement]?.length) {
      throw new Error(
        `Invalid pi-guard resolved profile: '${requirement}' has no provenance`,
      );
    }
  }
  for (const [requirement, selectors] of Object.entries(
    resolved.runtime.provenance,
  )) {
    if (
      !isRuntimeRequirementName({ value: requirement }) ||
      !selected.has(requirement) ||
      selectors.length === 0
    ) {
      throw new Error(
        `Invalid pi-guard resolved profile runtime provenance for '${requirement}'`,
      );
    }
  }
}

export function parseResolvedProfile({
  unverifiedProfile,
}: {
  readonly unverifiedProfile: unknown;
}): ResolvedProfile {
  const parsed = parseOrThrow({
    unverifiedData: unverifiedProfile,
    schema: resolvedProfileSchema,
    message: "Invalid pi-guard resolved profile",
  });
  assertResolvedProfileSemantics({ resolved: parsed });
  const requirements = runtimeRequirementNames.filter((requirement) =>
    parsed.runtime.requirements.includes(requirement),
  );
  return {
    policy: parseProfilePolicy({ unverifiedPolicy: parsed.policy }),
    runtime: {
      implicitAskDecision: parsed.runtime.implicitAskDecision,
      requirements,
      ruleSets: parsed.runtime.ruleSets,
      provenance: runtimeRequirementProvenanceFor({
        requirements,
        provenance: parsed.runtime.provenance,
      }),
    },
  };
}

export function parsePolicyConfig({
  unverifiedConfig,
}: {
  readonly unverifiedConfig: unknown;
}): PolicyConfig {
  const parsed = parseOrThrow({
    unverifiedData: unverifiedConfig,
    schema: policyConfigSchema,
    message: "Invalid pi-guard policy",
  });
  // fromEntries defines own properties, so a profile named `__proto__` is
  // data rather than a prototype assignment.
  const profiles = Object.fromEntries(
    Object.entries(parsed.profiles).map(([name, profile]) => [
      name,
      parseResolvedProfile({ unverifiedProfile: profile }),
    ]),
  );
  if (!Object.hasOwn(profiles, parsed.defaultProfile)) {
    throw new Error(
      `Invalid pi-guard policy at /defaultProfile: profile '${parsed.defaultProfile}' is not configured`,
    );
  }
  return { defaultProfile: parsed.defaultProfile, profiles };
}

export function finalizeResolvedProfile({
  policy,
  runtime,
}: {
  readonly policy: ProfilePolicy;
  readonly runtime: ResolvedProfile["runtime"];
}): ResolvedProfile {
  const resolved = parseResolvedProfile({
    unverifiedProfile: { policy, runtime },
  });
  const frozenProvenance: Partial<
    Record<RuntimeRequirementName, readonly string[]>
  > = {};
  for (const requirement of resolved.runtime.requirements) {
    const selectors = resolved.runtime.provenance[requirement];
    if (!selectors) {
      throw new Error(
        `Invalid pi-guard runtime provenance for '${requirement}'`,
      );
    }
    frozenProvenance[requirement] = Object.freeze([...selectors]);
  }
  return Object.freeze({
    policy: Object.freeze(resolved.policy),
    runtime: Object.freeze({
      implicitAskDecision: resolved.runtime.implicitAskDecision,
      requirements: Object.freeze([...resolved.runtime.requirements]),
      ruleSets: Object.freeze([...resolved.runtime.ruleSets]),
      provenance: Object.freeze(frozenProvenance),
    }),
  });
}

/** Build validated provenance without turning unchecked object keys into requirements. */
export function runtimeRequirementProvenanceFor({
  requirements,
  provenance,
}: {
  readonly requirements: readonly RuntimeRequirementName[];
  readonly provenance: Readonly<
    Partial<Record<RuntimeRequirementName, readonly string[]>>
  >;
}): Partial<Record<RuntimeRequirementName, readonly string[]>> {
  const selected = new Set<string>(requirements);
  const result: Partial<Record<RuntimeRequirementName, readonly string[]>> = {};
  for (const requirement of runtimeRequirementNames) {
    const selectors = provenance[requirement];
    if (!selected.has(requirement)) {
      if (selectors !== undefined)
        throw new Error(
          `Invalid pi-guard runtime provenance for '${requirement}'`,
        );
    } else {
      if (!selectors) {
        throw new Error(
          `Invalid pi-guard runtime provenance for '${requirement}'`,
        );
      }
      const uniqueSelectors = [...new Set(selectors)];
      if (
        uniqueSelectors.length === 0 ||
        !uniqueSelectors.every(
          (value) => typeof value === "string" && value.length > 0,
        )
      )
        throw new Error(
          `Invalid pi-guard runtime provenance for '${requirement}'`,
        );
      result[requirement] = uniqueSelectors;
    }
  }
  for (const requirement of Object.keys(provenance)) {
    if (
      !isRuntimeRequirementName({ value: requirement }) ||
      !selected.has(requirement)
    )
      throw new Error(
        `Invalid pi-guard runtime provenance for '${requirement}'`,
      );
  }
  return result;
}

export function definePolicyConfig<
  Profiles extends Record<string, ResolvedProfile>,
>(config: {
  defaultProfile: keyof Profiles & string;
  profiles: Profiles;
}): PolicyConfig<keyof Profiles & string> {
  parsePolicyConfig({ unverifiedConfig: config });
  warnOnPolicyRuleConflicts(config);
  return config;
}

function isSandboxConfig(value: unknown): value is SandboxConfig {
  return typeof value === "object" && value !== null;
}

function assertSandboxConfig(policy: ProfilePolicy): void {
  const sandbox = policy.sandbox;
  if (!isSandboxConfig(sandbox)) return;
  for (const value of [
    ...(sandbox.extraWritePaths ?? []),
    ...(sandbox.extraDenyReadPaths ?? []),
    ...(sandbox.extraDenyWritePaths ?? []),
  ]) {
    assertSandboxPath(value, "sandbox path");
  }

  for (const waiver of sandbox.kernelUnenforcedProtectedPaths ?? []) {
    assertSandboxPath(waiver, "kernel waiver");
    if (
      !(policy.protectedPathRules ?? []).some(
        (rule) => rule.decision === "deny" && rule.pattern === waiver,
      )
    ) {
      throw new Error(
        `Invalid pi-guard profile: sandbox.kernelUnenforcedProtectedPaths entry '${waiver}' does not match an effective protected deny rule`,
      );
    }
  }
}

function assertSandboxPath(value: string, label: string): void {
  if (/\0|\r|\n/.test(value)) {
    throw new Error(
      `Invalid pi-guard profile: ${label} contains a newline or NUL byte`,
    );
  }
}

function assertNoProtectedPathRuleConflicts(
  rules: readonly ProtectedPathRule[],
): void {
  for (const { first, second } of conflictingPairs({
    rules,
    conflictKey: (rule) => rule.pattern,
  }))
    throw new Error(
      `Protected path rules conflict for pattern '${first.pattern}': '${first.decision}' conflicts with later '${second.decision}'.`,
    );
}

export function withProtectedPathRules(policy: ProfilePolicy): ProfilePolicy {
  // Protected-path semantics are now layered at evaluation time so the
  // ordinary ordered decision remains intact.
  return policy;
}

const nonInteractiveGuidance =
  "This non-interactive worker cannot request permission. Use an explicitly allowed command or path.";

const profileTransformRegistry: Record<
  ProfileTransformName,
  (policy: ProfilePolicyFragment) => ProfilePolicyFragment
> = {
  "transform:deny-asks": denyAsksTransform,
  "transform:allow-asks": allowAsksTransform,
  "transform:ask-all": askAllTransform,
  "transform:deny-all": denyAllTransform,
};

function denyAsksTransform(
  policy: ProfilePolicyFragment,
): ProfilePolicyFragment {
  return mapProfileRules(policy, (rule) =>
    rule.decision === "ask"
      ? {
          ...rule,
          decision: "deny",
          guidance: rule.guidance ?? nonInteractiveGuidance,
        }
      : rule,
  );
}

function allowAsksTransform(
  policy: ProfilePolicyFragment,
): ProfilePolicyFragment {
  return mapProfileRules(policy, (rule) =>
    rule.decision === "ask" ? { ...rule, decision: "allow" } : rule,
  );
}

function askAllTransform(policy: ProfilePolicyFragment): ProfilePolicyFragment {
  return mapProfileRules(policy, (rule) =>
    rule.decision === "allow" ? { ...rule, decision: "ask" } : rule,
  );
}

function denyAllTransform(
  policy: ProfilePolicyFragment,
): ProfilePolicyFragment {
  return mapProfileRules(policy, (rule) => ({ ...rule, decision: "deny" }));
}

/** Apply profile transforms to synthesized, non-authorable ASK states. */
export function applyImplicitAskTransforms({
  decision = "ask",
  transforms,
}: {
  readonly decision?: ImplicitAskDecision;
  readonly transforms: readonly ProfileTransformName[];
}): ImplicitAskDecision {
  return transforms.reduce((current, transformName) => {
    if (transformName === "transform:deny-asks")
      return current === "ask" ? "deny" : current;
    if (transformName === "transform:allow-asks")
      return current === "ask" ? "allow" : current;
    if (transformName === "transform:ask-all") return "ask";
    return "deny";
  }, decision);
}

export function applyPolicyTransforms<T extends ProfilePolicyFragment>(
  policy: T,
  transforms: readonly ProfileTransformName[],
): T;
export function applyPolicyTransforms(
  policy: ProfilePolicyFragment,
  transforms: readonly ProfileTransformName[],
): ProfilePolicyFragment {
  return transforms.reduce(
    (current, transformName) =>
      profileTransformRegistry[transformName](current),
    policy,
  );
}

/**
 * Compose raw sandbox declarations without leaking `overwritePathArrays` into
 * the effective result. Scalars replace inherited values; path arrays append
 * unless the child explicitly names them in `overwritePathArrays`. `false` is
 * a hard opt-out, while an absent child declaration inherits unchanged.
 */
export function composeSandboxDeclarations(
  base: SandboxConfigOverride | false | undefined,
  override: SandboxConfigOverride | false | undefined,
): SandboxConfigOverride | false | undefined {
  if (override === undefined) return base;
  if (override === false) return false;

  const { overwritePathArrays = [], ...settings } = override;
  if (base === false || base === undefined) return settings;
  const composePathArray = (
    name: SandboxPathArrayName,
    inherited: readonly string[] | undefined,
    local: readonly string[] | undefined,
  ): string[] | undefined =>
    overwritePathArrays.includes(name)
      ? [...(local ?? [])]
      : inherited === undefined && local === undefined
        ? undefined
        : [...(inherited ?? []), ...(local ?? [])];
  const extraWritePaths = composePathArray(
    "extraWritePaths",
    base.extraWritePaths,
    settings.extraWritePaths,
  );
  const extraDenyReadPaths = composePathArray(
    "extraDenyReadPaths",
    base.extraDenyReadPaths,
    settings.extraDenyReadPaths,
  );
  const extraDenyWritePaths = composePathArray(
    "extraDenyWritePaths",
    base.extraDenyWritePaths,
    settings.extraDenyWritePaths,
  );
  const kernelUnenforcedProtectedPaths = composePathArray(
    "kernelUnenforcedProtectedPaths",
    base.kernelUnenforcedProtectedPaths,
    settings.kernelUnenforcedProtectedPaths,
  );

  return {
    ...base,
    ...settings,
    ...(extraWritePaths === undefined ? {} : { extraWritePaths }),
    ...(extraDenyReadPaths === undefined ? {} : { extraDenyReadPaths }),
    ...(extraDenyWritePaths === undefined ? {} : { extraDenyWritePaths }),
    ...(kernelUnenforcedProtectedPaths === undefined
      ? {}
      : { kernelUnenforcedProtectedPaths }),
  };
}

export function extendProfile(
  base: ProfilePolicy,
  override: ProfilePolicyFragment,
): ProfilePolicy;
export function extendProfile(
  base: ProfilePolicyFragment,
  override: ProfilePolicyFragment,
): ProfilePolicyFragment;
export function extendProfile(
  base: ProfilePolicyFragment,
  override: ProfilePolicyFragment,
): ProfilePolicyFragment {
  const mergedTools: ProfilePolicy["tools"] = structuredClone(base.tools ?? {});

  // Append override rules; later rules win only when specificity ties.
  for (const [toolName, overrideRules] of Object.entries(
    override.tools ?? {},
  )) {
    if (!overrideRules) continue;
    if (toolName === "bash") {
      assertRuleArray(toolName, overrideRules);
      const inheritedRules = mergedTools.bash ?? [];
      mergedTools.bash = [...inheritedRules, ...overrideRules];
      continue;
    }

    assertCustomToolRuleArray(toolName, overrideRules);
    // Own keys only: a tool named `constructor` must not read Object.prototype.
    const inheritedRules = Object.hasOwn(mergedTools, toolName)
      ? (mergedTools[toolName] ?? [])
      : [];
    assertCustomToolRuleArray(toolName, inheritedRules);
    // Define rather than assign: assigning `__proto__` would set the prototype.
    Object.defineProperty(mergedTools, toolName, {
      configurable: true,
      enumerable: true,
      value: [...inheritedRules, ...overrideRules],
      writable: true,
    });
  }

  const mergedProtectedPathRules = [
    ...(base.protectedPathRules ?? []),
    ...(override.protectedPathRules ?? []),
  ];
  assertNoProtectedPathRuleConflicts(mergedProtectedPathRules);

  const {
    sandbox: sandboxOverride,
    directoryGlobs: rawDirectoryGlobs,
    ...otherOverride
  } = override;
  const { directoryGlobs: baseDirectoryGlobs, ...basePolicy } = base;
  // directoryGlobs is declaration-only metadata. Keep both destructures
  // explicit: spreading either raw operand must never retain it.
  void rawDirectoryGlobs;
  void baseDirectoryGlobs;

  return {
    ...basePolicy,
    ...otherOverride,
    sandbox: composeSandboxDeclarations(base.sandbox, sandboxOverride),
    tools: mergedTools,
    ...mergedToolPathArguments({
      base: base.toolPathArguments,
      override: override.toolPathArguments,
    }),
    readPaths: [...(base.readPaths ?? []), ...(override.readPaths ?? [])],
    writePaths: [...(base.writePaths ?? []), ...(override.writePaths ?? [])],
    protectedPathRules: mergedProtectedPathRules,
  };
}

/**
 * Annotations compose per argument: an extending profile adds arguments and
 * may change an inherited argument's role.
 */
function mergedToolPathArguments({
  base,
  override,
}: {
  readonly base: ProfilePolicyFragment["toolPathArguments"];
  readonly override: ProfilePolicyFragment["toolPathArguments"];
}): Pick<ProfilePolicyFragment, "toolPathArguments"> {
  if (base === undefined && override === undefined) return {};
  const merged: ToolPathArguments = {};
  for (const source of [base ?? {}, override ?? {}])
    for (const [toolName, roles] of Object.entries(source)) {
      const inherited = Object.hasOwn(merged, toolName)
        ? merged[toolName]
        : undefined;
      // Define rather than assign: own keys only, as for custom tools.
      Object.defineProperty(merged, toolName, {
        configurable: true,
        enumerable: true,
        value: { ...inherited, ...roles },
        writable: true,
      });
    }
  return { toolPathArguments: merged };
}

function mapProfileRules(
  policy: ProfilePolicyFragment,
  mapRule: <T extends { decision: Decision; guidance?: string }>(rule: T) => T,
): ProfilePolicyFragment {
  return {
    ...policy,
    tools: Object.fromEntries(
      Object.entries(policy.tools ?? {}).map(([toolName, rules]) => [
        toolName,
        rules?.map(mapRule) ?? [],
      ]),
    ),
    readPaths: (policy.readPaths ?? []).map(mapRule),
    writePaths: (policy.writePaths ?? []).map(mapRule),
    protectedPathRules: policy.protectedPathRules,
  };
}

function shouldWarnForProfileRuleConflicts(profileName: string): boolean {
  return (
    process.env.DEBUG === "true" ||
    (!profileName.startsWith("builtin:") && !profileName.startsWith("ruleset:"))
  );
}

export type PolicyRuleConflict = {
  readonly profileName: string;
  readonly message: string;
};

export function formatPolicyRuleConflictSummary({
  profileNames,
}: {
  readonly profileNames: readonly string[];
}): string | undefined {
  const uniqueProfileNames = [...new Set(profileNames)];
  if (uniqueProfileNames.length === 0) return undefined;
  return `⚠️ Conflicts found in profiles ${uniqueProfileNames.join(", ")}. This may or may not be intentional. Use /profile-warnings to learn more.`;
}

export function collectPolicyRuleConflicts({
  policyConfig,
}: {
  readonly policyConfig: Pick<PolicyConfig, "profiles">;
}): PolicyRuleConflict[] {
  return Object.entries(policyConfig.profiles).flatMap(
    ([profileName, { policy }]) =>
      Array.from(profileRuleConflicts({ profileName, profile: policy })),
  );
}

/** How many conflicts `collectPolicyRuleConflicts` lists for one profile. */
export function countProfileRuleConflicts({
  profileName,
  profile,
}: {
  readonly profileName: string;
  readonly profile: ProfilePolicy;
}): number {
  const conflicts = profileRuleConflicts({ profileName, profile });
  let count = 0;
  while (!conflicts.next().done) count++;
  return count;
}

/**
 * One line per protected-path rule the Guard-path floor dropped. Not every
 * ineffective rule is listed: relative and wildcard rules stay in a profile
 * but name no fixed place, so they are inert and never reported here.
 */
export function formatDroppedProtectedRules({
  dropped,
}: {
  readonly dropped: Readonly<Record<string, readonly ProtectedPathRule[]>>;
}): string[] {
  return Object.entries(dropped).flatMap(([profileName, rules]) =>
    rules.map(
      (rule) =>
        `Profile '${profileName}': ${rule.decision} rule '${rule.pattern}' names a Guard path and was dropped; Guard paths are always denied.`,
    ),
  );
}

export function warnOnPolicyRuleConflicts(
  policyConfig: Pick<PolicyConfig, "profiles">,
): void {
  const summary = formatPolicyRuleConflictSummary({
    profileNames: Object.entries(policyConfig.profiles)
      .filter(
        ([profileName, { policy }]) =>
          !profileRuleConflicts({ profileName, profile: policy }).next().done,
      )
      .map(([profileName]) => profileName),
  });
  if (summary !== undefined) console.warn(summary);
}

/**
 * Each pair of rules in a profile that decide the same requests differently,
 * found as it is asked for: rules that share one pattern make millions of
 * pairs at the resolution limits, too many to hold when only the first or
 * their number is needed.
 */
function* profileRuleConflicts({
  profileName,
  profile,
}: {
  readonly profileName: string;
  readonly profile: ProfilePolicy;
}): Generator<PolicyRuleConflict, void> {
  if (!shouldWarnForProfileRuleConflicts(profileName)) return;

  // The key holds the fields that change a rule's specificity. Rules for
  // different working directories decide different requests. `argumentPolicy`
  // and `sandbox` narrow or relax matching without adding specificity, so
  // same-pattern rules that differ only in them tie, and the later one wins.
  for (const { first, second } of conflictingPairs({
    rules: profile.tools.bash ?? [],
    conflictKey: (rule) => JSON.stringify([rule.pattern, rule.cwd ?? null]),
  }))
    yield {
      profileName,
      message: `Profile '${profileName}' has conflicting bash rules for pattern '${first.pattern}'${first.cwd === undefined ? "" : ` in cwd '${first.cwd}'`}: '${first.decision}' conflicts with later '${second.decision}'.`,
    };

  for (const [toolName, rules] of Object.entries(profile.tools)) {
    if (toolName === "bash" || !rules) continue;
    assertCustomToolRuleArray(toolName, rules);
    for (const { first, second } of conflictingPairs({
      rules,
      conflictKey: customToolRuleKey,
    }))
      yield {
        profileName,
        message: `Profile '${profileName}' has conflicting custom-tool rules for '${toolName}' with match ${customToolRuleKey(first)}: '${first.decision}' conflicts with later '${second.decision}'.`,
      };
  }

  for (const kind of ["readPaths", "writePaths"] as const) {
    const rules: readonly PathRule[] = profile[kind];
    for (const { first, second } of conflictingPairs({
      rules,
      conflictKey: (rule) => rule.pattern,
    })) {
      if (!pathRuleContextsOverlap(first.contexts, second.contexts)) continue;
      yield {
        profileName,
        message: `Profile '${profileName}' has conflicting ${kind} rules for pattern '${first.pattern}': '${first.decision}' conflicts with later '${second.decision}'.`,
      };
    }
  }
}

function* conflictingPairs<T extends { decision: Decision }>({
  rules,
  conflictKey,
}: {
  readonly rules: readonly T[];
  readonly conflictKey: (rule: T) => string;
}): Generator<{ readonly first: T; readonly second: T }, void> {
  // Grouped by key, because comparing every rule with every other takes tens
  // of seconds on the largest profiles allowed.
  const groups = new Map<string, T[]>();
  const grouped = rules.map((first) => {
    const key = conflictKey(first);
    const later = groups.get(key) ?? [];
    groups.set(key, later);
    later.push(first);
    return { first, later };
  });
  // Pairs come in rule order. Each rule leaves its group when its turn comes,
  // so only the rules after it remain.
  for (const { first, later } of grouped) {
    later.shift();
    for (const second of later)
      if (first.decision !== second.decision) yield { first, second };
  }
}

function assertRuleArray(
  toolName: string,
  rules: Rule[] | CustomToolRule[],
): asserts rules is Rule[] {
  parseOrThrow({
    unverifiedData: rules,
    schema: bashRuleArraySchema,
    message: `Invalid rules for tool '${toolName}'`,
  });
}

function assertCustomToolRuleArray(
  toolName: string,
  rules: Rule[] | CustomToolRule[],
): asserts rules is CustomToolRule[] {
  parseOrThrow({
    unverifiedData: rules,
    schema: customToolRuleArraySchema,
    message: `Invalid custom-tool rules for '${toolName}'`,
  });
}

function pathRuleContextsOverlap(
  left: readonly PathContext[] | undefined,
  right: readonly PathContext[] | undefined,
): boolean {
  if (!left || !right) return true;
  return left.some((context) => right.includes(context));
}

function customToolRuleKey(rule: CustomToolRule): string {
  return JSON.stringify(canonicalizeMatch(rule.match));
}

function canonicalizeMatch(
  match: Record<string, string> | undefined,
): Record<string, string> | null {
  if (!match) return null;
  return Object.fromEntries(
    Object.keys(match)
      .sort()
      .map((key) => [key, match[key]]),
  );
}
