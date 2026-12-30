import { Type, type Static, type TLiteral } from "typebox";
import { Value } from "typebox/value";
import type { RuntimeInputs } from "../runtimeInputs";
import type { sandboxNetworkModeSchema } from "../policyHelpers";
import { parseOrThrow } from "../policyHelpers";

/**
 * What no ExecSpec string may hold: a NUL byte, or an unpaired UTF-16
 * surrogate, which no JSON parser that decodes to Unicode scalar values
 * (serde_json, so guard-sbpl) accepts. The patterns are Unicode-mode
 * (ECMA-262 `u`, as TypeBox compiles them), where a surrogate pair is one
 * code point outside this range and an unpaired surrogate is its own.
 */
const forbidden = "\\u0000\\uD800-\\uDFFF";

/**
 * One path segment that is neither `.` nor `..`, without a slash or a
 * forbidden character. Written without lookahead.
 */
const segment = `(?:[^/.${forbidden}][^/${forbidden}]*|\\.[^/.${forbidden}][^/${forbidden}]*|\\.\\.[^/${forbidden}]+)`;

/**
 * An absolute, normalized path: `/`, or `/`-separated segments with no empty,
 * `.` or `..` segment and no trailing slash.
 */
export const normalizedAbsolutePathSchema = Type.String({
  pattern: `^/(?:${segment}(?:/${segment})*)?$`,
});

const pathRootsSchema = Type.Array(normalizedAbsolutePathSchema, {
  uniqueItems: true,
});

/** An exec argument: any text without a forbidden character. */
const argumentSchema = Type.String({ pattern: `^[^${forbidden}]*$` });

/**
 * An exact Mach service name, as runtime requirements declare them
 * (`sandboxMachServices`). A `*` is refused: sandbox-runtime reads a
 * trailing one as a name prefix, a wider grant than any audited service.
 */
const machServiceNameSchema = Type.String({
  pattern: `^[^${forbidden}*]+$`,
});

/**
 * The value sandbox-runtime 0.0.71's macOS wrapper gives `SANDBOX_RUNTIME`
 * in every sandboxed command.
 */
const sandboxRuntimeMarker = "1";

/**
 * The flag sandbox-runtime 0.0.71 puts in `JAVA_TOOL_OPTIONS` when network
 * is denied with local binding: Seatbelt's loopback filter does not match
 * the IPv4-mapped IPv6 addresses Java's dual-stack sockets connect from.
 */
const javaPreferIpv4StackOption = "-Djava.net.preferIPv4Stack=true";

/**
 * `JAVA_TOOL_OPTIONS` as the overlay sets it: any text without a forbidden
 * character that contains the flag. sandbox-runtime keeps an inherited
 * value that already contains it unchanged, so the flag need not come last.
 */
const javaToolOptionsSchema = Type.String({
  pattern: `^[^${forbidden}]*${javaPreferIpv4StackOption.replaceAll(".", "\\.")}[^${forbidden}]*$`,
});

/**
 * The environment `guard-exec` sets over the one it inherits, and nothing
 * else: what sandbox-runtime 0.0.71's wrapper sets for pi-guard's config,
 * without its proxy variables (`guard-exec` runs no proxy). Closed, so a
 * spec cannot carry any other variable.
 */
const environmentProperties = {
  /** The session's Guard scratch directory. */
  TMPDIR: normalizedAbsolutePathSchema,
  SANDBOX_RUNTIME: Type.Literal(sandboxRuntimeMarker),
};
const environmentSchema = Type.Object(environmentProperties, {
  additionalProperties: false,
});
/**
 * The overlay when network is denied with local binding: also
 * `JAVA_TOOL_OPTIONS`, the inherited value with the IPv4 flag appended.
 */
const localBindingEnvironmentSchema = Type.Object(
  { ...environmentProperties, JAVA_TOOL_OPTIONS: javaToolOptionsSchema },
  { additionalProperties: false },
);

/**
 * Each network mode's own schema, so the variants below name every mode.
 * Allow or deny; profiles have no domain list. sandbox-runtime's weaker
 * network isolation is derived: on exactly when the mode is `allow`.
 */
