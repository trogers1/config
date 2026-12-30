import { Type, type Static } from "typebox";
import { parseOrThrow, type ToolPathContext } from "../policyHelpers";

/**
 * Normalized operations: the harness-independent requests policy decides.
 * Each adapter maps its host's native tools onto these (Pi's mapping is
 * `piToolOperation`). Profile keys stay the names of these operations, so
 * policy is written once rather than per harness.
 */

/** A shell command line, decided by the Bash command and path stages. */
export const shellOperationSchema = Type.Object(
  { kind: Type.Literal("shell"), command: Type.String() },
  { additionalProperties: false },
);

/** A path a native tool reads, lists, or writes, in the tool's own context. */
export const pathOperationSchema = Type.Object(
  {
    kind: Type.Literal("path"),
    context: Type.Union([
      Type.Literal("read"),
      Type.Literal("find"),
      Type.Literal("ls"),
      Type.Literal("edit"),
      Type.Literal("write"),
    ]),
    /** As requested, before resolution against the call's working directory. */
    path: Type.String(),
  },
  { additionalProperties: false },
);

/** A content search rooted at a path; decided as a `grep` read. */
export const searchOperationSchema = Type.Object(
  {
    kind: Type.Literal("search"),
    /** As requested, before resolution against the call's working directory. */
    path: Type.String(),
  },
  { additionalProperties: false },
);

/** What to do instead of Pi's grep, which pi-guard blocks (P-10). */
export const searchWithRipgrepGuidance =
  "For content searches, use Bash + rg (for example, rg --glob '**/*.ts' 'PATTERN' .); pi-guard appends the protected-path exclusions automatically.";

/** Why a `search` operation is always denied. */
export const searchToolBlockedReason = `Pi's grep tool is blocked by pi-guard. ${searchWithRipgrepGuidance}`;

/** A native network fetch (Pi has none; its webfetch is a custom tool). */
export const networkFetchOperationSchema = Type.Object(
  { kind: Type.Literal("networkFetch"), url: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

/**
 * A custom or MCP tool, or a native tool no mapping covers. Its arguments
 * are untrusted data, decided by custom-tool rules and implicit ASK (D15).
 */
export const customToolOperationSchema = Type.Object(
  {
    kind: Type.Literal("customTool"),
    /**
     * Any host name, reserved ones included: a governed name another
     * component owns is decided here, and only by implicit ASK, because
     * custom-tool rules cannot be keyed by a reserved name.
     */
    toolName: Type.String({ minLength: 1 }),
    input: Type.Unknown(),
  },
  { additionalProperties: false },
);

/** A harness launched as a child of a guarded session (D10). */
export const childLaunchOperationSchema = Type.Object(
  {
    kind: Type.Literal("childLaunch"),
    harness: Type.Union([
      Type.Literal("pi"),
      Type.Literal("claude"),
      Type.Literal("codex"),
    ]),
    argv: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

/**
 * Code that runs outside tool calls, ASK at load time and remembered by name
 * plus content hash, so a changed component asks again (D7).
 */
export const componentLoadOperationSchema = Type.Object(
  {
    kind: Type.Literal("componentLoad"),
    component: Type.Union([
      Type.Literal("extension"),
      Type.Literal("plugin"),
      Type.Literal("mcpServer"),
    ]),
    name: Type.String({ minLength: 1 }),
    contentHash: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export const operationSchema = Type.Union([
  shellOperationSchema,
  pathOperationSchema,
  searchOperationSchema,
  networkFetchOperationSchema,
  customToolOperationSchema,
  childLaunchOperationSchema,
  componentLoadOperationSchema,
]);

export type Operation = Static<typeof operationSchema>;
type PathOperation = Static<typeof pathOperationSchema>;
type OperationKind = Operation["kind"];

/** Every operation kind, derived from the schema. */
export const operationKinds: readonly OperationKind[] =
  operationSchema.anyOf.map((schema) => schema.properties.kind.const);

/** The path-rule context each path-bearing operation is decided in. */
export function operationPathContext({
  operation,
}: {
  readonly operation: PathOperation | Static<typeof searchOperationSchema>;
}): ToolPathContext {
  return operation.kind === "search" ? "grep" : operation.context;
}

/** Validate an operation an adapter built from host input. */
export function parseOperation({
  unverifiedOperation,
}: {
  readonly unverifiedOperation: unknown;
}): Operation {
  return parseOrThrow({
    unverifiedData: unverifiedOperation,
    schema: operationSchema,
    message: "Invalid Guard operation",
  });
}

/**
 * Who registered the tool a host is about to run. Only a tool Guard owns
 * keeps its native mapping; a governed name another component owns is
 * decided as a custom tool (P5, adopted in Phase 4).
 */
export const toolOwnerSchema = Type.Union([
  Type.Literal("guard"),
  Type.Literal("other"),
]);
export type ToolOwner = Static<typeof toolOwnerSchema>;
