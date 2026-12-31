import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  applyEdits,
  createScanner,
  modify,
  parseTree,
  printParseErrorCode,
  type Node,
  type ParseError,
} from "jsonc-parser";
import { Value } from "typebox/value";
import {
  applyImplicitAskTransforms,
  applyPolicyTransforms,
  assertProfileNameLength,
  bashRuleIdentityKey,
  bashRuleScope,
  durableDecisionSchema,
  parsePolicyConfig,
  parseProfilePolicy,
  PolicySchemaValidationError,
  extendProfile,
  finalizeResolvedProfile,
  runtimeRequirementProvenanceFor,
  hasPolicyReferencePrefix,
  customToolNameError,
  customToolRuleArraySchema,
  isBuiltinProfileName,
  parseOrThrow,
  policyReferencePrefix,
  profileConfigFileSchema,
  ProfileNameTooLongError,
  prototypeDeclarationName,
  reservedProfilePrefix,
  warnOnPolicyRuleConflicts,
  type BashRuleScope,
  type DurableDecision,
  type CustomRuleSetPolicy,
  type CustomToolRule,
  type OrdinaryPathRuleKind,
  type PathContext,
  type PolicyConfig,
  type ProfileConfigFile,
  type ProfileConfigProfile,
  type ProfilePolicyFragment,
  type ProfileRuleEdit,
  type ResolvedProfile,
  type ProfileTransformName,
} from "./policyHelpers";
import {
  findRuleSetName,
  ruleSetDefinition,
  ruleSetNames,
} from "./ruleSets.lib/index";
import type { RuntimeRequirementName } from "./runtimeRequirements";
import { builtinPolicyConfig } from "./profiles.lib";
import {
  policyEntries,
  profileResolutionLimits,
} from "./profileResolutionLimits";
import {
  assertNoFloorPathWaiver,
  GuardPathWaiverError,
} from "./protectedPaths";
import type { RuntimeInputs } from "./runtimeInputs";
import {
  assertCurrentProfileConfigVersion,
  ProfileConfigVersionError,
} from "./profileConfigVersion";
import {
  validateDirectoryGlobs,
  type DirectoryGlobDeclaration,
} from "./directoryGlobs";
import {
  decodeSandboxAuthoring,
  serializeSandboxAuthoring,
} from "./profileAuthoring";
import {
  profileAuthoringSectionIds,
  type ProfileAuthoringDraft,
  type ProfileAuthoringSectionId,
  type ProfileAuthoringValidationIssue,
  type ProfileAuthoringValidationIssueCode,
} from "./profileAuthoringModel";
import {
  createMissingPromptFile,
  rollbackCreatedPromptFile,
  validatePromptFile,
  type PromptFileValidation,
} from "./profilePromptFile";

/**
 * An ASK save that would edit a Bash rule with `sandbox: "off"`, without
 * proof of user presence (phase-4-contracts.md,
 * `unsandboxed_rule_requires_user_presence`). Nothing is written. Pi cannot
 * prove presence; the daemon can, by an approver's attestation.
 */
export class UnsandboxedRuleRequiresUserPresenceError extends Error {
  readonly pattern: string;

  constructor({ pattern }: { readonly pattern: string }) {
    super(
      `Cannot save a rule for '${pattern}': it would edit a Bash rule that runs outside the kernel sandbox (sandbox: "off"), which needs proof of user presence that this save does not carry. Edit the profile file directly.`,
    );
    this.name = "UnsandboxedRuleRequiresUserPresenceError";
    this.pattern = pattern;
  }
}

export class ProfileConfigLoadError extends Error {
  readonly configPath: string;
  readonly details: string;
  readonly instancePath: string | undefined;

  constructor(configPath: string, details: string, instancePath?: string) {
    super(`Invalid pi-guard profile config at ${configPath}: ${details}`);
    this.name = "ProfileConfigLoadError";
    Object.setPrototypeOf(this, new.target.prototype);
    this.configPath = configPath;
    this.details = details;
    this.instancePath = instancePath;
  }
}

export class ProfileAuthoringValidationError extends ProfileConfigLoadError {
  readonly issues: readonly ProfileAuthoringValidationIssue[];

  constructor({
    configPath,
    issues,
  }: {
    readonly configPath: string;
    readonly issues: readonly ProfileAuthoringValidationIssue[];
  }) {
    super(configPath, issues.map(({ message }) => message).join("; "));
    this.name = "ProfileAuthoringValidationError";
    this.issues = issues;
  }
}

export type RawProfileConfig = {
  defaultProfile?: string;
  rulesets?: Record<string, CustomRuleSetPolicy>;
  profiles: Record<string, ProfileConfigProfile>;
};

export class ProfileConfigMissingError extends Error {
  readonly configPath: string;
  constructor(configPath: string) {
    super(`Profile config is missing at ${configPath}`);
    this.name = "ProfileConfigMissingError";
    this.configPath = configPath;
  }
}

/** The source changed after an authoring snapshot was reviewed. */
export class ProfileConfigConflictError extends ProfileConfigLoadError {
  constructor(configPath: string) {
    super(
      configPath,
      "configuration changed; reload and review the changes again",
    );
    this.name = "ProfileConfigConflictError";
  }
}

/**
 * A writer may have replaced the source but could not finish recording it.
 * The new source can be on disk, so what it references (a prompt file the
 * commit created) must be kept; the writer's own state says what is left.
 */
export class ProfileSourceReplacedError extends Error {
  readonly configPath: string;
  constructor({
    configPath,
    cause,
  }: {
    readonly configPath: string;
    readonly cause: unknown;
  }) {
    super(
      `The profile source at ${configPath} may have been replaced, but recording it failed`,
      { cause },
    );
    this.name = "ProfileSourceReplacedError";
    this.configPath = configPath;
  }
}

export class ProfileConfigMalformedError extends ProfileConfigLoadError {
  constructor(configPath: string, details: string) {
    super(configPath, details);
    this.name = "ProfileConfigMalformedError";
  }
}

export class ProfileConfigUnreadableError extends ProfileConfigLoadError {
  constructor(configPath: string, details: string) {
    super(configPath, details);
    this.name = "ProfileConfigUnreadableError";
  }
}

/** The source parsed successfully but is not a profile-config document. */
export class ProfileConfigSchemaInvalidError extends ProfileConfigLoadError {
  constructor(configPath: string, details: string) {
    super(configPath, details);
    this.name = "ProfileConfigSchemaInvalidError";
  }
}

function throwProfileConfigError(
  configPath: string,
  details: string,
  instancePath?: string,
): never {
  throw new ProfileConfigLoadError(configPath, details, instancePath);
}

/** Resolve the user-owned profile file used by the profile loader and mutators. */
export function resolveProfileConfigPath({
  configPath,
}: {
  readonly configPath?: string;
}): string {
  // Resolve HOME at the point of use. Besides matching a process whose HOME is
  // established after module loading, this prevents a previously resolved
  // default path from silently becoming authority for a later runtime.
  return (
    configPath ??
    path.join(homedir(), ".pi", "agent", "pi-guard", "profiles.jsonc")
  );
}

function isProfileConfigFile(value: unknown): value is ProfileConfigFile {
  return Value.Check(profileConfigFileSchema, value);
}

/** A JSON pointer's form of one key or index. */
function pointerSegment({ key }: { readonly key: string }): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

/**
 * Materialize JSONC objects with data properties, rather than assigning their
 * keys into ordinary objects. jsonc-parser's `parse` uses assignment, so a
 * JSON key named `__proto__` changes the parsed object's prototype instead of
 * becoming an own declaration. The syntax tree retains that key faithfully.
 *
 * A repeated key is refused: JSON readers disagree about which one counts, so
 * a file that has one can show a reader other policy than it installs.
 */
function materializeJsoncNode({
  node,
  pointer,
}: {
  readonly node: Node;
  /** Where `node` is in the document, as a JSON pointer. */
  readonly pointer: string;
}): unknown {
  if (node.type === "array")
    return (node.children ?? []).map((child, index) =>
      materializeJsoncNode({ node: child, pointer: `${pointer}/${index}` }),
    );
  if (node.type === "object") {
    const value: Record<string, unknown> = {};
    for (const property of node.children ?? []) {
      const key = property.children?.[0];
      const declaration = property.children?.[1];
      if (
        key?.type !== "string" ||
        typeof key.value !== "string" ||
        declaration === undefined
      )
        throw new Error("JSONC object contains an unmaterializable property");
      const keyPointer = `${pointer}/${pointerSegment({ key: key.value })}`;
      if (Object.hasOwn(value, key.value))
        throw new Error(`the key at '${keyPointer}' is repeated`);
      Object.defineProperty(value, key.value, {
        configurable: true,
        enumerable: true,
        value: materializeJsoncNode({
          node: declaration,
          pointer: keyPointer,
        }),
        writable: true,
      });
    }
    return value;
  }
  return node.value;
}

/** The profile names a document declares, in source order. */
function profileNamesInSourceOrder({
  root,
}: {
  readonly root: Node;
}): readonly string[] {
  const profiles = propertyNode(root, "profiles")?.children?.[1];
  if (profiles?.type !== "object") return [];
  return (
    profiles.children?.flatMap((property) => {
      const name = property.children?.[0];
      return name?.type === "string" && typeof name.value === "string"
        ? [name.value]
        : [];
    }) ?? []
  );
}

/**
 * Parse a profile source without allowing declaration names to mutate object
 * prototypes. The names come from the tree the document is made from, because
 * an object lists number-like keys first. A source that does not parse,
 * repeats a key or nests too deeply throws `ProfileConfigMalformedError`.
 */