const networkMode = {
  allow: Type.Literal("allow"),
  deny: Type.Literal("deny"),
} as const satisfies {
  readonly [Mode in Static<typeof sandboxNetworkModeSchema>]: TLiteral<Mode>;
};
/** Network denied with local binding: the only case with JAVA_TOOL_OPTIONS. */
const localBindingNetworkSchema = Type.Object(
  { mode: networkMode.deny, allowLocalBinding: Type.Literal(true) },
  { additionalProperties: false },
);
/** Every other network: allowed (with or without local binding), or denied. */
const otherNetworkSchema = Type.Union([
  Type.Object(
    { mode: networkMode.allow, allowLocalBinding: Type.Boolean() },
    { additionalProperties: false },
  ),
  Type.Object(
    { mode: networkMode.deny, allowLocalBinding: Type.Literal(false) },
    { additionalProperties: false },
  ),
]);

const execFilesystemSchema = Type.Object(
  {
    readAllowRoots: pathRootsSchema,
    readDenyRoots: pathRootsSchema,
    writeAllowRoots: pathRootsSchema,
    writeDenyRoots: pathRootsSchema,
  },
  { additionalProperties: false },
);

/** The fields every `ExecSpec` has, whatever its network. */
const execSpecProperties = {
  version: Type.Literal(1),
  /** The shell and its arguments; the shell itself is an absolute path. */
  argv: Type.Array(argumentSchema, {
    minItems: 1,
    prefixItems: [normalizedAbsolutePathSchema],
  }),
  cwd: normalizedAbsolutePathSchema,
  /**
   * The session's root: `guard-sbpl` anchors sandbox-runtime's mandatory
   * denies (its dangerous files and directories) here, whatever the cwd,
   * as sandbox-runtime anchors them at Pi's process cwd today.
   */
  sessionRoot: normalizedAbsolutePathSchema,
  /**
   * The session user's home, which the daemon supplies: sandbox-runtime
   * joins its default write paths (`~/.npm/_logs`, `~/.claude/debug`) onto
   * `os.homedir()`, and `guard-exec` joins them onto this instead of reading
   * its own environment.
   */
  home: normalizedAbsolutePathSchema,
  /**
   * The run's unique tag. The profile writes it into every denial message
   * so the daemon's one `log stream` can attribute kernel denials to the
   * run. Base64, `_` and `-` only: it is written into an SBPL string.
   */
  logTag: Type.String({
    minLength: 1,
    maxLength: 256,
    pattern: "^[A-Za-z0-9+/=_-]+$",
  }),
  filesystem: execFilesystemSchema,
  /** macOS Apple Events and LaunchServices handoffs (for example `open`). */
  allowAppleEvents: Type.Boolean(),
  /** Audited exact Mach service names, never a prefix. */
  allowMachLookup: Type.Array(machServiceNameSchema, { uniqueItems: true }),
};

/**
 * The platform-neutral description of one sandboxed shell run (D32). The
 * core produces it from policy, the daemon returns it from `exec.redeem`,
 * and `guard-sbpl` compiles it to SBPL. It replaces sandbox-runtime's
 * `SandboxSpec` shape. `guard-exec` inherits its parent's environment and
 * sets only the spec's `env` overlay over it.
 *
 * Keyed on the network: `env.JAVA_TOOL_OPTIONS` is present exactly when
 * network is denied with local binding, as sandbox-runtime sets it.
 */
export const execSpecSchema = Type.Union([
  Type.Object(
    {
      ...execSpecProperties,
      env: localBindingEnvironmentSchema,
      network: localBindingNetworkSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...execSpecProperties,
      env: environmentSchema,
      network: otherNetworkSchema,
    },
    { additionalProperties: false },
  ),
]);

export type ExecSpec = Static<typeof execSpecSchema>;

/**
 * The policy half of one run, as sandbox translation resolves it from the
 * profile. Translation's `SandboxSpec` has this shape and more.
 */
export type ExecPolicy = {
  readonly network: ExecSpec["network"]["mode"];
  readonly allowLocalBinding: boolean;
  readonly allowAppleEvents: boolean;
  /** Absent when no runtime requirement selects a Mach service. */
  readonly allowMachLookup?: readonly string[];
  readonly filesystem: {
    readonly [Roots in keyof ExecSpec["filesystem"]]: readonly string[];
  };
};

/**
 * The `ExecSpec` for running `argv` in `cwd` under `policy` (D32). The
 * daemon supplies the run's context: the session root that anchors the
 * mandatory denies, which need not be the cwd, the session user's home, the
 * log tag, the session's scratch directory and its inherited
 * `JAVA_TOOL_OPTIONS`. The result is
 * validated against `execSpecSchema`, so a path that is not absolute and
 * normalized throws here rather than reaching `guard-exec`.
 */
export function execSpecFor({
  policy,
  argv,
  cwd,
  sessionRoot,
  home,
  logTag,
  scratchDirectory,
  inheritedJavaToolOptions,
}: {
  readonly policy: ExecPolicy;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly sessionRoot: RuntimeInputs["sessionRoot"];
  /** The session user's home. */
  readonly home: RuntimeInputs["home"];
  readonly logTag: string;
  readonly scratchDirectory: string;
  /** The session's own `JAVA_TOOL_OPTIONS`, if it has one. */
  readonly inheritedJavaToolOptions: string | undefined;
}): ExecSpec {
  const network = {
    mode: policy.network,
    allowLocalBinding: policy.allowLocalBinding,
  };
  const { filesystem } = policy;
  return parseOrThrow({
    unverifiedData: {
      version: 1,
      argv: [...argv],
      cwd,
      sessionRoot,
      home,
      logTag,
      env: execEnvironment({
        // The outer parse would also reject it (as TMPDIR), but only with
        // that field's message; this names the argument the caller passed.
        scratchDirectory: parseOrThrow({
          unverifiedData: scratchDirectory,
          schema: normalizedAbsolutePathSchema,
          message: "Invalid scratch directory",
        }),
        network,
        inheritedJavaToolOptions,
      }),
      filesystem: {
        readAllowRoots: [...filesystem.readAllowRoots],
        readDenyRoots: [...filesystem.readDenyRoots],
        writeAllowRoots: [...filesystem.writeAllowRoots],
        writeDenyRoots: [...filesystem.writeDenyRoots],
      },
      network,
      allowAppleEvents: policy.allowAppleEvents,
      allowMachLookup: [...(policy.allowMachLookup ?? [])],
    },
    schema: execSpecSchema,
    message: "Invalid ExecSpec from policy",
  });
}

/**
 * The overlay when network is denied with local binding, as sandbox-runtime
 * 0.0.71's macOS wrapper computes it. Its `JAVA_TOOL_OPTIONS` appends the
 * IPv4 flag to the session's inherited value, joined exactly as
 * sandbox-runtime joins them: unchanged when it already contains the flag,
 * else the non-empty parts joined by one space.
 */
export function localBindingEnvironment({
  scratchDirectory,
  inheritedJavaToolOptions,
}: {
  readonly scratchDirectory: Static<typeof normalizedAbsolutePathSchema>;
  /** The session's own `JAVA_TOOL_OPTIONS`, if it has one. */
  readonly inheritedJavaToolOptions: string | undefined;
}): Static<typeof localBindingEnvironmentSchema> {
  const inherited = inheritedJavaToolOptions ?? "";
  const javaToolOptions = inherited.includes(javaPreferIpv4StackOption)
    ? inherited
    : [inherited, javaPreferIpv4StackOption].filter(Boolean).join(" ");
  return {
    ...baseEnvironment({ scratchDirectory }),
    JAVA_TOOL_OPTIONS: javaToolOptions,
  };
}

/**
 * The overlay for every other network: `TMPDIR` is `CLAUDE_CODE_TMPDIR`,
 * which pi-guard points at the session's scratch directory.
 */
export function baseEnvironment({
  scratchDirectory,
}: {
  readonly scratchDirectory: Static<typeof normalizedAbsolutePathSchema>;
}): Static<typeof environmentSchema> {
  return { TMPDIR: scratchDirectory, SANDBOX_RUNTIME: sandboxRuntimeMarker };
}

/**
 * The environment overlay for one run: the local-binding overlay when
 * network is denied with local binding, else the base one.
 */
function execEnvironment({
  scratchDirectory,
  network,
  inheritedJavaToolOptions,
}: {
  readonly scratchDirectory: Static<typeof normalizedAbsolutePathSchema>;
  readonly network: ExecSpec["network"];
  /** The session's own `JAVA_TOOL_OPTIONS`, if it has one. */
  readonly inheritedJavaToolOptions: string | undefined;
}): Static<typeof environmentSchema | typeof localBindingEnvironmentSchema> {
  return Value.Check(localBindingNetworkSchema, network)
    ? localBindingEnvironment({ scratchDirectory, inheritedJavaToolOptions })
    : baseEnvironment({ scratchDirectory });
}