function parseProfileSource({
  source,
  configPath,
}: {
  readonly source: string;
  readonly configPath: string;
}): { readonly document: unknown; readonly profileNames: readonly string[] } {
  try {
    const errors: ParseError[] = [];
    const root = parseTree(source, errors, { allowTrailingComma: true });
    // jsonc-parser retains a partial syntax tree on failure. Its incomplete
    // properties are not valid materializer input, so syntax errors are
    // reported before that partial tree is traversed.
    if (errors.length > 0 || root === undefined)
      throw new Error(
        `JSONC parse error: ${errors.map((error) => printParseErrorCode(error.error)).join(", ")}`,
      );
    return {
      document: materializeJsoncNode({ node: root, pointer: "" }),
      profileNames: profileNamesInSourceOrder({ root }),
    };
  } catch (error) {
    // The parser recurses, so deep nesting runs out of stack.
    if (error instanceof RangeError)
      throw new ProfileConfigMalformedError(
        configPath,
        "its values are nested too deeply",
      );
    throw new ProfileConfigMalformedError(
      configPath,
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Read the raw user-owned profile file without resolving inheritance or
 * transforms. Returns `undefined` when the file is missing or invalid so that
 * callers can fall back to other behavior.
 */
export function loadRawProfileConfig({
  configPath: suppliedConfigPath,
}: {
  readonly configPath?: string;
} = {}): RawProfileConfig | undefined {
  const configPath = resolveProfileConfigPath({
    configPath: suppliedConfigPath,
  });
  if (!fs.existsSync(configPath)) return undefined;

  try {
    return parseOrThrow({
      unverifiedData: parseProfileSource({
        source: fs.readFileSync(configPath, "utf8"),
        configPath,
      }).document,
      schema: profileConfigFileSchema,
      message: `Invalid pi-guard profile config at ${configPath}: schema validation failed`,
    });
  } catch {
    return undefined;
  }
}

/** A complete, validated raw declaration in source order. */
export type RawProfileDeclaration = {
  readonly profile: string;
  readonly definition: ProfileConfigProfile;
};

/** Return complete validated declarations in source order. */
export function loadRawProfileDeclarations({
  configPath: suppliedConfigPath,
}: {
  readonly configPath?: string;
} = {}): readonly RawProfileDeclaration[] {
  const configPath = resolveProfileConfigPath({
    configPath: suppliedConfigPath,
  });
  if (!fs.existsSync(configPath))
    throw new ProfileConfigMissingError(configPath);
  let source: string;
  try {
    source = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    throw new ProfileConfigUnreadableError(
      configPath,
      error instanceof Error ? error.message : String(error),
    );
  }
  try {
    const { document: parsed, profileNames } = parseProfileSource({
      source,
      configPath,
    });
    const validationError = Value.Errors(profileConfigFileSchema, parsed)[0];
    if (validationError || !isProfileConfigFile(parsed))
      throw new ProfileConfigSchemaInvalidError(
        configPath,
        validationError
          ? `schema validation failed at ${validationError.instancePath || "/"}: ${validationError.message}`
          : "schema validation failed",
      );
    const declarations: RawProfileDeclaration[] = [];
    for (const profile of profileNames) {
      const definition = parsed.profiles[profile];
      if (definition.directoryGlobs !== undefined) {
        const result = validateDirectoryGlobs(definition.directoryGlobs);
        if (!result.valid)
          throw new ProfileConfigMalformedError(
            configPath,
            `/profiles/${profile}/directoryGlobs: ${result.message} (${result.code})`,
          );
      }
      declarations.push({ profile, definition });
    }
    return declarations;
  } catch (error) {
    if (error instanceof ProfileConfigLoadError) throw error;
    throw new ProfileConfigMalformedError(
      configPath,
      `failed to read profile config: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Derive matcher input from the same strict raw declaration snapshot. */
function directoryDeclaration(
  profile: string,
  globs: ProfileConfigProfile["directoryGlobs"],
): DirectoryGlobDeclaration {
  if (globs === undefined)
    throw new Error("directory declaration requires globs");
  return [profile, globs];
}

export function loadDirectoryGlobDeclarations({
  configPath,
}: {
  readonly configPath?: string;
} = {}): readonly DirectoryGlobDeclaration[] {
  return loadRawProfileDeclarations({ configPath }).flatMap(
    ({ profile, definition }) =>
      definition.directoryGlobs === undefined
        ? []
        : [directoryDeclaration(profile, definition.directoryGlobs)],
  );
}

/** One coherent configuration snapshot for consumers needing policy and metadata. */
export type ProfileConfigSnapshotRuntime = {
  /**
   * Narrow read seam for deterministic runtime interleaving coverage. The
   * returned text is the sole authority for every field in one snapshot.
   */
  readonly readSource: ({
    configPath,
  }: {
    readonly configPath: string;
  }) => string | undefined;
};

export function readProfileConfigSnapshotSource({
  configPath,
}: {
  readonly configPath: string;
}): string | undefined {
  try {
    return fs.existsSync(configPath)
      ? fs.readFileSync(configPath, "utf8")
      : undefined;
  } catch (error) {
    throw new ProfileConfigUnreadableError(
      configPath,
      error instanceof Error ? error.message : String(error),
    );
  }
}

export type ProfileConfigSnapshot = {
  /** Opaque content revision for optimistic profile mutations. */
  readonly sourceRevision: string;
  readonly config: PolicyConfig;
  readonly raw: RawProfileConfig | undefined;
  readonly declarations: readonly RawProfileDeclaration[];
  readonly directoryGlobDeclarations: readonly DirectoryGlobDeclaration[];
};

/**
 * Read the file once so startup consumers never combine policy from one write
 * with directory metadata from another. Parse/schema errors retain the strict
 * loader's error distinctions.
 */
export function loadProfileConfigSnapshot({
  runtimeInputs,
  configPath: suppliedConfigPath,
  runtime,
  lintConflicts = true,
}: {
  /** The runtime the shipped catalog a profile file resolves over is built for. */
  readonly runtimeInputs: RuntimeInputs;
  readonly configPath?: string;
  readonly runtime?: ProfileConfigSnapshotRuntime;
  /** Runtime stores can defer lint emission until they deduplicate a revision. */
  readonly lintConflicts?: boolean;
}): ProfileConfigSnapshot {
  const configPath = resolveProfileConfigPath({
    configPath: suppliedConfigPath,
  });
  let source: string | undefined;
  try {
    source = runtime
      ? runtime.readSource({ configPath })
      : readProfileConfigSnapshotSource({ configPath });
  } catch (error) {
    if (error instanceof ProfileConfigUnreadableError) throw error;
    throw new ProfileConfigUnreadableError(
      configPath,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (source === undefined)
    return {
      sourceRevision: profileSourceRevision({ source: undefined }),
      config: builtinPolicyConfig({ runtime: runtimeInputs }),
      raw: undefined,
      declarations: [],
      directoryGlobDeclarations: [],
    };
  const { document: parsed, profileNames } = parseProfileSource({
    source,
    configPath,
  });
  const config = loadProfileConfigSource({
    runtimeInputs,
    configPath,
    source,
    parsedSource: parsed,
    lintConflicts,
  });
  if (!isProfileConfigFile(parsed))
    throw new ProfileConfigMalformedError(
      configPath,
      "configuration changed while loading snapshot",
    );
  const declarations = profileNames.map((profile) => ({
    profile,
    definition: parsed.profiles[profile],
  }));
  return {
    sourceRevision: profileSourceRevision({ source }),
    config,
    raw: parsed,
    declarations,
    directoryGlobDeclarations: declarations.flatMap(
      ({ profile, definition }) =>
        definition.directoryGlobs === undefined
          ? []
          : [directoryDeclaration(profile, definition.directoryGlobs)],
    ),
  };
}

/** Emit conflict diagnostics for the custom profiles resolved in a snapshot. */
export function warnOnProfileConfigSnapshotRuleConflicts({
  snapshot,
}: {
  readonly snapshot: ProfileConfigSnapshot;
}): void {
  if (snapshot.raw === undefined) return;
  const profiles = Object.fromEntries(
    Object.keys(snapshot.raw.profiles).map((profileName) => [
      profileName,
      snapshot.config.profiles[profileName],
    ]),
  );
  warnOnPolicyRuleConflicts({ profiles });
}

/**
 * Read user-owned profile data synchronously and resolve inheritance and
 * transforms. Configuration is deliberately JSON-only: loading it must not
 * execute code or delay Pi's startup lifecycle.
 */
export function loadProfileConfig({
  runtimeInputs,
  configPath: suppliedConfigPath,
}: {
  /** The runtime the shipped catalog a profile file resolves over is built for. */
  readonly runtimeInputs: RuntimeInputs;
  readonly configPath?: string;
}): PolicyConfig {
  const configPath = resolveProfileConfigPath({
    configPath: suppliedConfigPath,
  });
  if (!fs.existsSync(configPath))
    return builtinPolicyConfig({ runtime: runtimeInputs });
  try {
    return loadProfileConfigSource({
      runtimeInputs,
      configPath,
      source: fs.readFileSync(configPath, "utf8"),
    });
  } catch (error) {
    if (error instanceof ProfileConfigLoadError) throw error;
    throwProfileConfigError(
      configPath,
      `failed to read profile config: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Validate and resolve a profile document already held in memory. */
export function loadProfileConfigSource({
  runtimeInputs,
  configPath,
  source,
  parsedSource,
  lintConflicts = true,
}: {
  /** The runtime the shipped catalog a profile file resolves over is built for. */
  readonly runtimeInputs: RuntimeInputs;
  readonly configPath: string;
  readonly source: string;
  readonly parsedSource?: unknown;
  readonly lintConflicts?: boolean;
}): PolicyConfig {
  try {
    const parsed: unknown =
      parsedSource ?? parseProfileSource({ source, configPath }).document;

    // An older or newer schema version fails closed with its own diagnostic
    // before shape validation, which would only report the version key (D22).
    try {
      assertCurrentProfileConfigVersion({ unverifiedConfig: parsed });
    } catch (error) {
      if (error instanceof ProfileConfigVersionError)
        throwProfileConfigError(configPath, error.message, "/version");
      throw error;
    }

    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "profiles" in parsed &&
      typeof parsed.profiles === "object" &&
      parsed.profiles !== null
    ) {
      for (const name of Object.keys(parsed.profiles)) {
        const definition: unknown = Object.getOwnPropertyDescriptor(
          parsed.profiles,
          name,
        )?.value;
        if (name === prototypeDeclarationName)
          throwProfileConfigError(
            configPath,
            `/profiles/${name}: profile name '${name}' is reserved`,
          );
        try {
          assertProfileNameLength({ name });
        } catch (error) {
          if (!(error instanceof ProfileNameTooLongError)) throw error;
          throwProfileConfigError(
            configPath,
            `/profiles/${name}: ${error.message}`,
          );
        }
        const prefix = reservedProfilePrefix({ name });
        if (prefix) {
          throwProfileConfigError(
            configPath,
            `/profiles/${name}: reserved profile name '${name}' begins with '${prefix}'`,
          );
        }
        if (
          typeof definition === "object" &&
          definition !== null &&
          Object.hasOwn(definition, "transforms") &&
          !Object.hasOwn(definition, "extends")
        ) {
          throwProfileConfigError(
            configPath,
            `/profiles/${name}/transforms: transforms require at least one extends target`,
          );
        }
      }
    }

    try {
      parseOrThrow({
        unverifiedData: parsed,
        schema: profileConfigFileSchema,
        message: "schema validation failed",
      });
    } catch (error) {
      throwProfileConfigError(
        configPath,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!isProfileConfigFile(parsed))
      throwProfileConfigError(configPath, "schema validation failed");

    // TypeBox checks the shape, while directoryGlobs has additional semantic
    // constraints shared by directory selection and authoring.
    let globCharacters = 0;
    const { directoryGlobCharacters } = profileResolutionLimits;
    for (const [profileName, definition] of Object.entries(parsed.profiles)) {
      if (definition.directoryGlobs === undefined) continue;
      globCharacters += definition.directoryGlobs.join("").length;
      if (globCharacters > directoryGlobCharacters)
        throwProfileConfigError(
          configPath,
          `Profile '${profileName}': the directory globs of the profiles so far hold more than ${directoryGlobCharacters} characters together. Declare fewer or shorter ones`,
          `/profiles/${pointerSegment({ key: profileName })}/directoryGlobs`,
        );
      const validation = validateDirectoryGlobs(definition.directoryGlobs);
      if (!validation.valid) {
        throwProfileConfigError(
          configPath,
          `/profiles/${profileName}/directoryGlobs: ${validation.message} (${validation.code})`,
        );
      }
    }

    const profileFile = parsed;
    const builtinCatalog = builtinPolicyConfig({ runtime: runtimeInputs });
    const builtins: PolicyConfig["profiles"] = builtinCatalog.profiles;
    const userDefinitions = profileFile.profiles;
    const customRulesets = profileFile.rulesets ?? {};

    type ResolvedFragment = {
      readonly policy: ProfilePolicyFragment;
      readonly implicitAskDecision: ResolvedProfile["runtime"]["implicitAskDecision"];
      readonly requirements: readonly RuntimeRequirementName[];
      readonly ruleSets: readonly string[];
      readonly provenance: Readonly<
        Partial<Record<RuntimeRequirementName, readonly string[]>>
      >;
    };
    /** `entries` is at least what `policy` holds: see `policyEntries`. */
    type CountedFragment = ResolvedFragment & { readonly entries: number };

    let resolvedEntries = 0;
    let mergedEntries = 0;
    /**
     * Refuse the file if `profile` would pass a limit by holding `entries`,
     * or by copying them `copies` times.
     */
    const chargeCopy = ({
      profile,
      entries,
      protectedRules = 0,
      copies = 1,
    }: {
      readonly profile: string;
      readonly entries: number;
      /** How many of the entries are protected-path rules, if any are added. */
      readonly protectedRules?: number;
      readonly copies?: number;
    }): void => {
      const {
        profileEntries: perProfile,
        profileProtectedRules,
        ...inAll
      } = profileResolutionLimits;
      // It may inherit nothing, so this points at the whole profile.
      const refuse = (reason: string): never =>
        throwProfileConfigError(
          configPath,
          `Profile '${profile}': ${reason}. Declare or inherit less, and each thing once`,
          `/profiles/${pointerSegment({ key: profile })}`,
        );
      // Empty merges are work too.
      mergedEntries += (entries + 1) * copies;
      if (entries > perProfile)
        refuse(`it resolves to more than ${perProfile} rules and paths`);
      if (protectedRules > profileProtectedRules)
        refuse(
          `it resolves to more than ${profileProtectedRules} protected-path rules`,
        );
      if (resolvedEntries + entries > inAll.resolvedEntries)
        refuse(
          `the profiles together resolve to more than ${inAll.resolvedEntries} rules and paths`,
        );
      if (mergedEntries > inAll.mergedEntries)
        refuse(
          `resolving the profiles copies more than ${inAll.mergedEntries} rules and paths`,
        );
    };

    const emptyRuntime = {
      implicitAskDecision: "ask",
      requirements: [],
      ruleSets: [],
      provenance: {},
    } as const satisfies Omit<ResolvedFragment, "policy">;
    const resolvedUsers = new Map<
      string,
      { readonly resolved: ResolvedProfile; readonly entries: number }
    >();
    const resolving = new Set<string>();

    const fragmentFromResolved = ({
      resolved,
      entries,
    }: {
      readonly resolved: ResolvedProfile;
      readonly entries: number;
    }): CountedFragment => ({
      entries,
      policy: resolved.policy,
      implicitAskDecision: resolved.runtime.implicitAskDecision,
      requirements: resolved.runtime.requirements,
      ruleSets: resolved.runtime.ruleSets,
      provenance: resolved.runtime.provenance,
    });

    const mergeFragments = ({
      profile,
      base,
      override,
    }: {
      /** The profile being resolved. */
      readonly profile: string;
      readonly base: CountedFragment;
      readonly override: CountedFragment;
    }): CountedFragment => {
      const entries = base.entries + override.entries;
      chargeCopy({
        profile,
        entries,
        protectedRules:
          (base.policy.protectedPathRules?.length ?? 0) +
          (override.policy.protectedPathRules?.length ?? 0),
      });
      const requirements = [
        ...new Set([...base.requirements, ...override.requirements]),
      ];
      const provenance = runtimeRequirementProvenanceFor({
        requirements,
        provenance: Object.fromEntries(
          requirements.map((requirement) => [
            requirement,
            [
              ...(base.provenance[requirement] ?? []),
              ...(override.provenance[requirement] ?? []),
            ],
          ]),
        ),
      });
      return {
        entries,
        policy: extendProfile(base.policy, override.policy),
        // Rule/profile fragments with the default ASK posture do not erase an
        // inherited transform. A transformed parent does propagate its
        // non-default synthesized-ASK posture through composition.
        implicitAskDecision:
          override.implicitAskDecision === "ask"
            ? base.implicitAskDecision
            : override.implicitAskDecision,
        requirements,
        ruleSets: [...new Set([...base.ruleSets, ...override.ruleSets])],
        provenance,
      };
    };

    const applyTransforms = ({
      profile,
      fragment,
      transforms = [],
    }: {
      /** The profile being resolved. */
      readonly profile: string;
      readonly fragment: CountedFragment;
      readonly transforms: readonly ProfileTransformName[] | undefined;
    }): CountedFragment => {
      if (transforms.length === 0) return fragment;
      // Each transform copies every rule.
      chargeCopy({
        profile,
        entries: fragment.entries,
        copies: transforms.length,
      });
      return {
        ...fragment,
        implicitAskDecision: applyImplicitAskTransforms({
          decision: fragment.implicitAskDecision,
          transforms,
        }),
        policy: applyPolicyTransforms(fragment.policy, transforms),
      };
    };

    const resolveProfile = ({
      target,
      referrer = target,
    }: {
      readonly target: string;
      readonly referrer?: string;
    }): CountedFragment => {
      if (hasPolicyReferencePrefix({ name: target, kind: "transform" })) {
        throwProfileConfigError(
          configPath,
          `/profiles/${referrer}/extends: reserved transform name '${target}' cannot be used as a profile`,
          `/profiles/${referrer}/extends`,
        );
      }
      if (isBuiltinProfileName({ name: target })) {
        const builtin = builtins[target];
        if (!builtin) {
          throwProfileConfigError(
            configPath,
            `/profiles/${referrer}/extends: unknown built-in profile '${target}'`,
            `/profiles/${referrer}/extends`,
          );
        }
        return fragmentFromResolved({
          resolved: builtin,
          entries: policyEntries({ policy: builtin.policy }),
        });
      }
      const shippedName = findRuleSetName({ value: target });
      if (shippedName) {
        const definition = ruleSetDefinition({
          runtime: runtimeInputs,
          name: shippedName,
        });
        return {
          entries: policyEntries({ policy: definition.policy }),
          policy: definition.policy,
          implicitAskDecision: "ask",
          requirements: definition.runtimeRequirements,
          ruleSets: [shippedName],
          provenance: runtimeRequirementProvenanceFor({
            requirements: definition.runtimeRequirements,
            provenance: Object.fromEntries(
              definition.runtimeRequirements.map((requirement) => [
                requirement,
                [shippedName],
              ]),
            ),
          }),
        };
      }
      if (hasPolicyReferencePrefix({ name: target, kind: "shippedRuleset" })) {
        throwProfileConfigError(
          configPath,
          `/profiles/${referrer}/extends: unknown rule set '${target}'`,
          `/profiles/${referrer}/extends`,
        );
      }
      if (hasPolicyReferencePrefix({ name: target, kind: "customRuleset" })) {
        const name = target.slice(
          policyReferencePrefix({ kind: "customRuleset" }).length,
        );
        const customRuleSet = Object.hasOwn(customRulesets, name)
          ? customRulesets[name]
          : undefined;
        if (!customRuleSet) {
          throwProfileConfigError(
            configPath,
            `/profiles/${referrer}/extends: unknown custom rule set '${target}'`,
            `/profiles/${referrer}/extends`,
          );
        }
        return {
          entries: policyEntries({ policy: customRuleSet }),
          policy: customRuleSet,
          ...emptyRuntime,
        };
      }

      const cachedProfile = resolvedUsers.get(target);
      if (cachedProfile) return fragmentFromResolved(cachedProfile);

      const definition = Object.hasOwn(userDefinitions, target)
        ? userDefinitions[target]
        : undefined;
      if (!definition) {
        const available = [
          ...Object.keys(builtins),
          ...ruleSetNames(),
          ...Object.keys(userDefinitions),
        ].join(", ");
        const suggestion = isBuiltinProfileName({ name: referrer })
          ? ""
          : ` Did you mean 'builtin:${target}'?`;
        throwProfileConfigError(
          configPath,
          `/profiles/${referrer}/extends: unknown inherited profile '${target}'. Available: ${available}.${suggestion}`,
          `/profiles/${referrer}/extends`,
        );
      }
      if (resolving.has(target)) {
        throwProfileConfigError(
          configPath,
          `/profiles/${target}/extends: cyclic profile inheritance detected`,
          `/profiles/${target}/extends`,
        );
      }
      resolving.add(target);

      const {
        extends: parents = [],
        transforms,
        directoryGlobs: rawDirectoryGlobs,
        ...override
      } = definition;
      void rawDirectoryGlobs;
      let resolved: CountedFragment = {
        entries: 0,
        policy: {},
        ...emptyRuntime,
      };
      for (const parent of parents) {
        resolved = mergeFragments({
          profile: target,
          base: resolved,
          override: resolveProfile({ target: parent, referrer: target }),
        });
      }
      resolved = applyTransforms({
        profile: target,
        fragment: resolved,
        transforms,
      });
      resolved = mergeFragments({
        profile: target,
        base: resolved,
        override: {
          entries: policyEntries({ policy: override }),
          policy: override,
          ...emptyRuntime,
        },
      });

      let policy: ReturnType<typeof parseProfilePolicy>;
      try {
        policy = parseProfilePolicy({ unverifiedPolicy: resolved.policy });
      } catch (error) {
        if (!(error instanceof PolicySchemaValidationError)) throw error;
        throwProfileConfigError(
          configPath,
          `Profile '${target}': ${error.message}`,
          `/profiles/${pointerSegment({ key: target })}${error.instancePath}`,
        );
      }
      const finalized = finalizeResolvedProfile({
        policy,
        runtime: {
          implicitAskDecision: resolved.implicitAskDecision,
          requirements: resolved.requirements,
          ruleSets: resolved.ruleSets,
          provenance: resolved.provenance,
        },
      });
      const kept = { resolved: finalized, entries: resolved.entries };
      resolvedUsers.set(target, kept);
      resolvedEntries += kept.entries;
      resolving.delete(target);
      return fragmentFromResolved(kept);
    };

    for (const name of Object.keys(userDefinitions)) {
      resolveProfile({ target: name });
    }

    const resolvedUserProfiles = Object.fromEntries(
      Array.from(resolvedUsers, ([name, { resolved }]) => [name, resolved]),
    );
    const profiles: Record<string, ResolvedProfile> = {
      ...builtins,
      ...resolvedUserProfiles,
    };

    const config: PolicyConfig = {
      defaultProfile:
        profileFile.defaultProfile ?? builtinCatalog.defaultProfile,
      profiles,
    };
    try {
      parsePolicyConfig({ unverifiedConfig: config });
    } catch (error) {
      throwProfileConfigError(
        configPath,
        error instanceof Error ? error.message : String(error),
      );
    }
    try {
      for (const { policy } of Object.values(profiles))
        if (policy.sandbox)
          assertNoFloorPathWaiver({
            runtime: runtimeInputs,
            waivers: policy.sandbox.kernelUnenforcedProtectedPaths ?? [],
          });
    } catch (error) {
      if (!(error instanceof GuardPathWaiverError)) throw error;
      throwProfileConfigError(configPath, error.message);
    }
    if (lintConflicts)
      warnOnPolicyRuleConflicts({ profiles: resolvedUserProfiles });
    return config;
  } catch (error) {
    if (error instanceof ProfileConfigLoadError) throw error;
    throwProfileConfigError(
      configPath,
      `failed to read profile config: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export type RuleKind = OrdinaryPathRuleKind | "bash" | "protected";

/** A single validated change to one profile policy collection. */
type BaseProfileRuleChange = {
  pattern: string;
  decision: DurableDecision;
  guidance?: string;
  /** Existing request-derived identity to remove when the editor changes its pattern. */
  replacePattern?: string;
};
export type ProfileRuleChange =
  | (BaseProfileRuleChange & {
      kind: "bash";
      /**
       * The scope of the rule this change replaces and keeps: from an ASK,
       * the matched rule's. Absent for an unscoped rule.
       */
      scope?: BashRuleScope;
      contexts?: never;
      pathMatch?: never;
    })
  | (BaseProfileRuleChange & {
      kind: "protected";
      scope?: never;
      contexts?: never;
      pathMatch?: never;
    })
  | (BaseProfileRuleChange & {
      kind: "read";
      scope?: never;
      contexts?: readonly PathContext[];
      pathMatch?: NonNullable<
        ProfileConfigProfile["readPaths"]
      >[number]["pathMatch"];
    })
  | (BaseProfileRuleChange & {
      kind: "write";
      scope?: never;
      contexts?: readonly PathContext[];
      pathMatch?: never;
    });
export type ProfileMutationTarget = { mode: "update"; profile: string };

type ProfileRuleIdentity = {
  readonly kind: RuleKind;
  readonly pattern: string;
  readonly scope?: BashRuleScope;
  readonly contexts?: readonly PathContext[];
  readonly pathMatch?: NonNullable<
    ProfileConfigProfile["readPaths"]
  >[number]["pathMatch"];
};

/**
 * Tracks the rows seen so far. A row overlaps a prior row of the same
 * identity (kind, path match, and for Bash the pattern with every scope
 * field) when their contexts share a context or either has no context list.
 * Callers reject empty context lists before asking.
 */
function createRuleIdentityOverlapDetector(): {
  readonly overlapsPrior: (argument: {
    readonly rule: ProfileRuleIdentity;
  }) => boolean;
} {
  const prior = new Map<string, Array<Set<string> | undefined>>();
  return {
    overlapsPrior: ({ rule }) => {
      const normalized =
        rule.contexts === undefined
          ? undefined
          : new Set(rule.contexts.map(String));
      const key = `${rule.kind}\0${rule.pathMatch ?? "glob"}\0${bashRuleIdentityKey({ pattern: rule.pattern, scope: rule.scope })}`;
      const existing = prior.get(key) ?? [];
      const overlaps = existing.some(
        (contexts) =>
          contexts === undefined ||
          normalized === undefined ||
          [...contexts].some((context) => normalized.has(context)),
      );
      existing.push(normalized);
      prior.set(key, existing);
      return overlaps;
    },
  };
}

/** Reject duplicate/overlapping raw rows before any profile mutation writes. */
function assertUnambiguousProfileRuleIdentities({
  rules,
  configPath,
}: {
  readonly rules: readonly ProfileRuleIdentity[];
  readonly configPath: string;
}): void {
  const detector = createRuleIdentityOverlapDetector();
  for (const rule of rules) {
    if (rule.contexts !== undefined && rule.contexts.length === 0)
      throw new ProfileConfigLoadError(
        configPath,
        `contexts for '${rule.pattern}' must not be empty`,
      );
    if (detector.overlapsPrior({ rule }))
      throw new ProfileConfigLoadError(
        configPath,
        `overlapping ${rule.kind} rule changes '${rule.pattern}'`,
      );
  }
}

/** Reject duplicate/overlapping ASK rows before their atomic mutation. */
export function assertUnambiguousProfileRuleChanges({
  changes,
  configPath: suppliedConfigPath,
}: {
  readonly changes: readonly ProfileRuleChange[];
  readonly configPath?: string;
}): void {
  assertUnambiguousProfileRuleIdentities({
    rules: changes,
    configPath: resolveProfileConfigPath({
      configPath: suppliedConfigPath,
    }),
  });
}

const jsoncFormatting = { insertSpaces: true, tabSize: 2, eol: "\n" };

type MutationDocument = { readonly profiles: Record<string, unknown> };
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isMutationDocument(value: unknown): value is MutationDocument {
  return isRecord(value) && isRecord(value.profiles);
}

/** Read only authored data keys; never traverse Object.prototype dictionaries. */
function ownRecordValue({
  record,
  key,
}: {
  readonly record: Record<string, unknown>;
  readonly key: string;
}): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

/** The revision of a profile source; an absent source hashes like an empty one. */
export function profileSourceRevision({
  source,
}: {
  readonly source: string | undefined;
}): string {
  return createHash("sha256")
    .update(source ?? "")
    .digest("hex");
}

/** The text a mutation starts from when there is no profile file yet. */
const absentMutationSource = '{\n  "profiles": {}\n}\n';

/**
 * The source a mutation edits, and the revision a writer compares: the
 * revision of what is on disk, so an absent file keeps the revision a
 * snapshot of it reports and the template only supplies the text to edit.
 */
type MutationSource = {
  readonly source: string;
  readonly revision: string;
};

function readMutationSource({
  configPath,
  readSource = readProfileConfigSnapshotSource,
}: {
  readonly configPath: string;
  readonly readSource?: ProfileConfigSnapshotRuntime["readSource"];
}): MutationSource {
  const source = readSource({ configPath });
  if (source === undefined)
    return {
      source: absentMutationSource,
      revision: profileSourceRevision({ source: undefined }),
    };
  try {
    const { document: parsed } = parseProfileSource({ source, configPath });
    if (typeof parsed !== "object" || parsed === null)
      throw new ProfileConfigMalformedError(
        configPath,
        "configuration root must be an object",
      );
    const profiles: unknown = Reflect.get(parsed, "profiles");
    if (
      !Object.hasOwn(parsed, "profiles") ||
      typeof profiles !== "object" ||
      profiles === null
    )
      throw new ProfileConfigMalformedError(
        configPath,
        "configuration must contain a profiles object",
      );
    return { source, revision: profileSourceRevision({ source }) };
  } catch (error) {
    if (error instanceof ProfileConfigLoadError) throw error;
    throw new ProfileConfigMalformedError(
      configPath,
      `failed to materialize JSONC source: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export const profileConfigLockSettings = {
  suffix: ".lock",
  ownerSuffix: ".owner-",
  retryMilliseconds: 10,
  maximumAttempts: 25,
} as const;

export type ProfileConfigLockIdentity = {
  readonly device: number;
  readonly inode: number;
  /** Diagnostic only: malformed owner metadata remains normal contention. */
  readonly token?: string;
};

type ProfileConfigLock = {
  readonly lockPath: string;
  readonly ownerGenerationPath: string;
  readonly identity: Required<ProfileConfigLockIdentity>;
};

/** Normal contention is never recovered automatically; an orphan needs manual or Force write handling. */
export class ProfileConfigLockTimeoutError extends ProfileConfigLoadError {
  readonly lockPath: string;
  readonly observedLockIdentity: ProfileConfigLockIdentity | undefined;
  constructor({
    configPath,
    lockPath,
    observedLockIdentity,
  }: {
    readonly configPath: string;
    readonly lockPath: string;
    readonly observedLockIdentity: ProfileConfigLockIdentity | undefined;
  }) {
    super(
      configPath,
      "profile configuration is locked; bounded wait expired. Automatic recovery is disabled. Verify no writer is active before manual deletion or using Force write.",
    );
    this.name = "ProfileConfigLockTimeoutError";
    this.lockPath = lockPath;
    this.observedLockIdentity = observedLockIdentity;
  }
}

const ownershipLost =
  "profile configuration lock ownership was lost; retry the operation";

let profileConfigLockWait = (): void => {
  Atomics.wait(
    new Int32Array(new SharedArrayBuffer(4)),
    0,
    0,
    profileConfigLockSettings.retryMilliseconds,
  );
};

/** Test seam for deterministic contention tests; production always uses bounded waits. */
export function setProfileConfigLockWaitForTesting({
  wait,
}: {
  readonly wait: () => void;
}): () => void {
  const previous = profileConfigLockWait;
  profileConfigLockWait = wait;
  return () => {
    profileConfigLockWait = previous;
  };
}

function waitForProfileConfigLockRetry({}: Record<never, never>): void {
  profileConfigLockWait();
}

function ownerToken({
  ownerGenerationPath,
}: {
  readonly ownerGenerationPath: string;
}): string | undefined {
  try {
    const value: unknown = JSON.parse(
      fs.readFileSync(ownerGenerationPath, "utf8"),
    );
    if (typeof value !== "object" || value === null) return undefined;
    const token: unknown = Reflect.get(value, "token");
    return typeof token === "string" ? token : undefined;
  } catch {
    return undefined;
  }
}

function lockIdentity({
  lockPath,
}: {
  readonly lockPath: string;
}): ProfileConfigLockIdentity | undefined {
  try {
    // Read the metadata between two identity observations. If publication changed
    // while reading, fail closed rather than pairing an inode with another
    // generation's token.
    const before = fs.lstatSync(lockPath);
    if (!before.isFile()) return undefined;
    const token = ownerToken({ ownerGenerationPath: lockPath });
    const after = fs.lstatSync(lockPath);
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino)
      return undefined;
    return { device: after.dev, inode: after.ino, token };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

function sameLockIdentity({
  left,
  right,
}: {
  readonly left: ProfileConfigLockIdentity;
  readonly right: ProfileConfigLockIdentity;
}): boolean {
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    (right.token === undefined || left.token === right.token)
  );
}

function lockIsOwned({ lock }: { readonly lock: ProfileConfigLock }): boolean {
  const current = lockIdentity({ lockPath: lock.lockPath });
  return (
    current !== undefined &&
    sameLockIdentity({ left: current, right: lock.identity })
  );
}

function assertProfileConfigLockOwnership({
  lock,
  configPath,
}: {
  readonly lock: ProfileConfigLock;
  readonly configPath: string;
}): void {
  if (!lockIsOwned({ lock }))
    throw new ProfileConfigLoadError(configPath, ownershipLost);
}

function acquireProfileConfigLock({
  lockPath,
}: {
  readonly lockPath: string;
}): ProfileConfigLock | undefined {
  const ownerGenerationPath = `${lockPath}${profileConfigLockSettings.ownerSuffix}${randomUUID()}`;
  const token = randomUUID();
  try {
    fs.writeFileSync(ownerGenerationPath, JSON.stringify({ token }), {
      encoding: "utf8",
      flag: "wx",
    });
    const stat = fs.lstatSync(ownerGenerationPath);
    if (!stat.isFile() || ownerToken({ ownerGenerationPath }) !== token)
      throw new Error("owner generation metadata could not be validated");
    const identity = { device: stat.dev, inode: stat.ino, token };
    try {
      fs.linkSync(ownerGenerationPath, lockPath);
      return { lockPath, ownerGenerationPath, identity };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST")
        return undefined;
      throw new ProfileConfigLoadError(
        lockPath,
        "hard-link lock publication is unavailable; use a filesystem supporting atomic hard links",
      );
    }
  } finally {
    // An unpublished generation is inert. A published owner retains its sidecar.
    try {
      if (fs.lstatSync(ownerGenerationPath).nlink === 1)
        fs.unlinkSync(ownerGenerationPath);
    } catch {
      /* published, already removed, or unavailable */
    }
  }
}

function releaseProfileConfigLock({
  lock,
}: {
  readonly lock: ProfileConfigLock;
}): void {
  if (!lockIsOwned({ lock })) {
    // Our sidecar pathname is capability-unique. Losing the public link must
    // never unlink its replacement, but this inert private generation can be
    // cleaned without touching another owner.
    try {
      fs.unlinkSync(lock.ownerGenerationPath);
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ))
        throw error;
    }
    return;
  }
  try {
    fs.unlinkSync(lock.lockPath);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
  }
  // This pathname is unique to this owner; never clean any other generation.
  try {
    fs.unlinkSync(lock.ownerGenerationPath);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
  }
}

/**
 * Destructive emergency escape hatch. Node has no conditional-unlink/CAS, so a
 * release/reacquire between comparison and unlink can remove a newer lock. A
 * writer which passed ownership before force may still rename, then later
 * release and remove a successor lock; force is not serialization.
 */
export function forceRemoveProfileConfigLock({
  configPath,
  observedLockIdentity,
}: {
  readonly configPath: string;
  readonly observedLockIdentity: ProfileConfigLockIdentity | undefined;
}): "removed" | "already-released" | "lock-changed" {
  const lockPath = `${configPath}${profileConfigLockSettings.suffix}`;
  const current = lockIdentity({ lockPath });
  if (!current) return "already-released";
  if (
    !observedLockIdentity ||
    !sameLockIdentity({ left: current, right: observedLockIdentity })
  )
    return "lock-changed";
  try {
    fs.unlinkSync(lockPath);
    return "removed";
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return "already-released";
    throw error;
  }
}

function withProfileConfigLock<Result>({
  configPath,
  operation,
}: {
  readonly configPath: string;
  readonly operation: ({
    lock,
  }: {
    readonly lock: ProfileConfigLock;
  }) => Result;
}): Result {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const lockPath = `${configPath}${profileConfigLockSettings.suffix}`;
  let observedLockIdentity: ProfileConfigLockIdentity | undefined;
  for (
    let attempt = 0;
    attempt < profileConfigLockSettings.maximumAttempts;
    attempt++
  ) {
    const lock = acquireProfileConfigLock({ lockPath });
    if (!lock) {
      observedLockIdentity = lockIdentity({ lockPath });
      waitForProfileConfigLockRetry({});
      continue;
    }
    try {
      assertProfileConfigLockOwnership({ lock, configPath });
      return operation({ lock });
    } finally {
      releaseProfileConfigLock({ lock });
    }
  }
  throw new ProfileConfigLockTimeoutError({
    configPath,
    lockPath,
    observedLockIdentity,
  });
}

function atomicallyWriteProfileConfig({
  configPath,
  source,
  expectedRevision,
  lock,
}: {
  readonly configPath: string;
  readonly source: string;
  readonly expectedRevision?: string;
  readonly lock: ProfileConfigLock;
}): void {
  // Renaming onto a symlink replaces the link itself. Resolve an existing
  // symlink before creating its sibling temporary file so profile authoring
  // atomically replaces the managed source while preserving the link.
  let writePath = configPath;
  let configStat: fs.Stats | undefined;
  try {
    configStat = fs.lstatSync(configPath);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
  }
  // A broken link must fail rather than being silently replaced.
  if (configStat?.isSymbolicLink()) writePath = fs.realpathSync(configPath);
  const directory = path.dirname(writePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(writePath)}.${randomUUID()}.tmp`,
  );
  try {
    assertProfileConfigLockOwnership({ lock, configPath });
    fs.writeFileSync(temporaryPath, source, { encoding: "utf8", flag: "wx" });
    if (fs.existsSync(configPath))
      fs.chmodSync(temporaryPath, fs.statSync(configPath).mode & 0o7777);
    // Filesystems do not offer a portable compare-and-swap rename. This is the
    // latest possible check; a separate process can still race the rename.
    const current = fs.existsSync(configPath)
      ? fs.readFileSync(configPath, "utf8")
      : undefined;
    if (
      expectedRevision !== undefined &&
      profileSourceRevision({ source: current }) !== expectedRevision
    )
      throw new ProfileConfigConflictError(configPath);
    assertProfileConfigLockOwnership({ lock, configPath });
    fs.renameSync(temporaryPath, writePath);
  } finally {
    try {
      fs.unlinkSync(temporaryPath);
    } catch {
      /* already renamed */
    }
  }
}

/** What a writer hands each mutation: the replace and the exclusivity check. */
export type ProfileSourceAccess = {
  /** Replace the source; throws `ProfileConfigConflictError` when stale. */
  readonly write: ({
    source,
    expectedRevision,
  }: {
    readonly source: string;
    readonly expectedRevision?: string;
  }) => void;
  /** Throws when this mutation no longer has exclusive access to the source. */
  readonly assertExclusive: () => void;
};

/**
 * Runs one profile mutation with exclusive access to the source and owns how
 * the source is replaced. The default is the lockfile writer Pi uses; the
 * daemon supplies a durable single-writer implementation.
 */
export type ProfileSourceWriter = {
  readonly run: <Result>({
    configPath,
    operation,
  }: {
    readonly configPath: string;
    readonly operation: (access: ProfileSourceAccess) => Result;
  }) => Result;
};

const lockfileProfileSourceWriter: ProfileSourceWriter = {
  run: ({ configPath, operation }) =>
    withProfileConfigLock({
      configPath,
      operation: ({ lock }) =>
        operation({
          write: ({ source, expectedRevision }) =>
            atomicallyWriteProfileConfig({
              configPath,
              source,
              expectedRevision,
              lock,
            }),
          assertExclusive: () =>
            assertProfileConfigLockOwnership({ lock, configPath }),
        }),
    }),
};

/** Options for one validated, atomic profile-rule mutation. */
export type ApplyProfileRuleChangesOptions = {
  /** Defaults to the lockfile writer. */
  writer?: ProfileSourceWriter;
  /** The runtime the shipped catalog a profile file resolves over is built for. */
  runtimeInputs: RuntimeInputs;
  configPath?: string;
  /** Revision obtained from the snapshot the user reviewed. */
  expectedRevision?: string;
  target: ProfileMutationTarget;
  changes: readonly ProfileRuleChange[];
};

/** What only this module's callers of the preparation step may state. */
type PrepareProfileRuleChangesOptions = ApplyProfileRuleChangesOptions & {
  /**
   * Whether the user proved presence for this save, which a Bash rule with
   * `sandbox: "off"` needs.
   */
  readonly userPresenceProven: boolean;
  /** The source to change, when the caller has already read it. */
  readonly sourceOverride?: string;
};

/** The fields an edit writes whole, when they differ. */
const wholeFields = [
  "description",
  "promptFile",
  "color",
  "toolPathArguments",
] as const satisfies readonly (keyof ProfileConfigProfile)[];

/** The lists an edit changes entry by entry; those under `tools` are more. */
const listFields = [
  "extends",
  "transforms",
  "directoryGlobs",
  "readPaths",
  "writePaths",
  "protectedPathRules",
] as const satisfies readonly (keyof ProfileConfigProfile)[];

/**
 * `source` with `profile` declaring `definition`. Only what differs is
 * written, so comments on everything else stay. The name and the emoji are
 * `prepareAuthoringGeneralCandidate`'s.
 */
function applyDefinitionEdits({
  source,
  configPath,
  profile,
  definition,
}: {
  readonly source: string;
  readonly configPath: string;
  readonly profile: string;
  readonly definition: ProfileAuthoringDraft["definition"];
}): string {
  const existing = profileDefinitionFromDocument({
    source,
    profile,
    configPath,
  });
  const profilePath = ["profiles", profile] as const;
  let updated = source;
  /** Write one value whole, or delete it when it is `undefined`. */
  const apply = ({
    location,
    value,
  }: {
    readonly location: readonly string[];
    readonly value: unknown;
  }): void => {
    updated = applyEdits(
      updated,
      modify(updated, [...profilePath, ...location], value, {
        formattingOptions: jsoncFormatting,
      }),
    );
  };
  const applySandboxEdit = (): void => {
    const currentSandbox = existing.sandbox;
    const serialized = serializeSandboxAuthoring({
      value: decodeSandboxAuthoring({ raw: definition.sandbox }),
    });
    if (JSON.stringify(currentSandbox) === JSON.stringify(serialized)) return;
    // Omission deletes the declaration as a whole. A customization instead
    // edits only changed members, retaining comments/formatting on every
    // unchanged sandbox setting.
    if (serialized === undefined || serialized === false) {
      apply({ location: ["sandbox"], value: serialized });
      return;
    }
    // There are no members to keep when the file declares none. Emptying a
    // sandbox member by member can leave a lone comma, `{ , }`.
    if (
      !isRecord(currentSandbox) ||
      (Object.keys(serialized).length === 0 &&
        Object.keys(currentSandbox).length > 0)
    ) {
      apply({ location: ["sandbox"], value: serialized });
      return;
    }
    const keys = [
      "network",
      "allowLocalBinding",
      "allowAppleEvents",
      "onUnavailable",
      "extraWritePaths",
      "extraDenyReadPaths",
      "extraDenyWritePaths",
      "kernelUnenforcedProtectedPaths",
      "overwritePathArrays",
    ] as const;
    const changed = keys.filter(
      (key) =>
        JSON.stringify(currentSandbox[key]) !== JSON.stringify(serialized[key]),
    );
    // Sets go before deletes, so no delete empties the object on the way.
    for (const key of [
      ...changed.filter((name) => serialized[name] !== undefined),
      ...changed.filter((name) => serialized[name] === undefined),
    ])
      apply({ location: ["sandbox", key], value: serialized[key] });
  };

  for (const key of wholeFields)
    if (JSON.stringify(existing[key]) !== JSON.stringify(definition[key]))
      apply({ location: [key], value: definition[key] });
  applySandboxEdit();

  const lists: ListEdit[] = [];
  const editList = ({
    parent,
    location,
    after,
  }: {
    /** The stored object that declares the list. */
    readonly parent: Record<string, unknown>;
    readonly location: readonly [...string[], string];
    readonly after: readonly unknown[];
  }): void => {
    const before = ownRecordValue({
      record: parent,
      key: location[location.length - 1],
    });
    if (before !== undefined && !Array.isArray(before))
      throw new ProfileConfigLoadError(
        configPath,
        `${location.join(".")} must be an array`,
      );
    lists.push({ location: [...profilePath, ...location], before, after });
  };
  for (const key of listFields) {
    const after = definition[key];
    if (after !== undefined)
      editList({ parent: existing, location: [key], after });
    else if (Object.hasOwn(existing, key))
      apply({ location: [key], value: undefined });
  }

  // Every stored custom tool is in the draft (`missingToolIssues`), so Bash is
  // the only group an edit can delete. When it is the only one there is,
  // `tools` goes whole: deleting a sole member can leave `{ , }`.
  const storedTools = isRecord(existing.tools) ? existing.tools : {};
  const deletesBash =
    Object.hasOwn(storedTools, "bash") && definition.tools?.bash === undefined;
  if (
    Object.hasOwn(existing, "tools") &&
    (definition.tools === undefined ||
      (deletesBash && Object.keys(storedTools).length === 1))
  )
    apply({ location: ["tools"], value: undefined });
  else if (deletesBash)
    apply({ location: ["tools", "bash"], value: undefined });
  for (const [name, after] of Object.entries(definition.tools ?? {}))
    if (after !== undefined)
      editList({ parent: storedTools, location: ["tools", name], after });

  return applyListEdits({ source: updated, configPath, lists });
}

type AuthoringGeneralCandidateOptions = {
  /** The runtime the shipped catalog a profile file resolves over is built for. */
  readonly runtimeInputs: RuntimeInputs;
  readonly configPath?: string;
  /** Existing user-owned declaration key. */
  readonly profile: string;
  readonly edit: Pick<ProfileAuthoringDraft, "name"> & {
    readonly emoji?: ProfileAuthoringDraft["definition"]["emoji"];
  };
};

/** Validate a profile key against the grammar enforced by profiles.schema.json. */
export function validateCustomProfileName({
  name,
  existingNames,
  currentName,
}: {
  readonly name: string;
  readonly existingNames: ReadonlySet<string>;
  readonly currentName?: string;
}): void {
  if (name.length === 0 || name !== name.trim())
    throw new Error(
      "profile name must be nonempty and have no surrounding whitespace",
    );
  if (name === prototypeDeclarationName)
    throw new Error(`profile name '${name}' is reserved`);
  assertProfileNameLength({ name });
  const prefix = reservedProfilePrefix({ name });
  if (prefix)
    throw new Error(
      `profile name '${name}' cannot begin with reserved prefix '${prefix}'`,
    );
  if (existingNames.has(name) && name !== currentName)
    throw new Error(`profile '${name}' already exists`);
}

type SourceTextEdit = {
  readonly offset: number;
  readonly length: number;
  readonly content: string;
};

function propertyNode(
  node: ReturnType<typeof parseTree> | undefined,
  name: string,
) {
  return node?.children?.find(
    (property) => property.children?.[0]?.value === name,
  );
}

/** Apply edits that all give their offsets in `source` as it is. */
function applySourceTextEdits({
  source,
  edits,
}: {
  readonly source: string;
  readonly edits: readonly SourceTextEdit[];
}): string {
  const ordered = [...edits].sort(
    (left, right) => left.offset - right.offset || left.length - right.length,
  );
  const pieces: string[] = [];
  let end = 0;
  for (const { offset, length, content } of ordered) {
    if (offset < end) throw new Error("overlapping JSONC token edits");
    pieces.push(source.slice(end, offset), content);
    end = offset + length;
  }
  pieces.push(source.slice(end));
  return pieces.join("");
}

function prepareAuthoringGeneralCandidate({
  options,
  source,
}: {
  readonly options: AuthoringGeneralCandidateOptions;
  readonly source: string;
}): string {
  const configPath = resolveProfileConfigPath({
    configPath: options.configPath,
  });
  const { document: parsed } = parseProfileSource({ source, configPath });
  if (!isMutationDocument(parsed))
    throw new ProfileConfigLoadError(
      configPath,
      "configuration must contain a profiles object",
    );
  try {
    validateCustomProfileName({
      name: options.edit.name,
      existingNames: new Set(Object.keys(parsed.profiles)),
      currentName: options.profile,
    });
  } catch (error) {
    throw new ProfileConfigLoadError(
      configPath,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (
    !Object.hasOwn(parsed.profiles, options.profile) ||
    isBuiltinProfileName({ name: options.profile })
  )
    throw new ProfileConfigLoadError(
      configPath,
      `profile '${options.profile}' does not exist`,
    );

  const root = parseTree(source, [], { allowTrailingComma: true });
  const profilesProperties = (root?.children ?? []).filter(
    (property) => property.children?.[0]?.value === "profiles",
  );
  const profilesProperty = profilesProperties[0];
  const profilesNode = profilesProperty?.children?.[1];
  const declarations = (profilesNode?.children ?? []).filter(
    (property) => property.children?.[0]?.value === options.profile,
  );
  const declaration = declarations[0];
  const key = declaration?.children?.[0];
  const definition = declaration?.children?.[1];
  if (
    profilesProperties.length !== 1 ||
    profilesNode?.type !== "object" ||
    declarations.length !== 1 ||
    key?.type !== "string" ||
    definition?.type !== "object"
  )
    throw new ProfileConfigMalformedError(
      configPath,
      `profile '${options.profile}' has no editable JSONC declaration`,
    );

  const edits: SourceTextEdit[] = [];
  if (options.edit.name !== options.profile)
    edits.push({
      offset: key.offset,
      length: key.length,
      content: JSON.stringify(options.edit.name),
    });
  const defaultProfile = propertyNode(root, "defaultProfile")?.children?.[1];
  if (
    defaultProfile?.type === "string" &&
    defaultProfile.value === options.profile
  )
    edits.push({
      offset: defaultProfile.offset,
      length: defaultProfile.length,
      content: JSON.stringify(options.edit.name),
    });
  for (const profile of profilesNode.children ?? []) {
    const profileDefinition = profile.children?.[1];
    const extendsNode = propertyNode(profileDefinition, "extends")
      ?.children?.[1];
    if (extendsNode?.type !== "array") continue;
    for (const parent of extendsNode.children ?? [])
      if (parent.type === "string" && parent.value === options.profile)
        edits.push({
          offset: parent.offset,
          length: parent.length,
          content: JSON.stringify(options.edit.name),
        });
  }
  let updated = applySourceTextEdits({ source, edits });
  const existingDefinition = parsed.profiles[options.profile];
  if (!isRecord(existingDefinition))
    throw new ProfileConfigMalformedError(
      configPath,
      `profile '${options.profile}' is not an object`,
    );
  const existingEmoji = existingDefinition.emoji;
  if (existingEmoji !== options.edit.emoji)
    updated = applyEdits(
      updated,
      modify(
        updated,
        ["profiles", options.edit.name, "emoji"],
        options.edit.emoji,
        {
          formattingOptions: jsoncFormatting,
        },
      ),
    );
  return updated;
}

/**
 * How authoring checks the prompt file a draft declares. The default reads
 * the user's own file. A caller that keeps prompt files elsewhere supplies
 * its own.
 */
type AuthoringPromptFiles = {
  /** Throws when the file cannot be used; `undefined` leaves none to create. */
  readonly validate: (
    input: Omit<Parameters<typeof validatePromptFile>[0], "allowMissing">,
  ) => PromptFileValidation | undefined;
};

const declaredPromptFiles: AuthoringPromptFiles = {
  validate: (input) => validatePromptFile({ ...input, allowMissing: true }),
};

/** What computing a draft's change needs; it writes nothing. */
type ProfileAuthoringValidationOptions = {
  /** The runtime the shipped catalog a profile file resolves over is built for. */
  readonly runtimeInputs: RuntimeInputs;
  readonly draft: ProfileAuthoringDraft;
  readonly configPath?: string;
  /** The source the draft changes; the file at `configPath` by default. */
  readonly readSource?: ProfileConfigSnapshotRuntime["readSource"];
  readonly promptFiles?: AuthoringPromptFiles;
};

export type ProfileAuthoringCommitOptions = Omit<
  ProfileAuthoringValidationOptions,
  "promptFiles"
> & {
  /** Defaults to the lockfile writer. */
  readonly writer?: ProfileSourceWriter;
  readonly expectedRevision?: string;
};

export type PreparedProfileAuthoringCommit = {
  readonly configPath: string;
  readonly sourceRevision: string;
  readonly source: string;
  readonly updated: string;
  readonly profile: string;
  readonly promptFile: PromptFileValidation | undefined;
  readonly resolvedConfig: PolicyConfig;
};

function authoringRuleIdentities({
  definition,
}: {
  readonly definition: ProfileAuthoringDraft["definition"];
}): readonly ProfileRuleIdentity[] {
  return [
    ...(definition.tools?.bash ?? []).map((rule) => ({
      kind: "bash" as const,
      pattern: rule.pattern,
      // Unparsed: an invalid scope must surface from the schema pass as an
      // issue, and the identity key reads only the scope fields.
      scope: rule,
    })),
    ...(definition.readPaths ?? []).map((rule) => ({
      kind: "read" as const,
      pattern: rule.pattern,
      pathMatch: rule.pathMatch,
      contexts: rule.contexts,
    })),
    ...(definition.writePaths ?? []).map((rule) => ({
      kind: "write" as const,
      pattern: rule.pattern,
      contexts: rule.contexts,
    })),
    ...(definition.protectedPathRules ?? []).map((rule) => ({
      kind: "protected" as const,
      pattern: rule.pattern,
    })),
  ];
}

function ruleSection({
  kind,
}: {
  readonly kind: RuleKind;
}): Extract<
  ProfileAuthoringSectionId,
  "bash" | "read" | "write" | "protected"
> {
  return kind;
}

function profileRuleIdentityIssues({
  definition,
}: {
  readonly definition: ProfileAuthoringDraft["definition"];
}): readonly ProfileAuthoringValidationIssue[] {
  const detector = createRuleIdentityOverlapDetector();
  const issues: ProfileAuthoringValidationIssue[] = [];
  for (const rule of authoringRuleIdentities({ definition })) {
    if (rule.contexts !== undefined && rule.contexts.length === 0) {
      issues.push({
        section: ruleSection({ kind: rule.kind }),
        code: "invalid-rule",
        message: `contexts for '${rule.pattern}' must not be empty`,
      });
      continue;
    }
    if (detector.overlapsPrior({ rule }))
      issues.push({
        section: ruleSection({ kind: rule.kind }),
        code: "overlapping-rules",
        message: `overlapping ${rule.kind} rules '${rule.pattern}'`,
      });
  }
  return issues;
}

function profileDefinitionFromDocument({
  source,
  profile,
  configPath,
}: {
  readonly source: string;
  readonly profile: string;
  readonly configPath: string;
}): Record<string, unknown> {
  const { document } = parseProfileSource({ source, configPath });
  if (!isMutationDocument(document))
    throw new ProfileConfigLoadError(
      configPath,
      "configuration must contain a profiles object",
    );
  const definition = document.profiles[profile];
  if (!isRecord(definition))
    throw new ProfileConfigLoadError(
      configPath,
      `profile '${profile}' does not exist`,
    );
  return definition;
}

/**
 * The stored custom tools a draft leaves out. Authoring keeps an emptied one
 * as `[]`, so leaving one out means the draft and the file disagree.
 */
function missingToolIssues({
  stored,
  definition,
}: {
  /** The stored declaration the draft edits. */
  readonly stored: unknown;
  readonly definition: ProfileAuthoringDraft["definition"];
}): readonly ProfileAuthoringValidationIssue[] {
  const storedTools = isRecord(stored) ? stored.tools : undefined;
  if (!isRecord(storedTools)) return [];
  const tools = definition.tools ?? {};
  return Object.keys(storedTools).flatMap((name) =>
    name === "bash" ||
    ownRecordValue({ record: tools, key: name }) !== undefined
      ? []
      : [
          {
            section: "customTools",
            code: "invalid-rule",
            message: `custom-tool group '${name}' is missing from the authoring draft`,
          },
        ],
  );
}

function profileSectionFromInstancePath({
  instancePath,
}: {
  readonly instancePath: string;
}): ProfileAuthoringSectionId {
  const segments = instancePath
    .split("/")
    .slice(1)
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (segments[0] !== "profiles" || segments.length < 3) return "general";
  const field = segments[2];
  if (field === "promptFile") return "prompt";
  if (field === "extends") return "composition";
  if (field === "transforms") return "transforms";
  if (field === "tools") return segments[3] === "bash" ? "bash" : "customTools";
  if (field === "readPaths") return "read";
  if (field === "writePaths") return "write";
  if (field === "protectedPathRules") return "protected";
  if (field === "sandbox") return "sandbox";
  if (field === "directoryGlobs") return "directoryGlobs";
  return "general";
}

function issueCodeForSection({
  section,
}: {
  readonly section: ProfileAuthoringSectionId;
}): ProfileAuthoringValidationIssueCode {
  const codes = {
    general: "invalid-profile",
    prompt: "invalid-prompt-file",
    composition: "invalid-composition",
    transforms: "invalid-transforms",
    bash: "invalid-rule",
    customTools: "invalid-rule",
    read: "invalid-rule",
    write: "invalid-rule",
    protected: "invalid-rule",
    sandbox: "invalid-sandbox",
    directoryGlobs: "invalid-directory-globs",
  } as const satisfies Record<
    ProfileAuthoringSectionId,
    ProfileAuthoringValidationIssueCode
  >;
  return codes[section];
}

function orderedUniqueAuthoringIssues({
  issues,
}: {
  readonly issues: readonly ProfileAuthoringValidationIssue[];
}): readonly ProfileAuthoringValidationIssue[] {
  const seen = new Set<string>();
  return profileAuthoringSectionIds.flatMap((section) =>
    issues.filter((issue) => {
      if (issue.section !== section) return false;
      const identity = `${issue.section}\0${issue.code}\0${issue.message}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    }),
  );
}

function throwAuthoringIssues({
  configPath,
  issues,
}: {
  readonly configPath: string;
  readonly issues: readonly ProfileAuthoringValidationIssue[];
}): never {
  throw new ProfileAuthoringValidationError({
    configPath,
    issues: orderedUniqueAuthoringIssues({ issues }),
  });
}

/** Prepare one exact raw CREATE/EDIT candidate without durable side effects. */
export function validateProfileAuthoringCommit({
  runtimeInputs,
  draft,
  configPath: requestedConfigPath,
  readSource,
  promptFiles = declaredPromptFiles,
}: ProfileAuthoringValidationOptions): PreparedProfileAuthoringCommit {
  const configPath = resolveProfileConfigPath({
    configPath: requestedConfigPath,
  });
  const { source, revision } = readMutationSource({ configPath, readSource });
  const { document: parsed } = parseProfileSource({ source, configPath });
  if (!isMutationDocument(parsed))
    throw new ProfileConfigLoadError(
      configPath,
      "configuration must contain a profiles object",
    );
  const issues: ProfileAuthoringValidationIssue[] = [
    ...profileRuleIdentityIssues({ definition: draft.definition }),
    ...(draft.mode === "edit"
      ? missingToolIssues({
          stored: ownRecordValue({
            record: parsed.profiles,
            key: draft.originalName,
          }),
          definition: draft.definition,
        })
      : []),
  ];
  try {
    validateCustomProfileName({
      name: draft.name,
      existingNames: new Set(Object.keys(parsed.profiles)),
      currentName: draft.mode === "edit" ? draft.originalName : undefined,
    });
  } catch (error) {
    const collision =
      Object.hasOwn(parsed.profiles, draft.name) &&
      (draft.mode !== "edit" || draft.name !== draft.originalName);
    issues.push({
      section: "general",
      code: collision ? "profile-exists" : "invalid-name",
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (draft.definition.directoryGlobs !== undefined) {
    const validation = validateDirectoryGlobs(draft.definition.directoryGlobs);
    if (!validation.valid)
      issues.push({
        section: "directoryGlobs",
        code: "invalid-directory-globs",
        message: `${validation.message} (${validation.code})`,
      });
  }
  let promptFile: PromptFileValidation | undefined;
  if (typeof draft.definition.promptFile === "string") {
    try {
      promptFile = promptFiles.validate({
        profile: draft.name,
        declaredPath: draft.definition.promptFile,
        home: runtimeInputs.home,
      });
    } catch (error) {
      issues.push({
        section: "prompt",
        code: "invalid-prompt-file",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (issues.length > 0) throwAuthoringIssues({ configPath, issues });

  let updated = source;
  if (draft.mode === "create") {
    if (Object.hasOwn(parsed.profiles, draft.name))
      throw new ProfileConfigLoadError(
        configPath,
        `profile '${draft.name}' already exists`,
      );
    updated = applyEdits(
      updated,
      modify(updated, ["profiles", draft.name], draft.definition, {
        formattingOptions: jsoncFormatting,
      }),
    );
  } else {
    updated = prepareAuthoringGeneralCandidate({
      options: {
        runtimeInputs,
        configPath,
        profile: draft.originalName,
        edit: { name: draft.name, emoji: draft.definition.emoji },
      },
      source: updated,
    });
    updated = applyDefinitionEdits({
      source: updated,
      configPath,
      profile: draft.name,
      definition: draft.definition,
    });
  }

  const { document: candidateDocument } = parseProfileSource({
    source: updated,
    configPath,
  });
  for (const error of Value.Errors(
    profileConfigFileSchema,
    candidateDocument,
  )) {
    const section = profileSectionFromInstancePath({
      instancePath: error.instancePath,
    });
    issues.push({
      section,
      code: issueCodeForSection({ section }),
      message: `schema validation failed at ${error.instancePath || "/"}: ${error.message}`,
    });
  }
  if (issues.length > 0) throwAuthoringIssues({ configPath, issues });

  let resolvedConfig: PolicyConfig;
  try {
    resolvedConfig = loadProfileConfigSource({
      runtimeInputs,
      configPath,
      source: updated,
      // Conflicts can be intentional precedence composition. The extension
      // adds a durable, active-profile reminder after the save succeeds.
      lintConflicts: false,
    });
  } catch (error) {
    if (!(error instanceof ProfileConfigLoadError) || !error.instancePath)
      throw error;
    const section = profileSectionFromInstancePath({
      instancePath: error.instancePath,
    });
    throwAuthoringIssues({
      configPath,
      issues: [
        {
          section,
          code: issueCodeForSection({ section }),
          message: error.details,
        },
      ],
    });
  }
  return {
    configPath,
    sourceRevision: revision,
    source,
    updated,
    profile: draft.name,
    promptFile,
    resolvedConfig,
  };
}

/** Commit the shared raw draft with one config replacement and prompt rollback. */
export function applyProfileAuthoringCommit(
  options: ProfileAuthoringCommitOptions,
): PreparedProfileAuthoringCommit {
  const configPath = resolveProfileConfigPath({
    configPath: options.configPath,
  });
  return (options.writer ?? lockfileProfileSourceWriter).run({
    configPath,
    operation: ({ write, assertExclusive }) => {
      // Prepare only after acquiring the lock so every mutation is replayed
      // against the latest complete source, including prompt-file creation.
      const prepared = validateProfileAuthoringCommit(options);
      if (
        options.expectedRevision !== undefined &&
        options.expectedRevision !== prepared.sourceRevision
      )
        throw new ProfileConfigConflictError(prepared.configPath);
      if (prepared.updated === prepared.source) return prepared;
      assertExclusive();
      const created = prepared.promptFile
        ? createMissingPromptFile({
            validation: prepared.promptFile,
            profile: prepared.profile,
          })
        : undefined;
      try {
        write({
          source: prepared.updated,
          expectedRevision: options.expectedRevision ?? prepared.sourceRevision,
        });
      } catch (error) {
        // A source that may be on disk still references the prompt file.
        if (!(error instanceof ProfileSourceReplacedError))
          rollbackCreatedPromptFile({ created });
        throw error;
      }
      return prepared;
    },
  });
}

/** One entry two lists share: where it is in each. */
type KeptEntry = { readonly before: number; readonly after: number };

/** The most entries, in order, that two lists share. */
function longestCommonSubsequence({
  before,
  after,
}: {
  readonly before: readonly string[];
  readonly after: readonly string[];
}): readonly KeptEntry[] {
  // The ends the lists share cost nothing below, so small edits are cheap.
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) start++;
  let ending = 0;
  while (
    ending < shortest - start &&
    before[before.length - 1 - ending] === after[after.length - 1 - ending]
  )
    ending++;
  const beforeEnd = before.length - ending;
  const afterEnd = after.length - ending;

  // Typed rows: the daemon runs this for lists as long as a profile may hold.
  const lengths = Array.from(
    { length: beforeEnd - start + 1 },
    () => new Uint32Array(afterEnd - start + 1),
  );
  for (let left = beforeEnd - start - 1; left >= 0; left--)
    for (let right = afterEnd - start - 1; right >= 0; right--)
      lengths[left][right] =
        before[start + left] === after[start + right]
          ? lengths[left + 1][right + 1] + 1
          : Math.max(lengths[left + 1][right], lengths[left][right + 1]);

  const kept: KeptEntry[] = [];
  for (let index = 0; index < start; index++)
    kept.push({ before: index, after: index });
  for (
    let left = 0, right = 0;
    start + left < beforeEnd && start + right < afterEnd;
  ) {
    if (before[start + left] === after[start + right])
      kept.push({ before: start + left++, after: start + right++ });
    else if (lengths[left + 1][right] >= lengths[left][right + 1]) left++;
    else right++;
  }
  for (let index = 0; index < ending; index++)
    kept.push({ before: beforeEnd + index, after: afterEnd + index });
  return kept;
}

/** A list to change entry by entry. */
type ListEdit = {
  /** Where it is in the document. */
  readonly location: readonly string[];
  /** What it holds; `undefined` when it is not declared. */
  readonly before: readonly unknown[] | undefined;
  readonly after: readonly unknown[];
};

/** Members to add to an object, by name. */
type NewMembers = Map<string, NewMembers | readonly unknown[]>;
const noMembers = (): NewMembers =>
  new Map<string, NewMembers | readonly unknown[]>();

function newMembersRecord({
  members,
}: {
  readonly members: NewMembers;
}): Record<string, unknown> {
  return Object.fromEntries(
    [...members].map(([name, value]) => [
      name,
      value instanceof Map ? newMembersRecord({ members: value }) : value,
    ]),
  );
}

/** The indentation of the line `offset` is on. */
function indentationAt({
  source,
  offset,
}: {
  readonly source: string;
  readonly offset: number;
}): string {
  const lineStart = source.lastIndexOf("\n", offset) + 1;
  return source.slice(lineStart, offset).match(/^\s*/u)?.[0] ?? "";
}

function indentedJson({
  value,
  indentation,
}: {
  readonly value: unknown;
  readonly indentation: string;
}): string {
  return JSON.stringify(value, undefined, jsoncFormatting.tabSize).replaceAll(
    "\n",
    `\n${indentation}`,
  );
}

const nodeEnd = ({ offset, length }: Node): number => offset + length;

/** Finds the comma after an entry or a member, past any comment. */
function createCommaFinder({
  source,
}: {
  readonly source: string;
}): (node: Node) => number | undefined {
  const scanner = createScanner(source, true);
  return (node) => {
    scanner.setPosition(nodeEnd(node));
    scanner.scan();
    const offset = scanner.getTokenOffset();
    return source[offset] === "," ? offset : undefined;
  };
}

/** The edit that adds `values` at the end of an array or an object. */
function appendEdit({
  source,
  container,
  commaAfter,
  values,
}: {
  readonly source: string;
  readonly container: Node;
  readonly commaAfter: ReturnType<typeof createCommaFinder>;
  /** Each value's text, given the indentation it is written at. */
  readonly values: readonly ((indentation: string) => string)[];
}): SourceTextEdit {
  const last = container.children?.at(-1);
  const outer = indentationAt({
    source,
    offset: last?.offset ?? container.offset,
  });
  const indentation =
    last === undefined
      ? `${outer}${" ".repeat(jsoncFormatting.tabSize)}`
      : outer;
  const text = `\n${indentation}${values
    .map((value) => value(indentation))
    .join(`,\n${indentation}`)}`;
  if (last === undefined)
    return {
      offset: container.offset + 1,
      length: 0,
      content: `${text}\n${outer}`,
    };
  const comma = commaAfter(last);
  return comma === undefined
    ? { offset: nodeEnd(last), length: 0, content: `,${text}` }
    : { offset: comma + 1, length: 0, content: text };
}

/**
 * The edits that make a stored array hold `after`. An entry in both keeps its
 * text. Entries and commas are deleted apart, so that no edit covers a
 * comment, and no two edits overlap.
 */
function arrayEdits({
  source,
  array,
  commaAfter,
  after,
  kept,
}: {
  readonly source: string;
  readonly array: Node;
  readonly commaAfter: ReturnType<typeof createCommaFinder>;
  readonly after: readonly unknown[];
  readonly kept: readonly KeptEntry[];
}): readonly SourceTextEdit[] {
  const nodes = array.children ?? [];
  const edits: SourceTextEdit[] = [];
  const remove = (node: Node): void => {
    edits.push({ offset: node.offset, length: node.length, content: "" });
    const comma = commaAfter(node);
    if (comma !== undefined)
      edits.push({ offset: comma, length: 1, content: "" });
  };
  const indentation =
    nodes.length === 0
      ? ""
      : indentationAt({ source, offset: nodes[0].offset });
  let nextBefore = 0;
  let nextAfter = 0;
  // Each gap before a kept entry, then the one after the last.
  for (const end of [...kept, { before: nodes.length, after: after.length }]) {
    const removed = nodes.slice(nextBefore, end.before);
    const added = after.slice(nextAfter, end.after);
    nextBefore = end.before + 1;
    nextAfter = end.after + 1;
    if (added.length === 0) {
      removed.forEach(remove);
      continue;
    }
    const separator = `,\n${indentation}`;
    const text = added
      .map((value) => indentedJson({ value, indentation }))
      .join(separator);
    if (removed.length > 0) {
      // The first one's comma stays, for what follows.
      const [first, ...rest] = removed;
      edits.push({ offset: first.offset, length: first.length, content: text });
      rest.forEach(remove);
    } else if (end.before < nodes.length)
      edits.push({
        offset: nodes[end.before].offset,
        length: 0,
        content: `${text}${separator}`,
      });
    else
      edits.push(
        appendEdit({
          source,
          container: array,
          commaAfter,
          values: added.map(
            (value) => (at: string) => indentedJson({ value, indentation: at }),
          ),
        }),
      );
  }
  return edits;
}

/**
 * `source` with each list changed, from one parse however many there are; an
 * unchanged one costs none. Replacing a whole array would lose the comments
 * on its unchanged entries. Throws `ProfileConfigMalformedError` when a list
 * is not in the source as `before` has it.
 */
function applyListEdits({
  source,
  configPath,
  lists,
}: {
  readonly source: string;
  readonly configPath: string;
  readonly lists: readonly ListEdit[];
}): string {
  const changed = lists
    .map(({ location, before, after }) => ({
      location,
      after,
      beforeKeys: before?.map(canonicalSerialization),
      afterKeys: after.map(canonicalSerialization),
    }))
    .filter(
      ({ beforeKeys, afterKeys }) => !isDeepStrictEqual(beforeKeys, afterKeys),
    );
  if (changed.length === 0) return source;

  const root = parseTree(source, [], { allowTrailingComma: true });
  const commaAfter = createCommaFinder({ source });
  const edits: SourceTextEdit[] = [];
  const newMembers = new Map<Node, NewMembers>();
  for (const { location, after, beforeKeys, afterKeys } of changed) {
    const malformed = () =>
      new ProfileConfigMalformedError(
        configPath,
        `${location.join(".")} is not the list it was read as`,
      );
    let node = root;
    let depth = 0;
    for (; depth < location.length; depth++) {
      const member = propertyNode(node, location[depth])?.children?.[1];
      if (member === undefined) break;
      node = member;
    }
    if (node === undefined) throw malformed();
    if (depth === location.length) {
      if (
        node.type !== "array" ||
        beforeKeys === undefined ||
        node.children?.length !== beforeKeys.length
      )
        throw malformed();
      edits.push(
        ...arrayEdits({
          source,
          array: node,
          commaAfter,
          after,
          kept: longestCommonSubsequence({
            before: beforeKeys,
            after: afterKeys,
          }),
        }),
      );
      continue;
    }
    if (node.type !== "object" || beforeKeys !== undefined) throw malformed();
    let members: NewMembers = newMembers.get(node) ?? noMembers();
    newMembers.set(node, members);
    for (const name of location.slice(depth, -1)) {
      const known = members.get(name);
      const inner: NewMembers = known instanceof Map ? known : noMembers();
      members.set(name, inner);
      members = inner;
    }
    members.set(location[location.length - 1], after);
  }
  for (const [container, members] of newMembers)
    edits.push(
      appendEdit({
        source,
        container,
        commaAfter,
        values: Object.entries(newMembersRecord({ members })).map(
          ([name, value]) =>
            (indentation: string) =>
              `${JSON.stringify(name)}: ${indentedJson({ value, indentation })}`,
        ),
      }),
    );
  return applySourceTextEdits({ source, edits });
}

function removeRuleIdentity({
  rules,
  pattern,
  scope,
  contexts,
  unscopedKind,
  pathMatch,
}: {
  readonly rules: Array<Record<string, unknown>>;
  readonly pattern: string;
  /** A Bash rule's identity is its pattern and every scope field, exactly. */
  readonly scope: BashRuleScope | undefined;
  readonly contexts: readonly PathContext[] | undefined;
  readonly unscopedKind: boolean;
  readonly pathMatch: ProfileRuleChange["pathMatch"];
}): Array<Record<string, unknown>> {
  const removedKey = bashRuleIdentityKey({ pattern, scope });
  if (unscopedKind || contexts === undefined)
    return rules.filter(
      (rule) =>
        rule.pattern !== pattern ||
        rule.pathMatch !== pathMatch ||
        Array.isArray(rule.contexts) ||
        // The row's pattern already equals `pattern` (checked above).
        bashRuleIdentityKey({ pattern, scope: rule }) !== removedKey,
    );
  const removedContexts = new Set(contexts.map(String));
  const retained: Array<Record<string, unknown>> = [];
  for (const existing of rules) {
    if (existing.pattern !== pattern || existing.pathMatch !== pathMatch) {
      retained.push(existing);
      continue;
    }
    const old = Array.isArray(existing.contexts)
      ? existing.contexts.map(String)
      : [];
    if (old.length === 0) {
      retained.push(existing);
      continue;
    }
    const remaining = old.filter((context) => !removedContexts.has(context));
    if (remaining.length > 0)
      retained.push({ ...existing, contexts: remaining });
  }
  return retained;
}

/** Equal for two list entries that are the same, however keys are ordered. */
function canonicalSerialization(entry: unknown): string {
  return JSON.stringify(
    isRecord(entry)
      ? Object.fromEntries(
          Object.entries(entry).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
      : entry,
  );
}

type PreparedProfileRuleChanges = {
  readonly configPath: string;
  readonly sourceRevision: string;
  readonly source: string;
  readonly updated: string;
};

/** Build and validate the mutation input before any durable write occurs. */
function prepareProfileRuleChanges(
  options: PrepareProfileRuleChangesOptions,
): PreparedProfileRuleChanges {
  const configPath = resolveProfileConfigPath({
    configPath: options.configPath,
  });
  if (options.changes.length === 0)
    throw new ProfileConfigLoadError(
      configPath,
      "at least one rule or metadata change is required",
    );
  for (const change of options.changes) {
    if (
      (change.kind === "bash" || change.kind === "protected") &&
      Object.hasOwn(change, "contexts") &&
      Reflect.get(change, "contexts") !== undefined
    )
      throw new ProfileConfigLoadError(
        configPath,
        `contexts are not valid for ${change.kind}`,
      );
  }
  for (const change of options.changes)
    if (
      change.kind === "bash" &&
      change.scope?.sandbox === "off" &&
      !options.userPresenceProven
    )
      throw new UnsandboxedRuleRequiresUserPresenceError({
        pattern: change.pattern,
      });
  assertUnambiguousProfileRuleChanges({
    changes: options.changes,
    configPath,
  });
  for (const change of options.changes)
    if (!Value.Check(durableDecisionSchema, change.decision))
      throw new ProfileConfigLoadError(
        configPath,
        `invalid durable decision '${String(change.decision)}' for '${change.pattern}'`,
      );
  const { source, revision } =
    options.sourceOverride === undefined
      ? readMutationSource({ configPath })
      : {
          source: options.sourceOverride,
          revision: profileSourceRevision({ source: options.sourceOverride }),
        };
  const { document: parsed } = parseProfileSource({ source, configPath });
  if (!isMutationDocument(parsed))
    throw new ProfileConfigLoadError(
      configPath,
      "configuration must contain a profiles object",
    );
  const targetExists = Object.hasOwn(parsed.profiles, options.target.profile);
  if (options.target.mode === "update" && !targetExists)
    throw new ProfileConfigLoadError(
      configPath,
      `profile '${options.target.profile}' does not exist`,
    );
  const profilePath = ["profiles", options.target.profile];
  const locationFor = (kind: RuleKind): readonly string[] =>
    kind === "bash"
      ? [...profilePath, "tools", "bash"]
      : kind === "protected"
        ? [...profilePath, "protectedPathRules"]
        : [...profilePath, kind === "read" ? "readPaths" : "writePaths"];
  const collections = new Map<
    string,
    {
      location: readonly string[];
      before: Array<Record<string, unknown>> | undefined;
      after: Array<Record<string, unknown>>;
    }
  >();
  const collectionFor = (kind: RuleKind) => {
    const location = locationFor(kind);
    const key = JSON.stringify(location);
    const known = collections.get(key);
    if (known) return known;
    const current = location.reduce<unknown>(
      (value, segment) =>
        typeof value === "object" && value !== null
          ? Reflect.get(value, segment)
          : undefined,
      parsed,
    );
    const before: Array<Record<string, unknown>> = [];
    if (Array.isArray(current)) {
      const items: unknown[] = current;
      for (const item of items) {
        if (typeof item !== "object" || item === null || Array.isArray(item))
          continue;
        const record: Record<string, unknown> = {};
        for (const key of Object.keys(item))
          record[key] = Reflect.get(item, key);
        before.push(record);
      }
    }
    const collection = {
      location,
      before: current === undefined ? undefined : before,
      after: [...before],
    };
    collections.set(key, collection);
    return collection;
  };

  // Build every collection's final state in memory before touching JSONC.
  // This keeps pattern swaps independent of submitted row order and lets each
  // array be edited exactly once, preserving unchanged syntax nodes.
  for (const change of options.changes) {
    if (!change.replacePattern || change.replacePattern === change.pattern)
      continue;
    const collection = collectionFor(change.kind);
    collection.after = removeRuleIdentity({
      rules: collection.after,
      pattern: change.replacePattern,
      scope: change.scope,
      contexts: change.contexts,
      unscopedKind: change.kind === "bash" || change.kind === "protected",
      pathMatch: change.pathMatch,
    });
  }
  for (const change of options.changes) {
    const collection = collectionFor(change.kind);
    const unscopedKind = change.kind === "bash" || change.kind === "protected";
    collection.after = removeRuleIdentity({
      rules: collection.after,
      pattern: change.pattern,
      scope: change.scope,
      contexts: change.contexts,
      unscopedKind,
      pathMatch: change.pathMatch,
    });
    const rule: Record<string, unknown> = {
      pattern: change.pattern,
      ...change.scope,
      decision: change.decision,
    };
    if (change.pathMatch !== undefined) rule.pathMatch = change.pathMatch;
    if (change.guidance !== undefined) rule.guidance = change.guidance;
    if (!unscopedKind && change.contexts !== undefined)
      rule.contexts = [...new Set(change.contexts)];
    collection.after.push(rule);
  }
  const updated = applyListEdits({
    source,
    configPath,
    lists: [...collections.values()],
  });
  // Validate even a byte-identical candidate. An invalid existing source must
  // never be reported as a successful no-op authoring operation.
  return {
    configPath,
    sourceRevision: revision,
    source,
    updated,
  };
}

/** Commit a prepared mutation; returns the revision the file is at after. */
function commitPreparedProfileRuleChanges({
  runtimeInputs,
  prepared,
  expectedRevision,
  write,
  lintConflicts = true,
}: {
  /** The runtime the shipped catalog a profile file resolves over is built for. */
  readonly runtimeInputs: RuntimeInputs;
  readonly prepared: PreparedProfileRuleChanges;
  readonly expectedRevision?: string;
  readonly write: ProfileSourceAccess["write"];
  /** Off when the host has no terminal for the conflict lint to warn on. */
  readonly lintConflicts?: boolean;
}): { readonly revision: string } {
  // Validate before anything is written.
  loadProfileConfigSource({
    runtimeInputs,
    configPath: prepared.configPath,
    source: prepared.updated,
    lintConflicts,
  });
  if (
    expectedRevision !== undefined &&
    expectedRevision !== prepared.sourceRevision
  )
    throw new ProfileConfigConflictError(prepared.configPath);
  if (prepared.updated === prepared.source)
    return { revision: prepared.sourceRevision };
  write({
    source: prepared.updated,
    expectedRevision: expectedRevision ?? prepared.sourceRevision,
  });
  return { revision: profileSourceRevision({ source: prepared.updated }) };
}

/** Apply a set of rule changes in one validated, atomic mutation. */
export function applyProfileRuleChanges(
  options: ApplyProfileRuleChangesOptions,
): void {
  const configPath = resolveProfileConfigPath({
    configPath: options.configPath,
  });
  (options.writer ?? lockfileProfileSourceWriter).run({
    configPath,
    operation: ({ write }) => {
      // Rebuild the intended mutation from the just-locked source rather than
      // committing a candidate prepared by a concurrent writer's snapshot.
      commitPreparedProfileRuleChanges({
        runtimeInputs: options.runtimeInputs,
        prepared: prepareProfileRuleChanges({
          ...options,
          // Pi cannot prove presence.
          userPresenceProven: false,
        }),
        expectedRevision: options.expectedRevision,
        write,
      });
    },
  });
}

/** Immutable, portable request for appending local custom-tool declarations. */
export type AppendCustomToolRulesRequest = {
  /** Defaults to the lockfile writer. */
  readonly writer?: ProfileSourceWriter;
  /** The runtime the shipped catalog a profile file resolves over is built for. */
  readonly runtimeInputs: RuntimeInputs;
  /** The reviewed destination; callers may not silently fall back to HOME. */
  readonly configPath: string;
  /** Revision from the exact snapshot the caller presented for review. */
  readonly expectedRevision: string;
  readonly profile: string;
  readonly toolName: string;
  readonly rules: readonly CustomToolRule[];
};

/** The append outcome is domain-facing so UI callers need not interpret throws. */
export type AppendCustomToolRulesOutcome =
  | { readonly status: "committed" }
  | { readonly status: "stale" }
  | { readonly status: "rejected"; readonly reason: string }
  | { readonly status: "failed"; readonly error: Error };

function failedCustomToolAppend({
  error,
}: {
  readonly error: unknown;
}): AppendCustomToolRulesOutcome {
  return {
    status: "failed",
    error: error instanceof Error ? error : new Error(String(error)),
  };
}

/** `source` with custom-tool rules appended to a profile's local ones. */
function sourceWithCustomToolRules({
  source,
  configPath,
  profile,
  toolName,
  rules,
}: Pick<
  AppendCustomToolRulesRequest,
  "configPath" | "profile" | "toolName" | "rules"
> & { readonly source: string }): string {
  const { document: parsed } = parseProfileSource({ source, configPath });
  // All mutation inputs cross the same TypeBox schema boundary as the
  // loader before individual JSON values are inspected below.
  let validatedConfig: ProfileConfigFile;
  try {
    validatedConfig = parseOrThrow({
      unverifiedData: parsed,
      schema: profileConfigFileSchema,
      message: "schema validation failed",
    });
  } catch (error) {
    throw new ProfileConfigSchemaInvalidError(
      configPath,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (!Object.hasOwn(validatedConfig.profiles, profile))
    throw new ProfileConfigLoadError(
      configPath,
      `profile '${profile}' does not exist`,
    );
  const definition = validatedConfig.profiles[profile];
  const tools = definition.tools;
  // Bracket lookup would read Object.prototype for a valid JSON key such
  // as "__proto__". Only an own declaration is authoritative.
  const existing =
    tools && Object.hasOwn(tools, toolName) ? tools[toolName] : undefined;
  const existingRules = parseOrThrow({
    unverifiedData: existing ?? [],
    schema: customToolRuleArraySchema,
    message: `tools.${toolName} must be an array of custom-tool rules`,
  });
  const appendedRules = parseOrThrow({
    unverifiedData: rules,
    schema: customToolRuleArraySchema,
    message: "invalid custom-tool rules",
  });
  return applyListEdits({
    source,
    configPath,
    lists: [
      {
        location: ["profiles", profile, "tools", toolName],
        before: existing === undefined ? undefined : existingRules,
        after: [...existingRules, ...appendedRules],
      },
    ],
  });
}

/** Append validated custom-tool declarations without replacing existing local rules. */
export function appendCustomToolRules({
  writer = lockfileProfileSourceWriter,
  runtimeInputs,
  configPath,
  expectedRevision,
  profile,
  toolName,
  rules,
}: AppendCustomToolRulesRequest): AppendCustomToolRulesOutcome {
  const nameError = customToolNameError({ name: toolName });
  if (nameError !== undefined) return { status: "rejected", reason: nameError };
  if (rules.length === 0)
    return {
      status: "rejected",
      reason: "at least one custom-tool rule is required",
    };
  try {
    writer.run({
      configPath,
      operation: ({ write }) => {
        const { source, revision } = readMutationSource({ configPath });
        if (revision !== expectedRevision)
          throw new ProfileConfigConflictError(configPath);
        const updated = sourceWithCustomToolRules({
          source,
          configPath,
          profile,
          toolName,
          rules,
        });
        // Validate the complete post-mutation document before its atomic write.
        loadProfileConfigSource({
          runtimeInputs,
          configPath,
          source: updated,
        });
        write({ source: updated, expectedRevision });
      },
    });
    return { status: "committed" };
  } catch (error) {
    if (error instanceof ProfileConfigConflictError) return { status: "stale" };
    if (
      error instanceof ProfileConfigLockTimeoutError ||
      error instanceof ProfileConfigUnreadableError ||
      error instanceof ProfileConfigMalformedError ||
      error instanceof ProfileConfigSchemaInvalidError
    )
      return failedCustomToolAppend({ error });
    if (error instanceof ProfileConfigLoadError)
      return { status: "rejected", reason: error.details };
    return failedCustomToolAppend({ error });
  }
}

type CustomToolRuleEdit = Extract<
  ProfileRuleEdit,
  { readonly kind: "customTool" }
>;

/** An edit's row as the change that replaces its identity in the profile. */
function ruleChangeOf({
  edit,
  configPath,
}: {
  readonly edit: Exclude<ProfileRuleEdit, CustomToolRuleEdit>;
  readonly configPath: string;
}): ProfileRuleChange {
  const { pattern, guidance } = edit.rule;
  const decision = durableDecisionOf({ rule: edit.rule, configPath });
  const common = { pattern, guidance, decision };
  switch (edit.kind) {
    case "bash":
      return {
        ...common,
        kind: edit.kind,
        scope: bashRuleScope({ rule: edit.rule }),
      };
    case "read":
      return {
        ...common,
        kind: edit.kind,
        contexts: edit.rule.contexts,
        pathMatch: edit.rule.pathMatch,
      };
    case "write":
      return { ...common, kind: edit.kind, contexts: edit.rule.contexts };
    case "protected":
      return { ...common, kind: edit.kind };
  }
}

/** A saved rule answers an ASK, so it must allow or deny, never ask again. */
function durableDecisionOf({
  rule,
  configPath,
}: {
  readonly rule: ProfileRuleEdit["rule"];
  readonly configPath: string;
}): DurableDecision {
  if (rule.decision === "ask")
    throw new ProfileConfigLoadError(
      configPath,
      "a saved rule must allow or deny, not ask",
    );
  return rule.decision;
}

/** The rules to append to each custom tool, in the order they were given. */
function customToolRulesByName({
  edits,
  configPath,
}: {
  readonly edits: readonly CustomToolRuleEdit[];
  readonly configPath: string;
}): ReadonlyMap<string, readonly CustomToolRule[]> {
  const rulesByName = new Map<string, CustomToolRule[]>();
  for (const { toolName, rule } of edits) {
    const nameError = customToolNameError({ name: toolName });
    if (nameError !== undefined)
      throw new ProfileConfigLoadError(configPath, nameError);
    durableDecisionOf({ rule, configPath });
    const rules = rulesByName.get(toolName);
    if (rules === undefined) rulesByName.set(toolName, [rule]);
    else rules.push(rule);
  }
  return rulesByName;
}

/**
 * Save reviewed rules of any kind to one profile, in one write: all of them
 * or none. A Bash, path or protected-path rule replaces the one with its
 * identity; a custom-tool rule is appended after the tool's others. Returns
 * the revision the profile file is at afterwards. Throws
 * `ProfileConfigConflictError` when the file is not at `expectedRevision`,
 * `UnsandboxedRuleRequiresUserPresenceError`, or `ProfileConfigLoadError`
 * for edits that do not make a valid profile file, writing nothing.
 */
export function applyProfileRuleEdits({
  writer = lockfileProfileSourceWriter,
  runtimeInputs,
  configPath,
  expectedRevision,
  profile,
  edits,
  userPresenceProven,
}: Required<
  Pick<ApplyProfileRuleChangesOptions, "configPath" | "expectedRevision">
> &
  Pick<
    PrepareProfileRuleChangesOptions,
    "writer" | "runtimeInputs" | "userPresenceProven"
  > & {
    readonly profile: string;
    readonly edits: readonly ProfileRuleEdit[];
  }): { readonly revision: string } {
  return writer.run({
    configPath,
    operation: ({ write }) => {
      const { source, revision } = readMutationSource({ configPath });
      // First, so a stale save is told so even when its edits are invalid too.
      if (revision !== expectedRevision)
        throw new ProfileConfigConflictError(configPath);
      const changes = edits
        .filter((edit) => edit.kind !== "customTool")
        .map((edit) => ruleChangeOf({ edit, configPath }));
      const prepared: PreparedProfileRuleChanges =
        changes.length === 0
          ? { configPath, source, sourceRevision: revision, updated: source }
          : prepareProfileRuleChanges({
              runtimeInputs,
              configPath,
              target: { mode: "update", profile },
              changes,
              userPresenceProven,
              sourceOverride: source,
            });
      const customToolRules = customToolRulesByName({
        edits: edits.filter((edit) => edit.kind === "customTool"),
        configPath,
      });
      const updated = [...customToolRules].reduce(
        (current, [toolName, rules]) =>
          sourceWithCustomToolRules({
            source: current,
            configPath,
            profile,
            toolName,
            rules,
          }),
        prepared.updated,
      );
      return commitPreparedProfileRuleChanges({
        runtimeInputs,
        prepared: { ...prepared, updated },
        expectedRevision,
        write,
        lintConflicts: false,
      });
    },
  });
}
