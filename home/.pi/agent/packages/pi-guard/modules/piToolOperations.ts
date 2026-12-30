import {
  explainPermission,
  parseOperation,
  readStringProperty,
  safeJsonParse,
  type Operation,
  type ToolOwner,
} from "./core.lib";
import type { builtInToolNames } from "./policyHelpers";

/** Pi's native tools and the normalized operation each one requests. */
export const piNativeToolOperations = {
  bash: "shell",
  read: "path",
  ls: "path",
  find: "path",
  edit: "path",
  write: "path",
  grep: "search",
} as const satisfies Record<
  (typeof builtInToolNames)[number],
  Operation["kind"]
>;

type PiNativeToolName = keyof typeof piNativeToolOperations;

function isPiNativeToolName(name: string): name is PiNativeToolName {
  return Object.hasOwn(piNativeToolOperations, name);
}

/** The argument every native path tool names its path in. */
const nativePathArgument = "path";

/** The argument each native tool cannot be decided without. */
export const requiredNativeArguments = {
  bash: "command",
  read: nativePathArgument,
  edit: nativePathArgument,
  write: nativePathArgument,
} as const satisfies Partial<Record<PiNativeToolName, string>>;

/**
 * A native tool call without the argument it is decided by. Pi validates
 * native arguments before Guard sees them, so this is a broken caller, never
 * something to decide on a default.
 */
export class MissingToolArgumentError extends Error {
  readonly toolName: keyof typeof requiredNativeArguments;

  constructor({
    toolName,
  }: {
    readonly toolName: keyof typeof requiredNativeArguments;
  }) {
    super(
      `Pi's ${toolName} tool call has no string '${requiredNativeArguments[toolName]}' argument`,
    );
    this.name = "MissingToolArgumentError";
    this.toolName = toolName;
  }
}

/**
 * The path a native path tool opens: its `path` argument, or the working
 * directory (`.`) when a listing or search omits it, as Pi resolves it.
 */
function requestedToolPath({
  toolName,
  input,
}: {
  readonly toolName: Exclude<PiNativeToolName, "bash">;
  readonly input: unknown;
}): string {
  if (toolName === "grep" || toolName === "find" || toolName === "ls")
    return readStringProperty(input, nativePathArgument) || ".";
  const requested = readStringProperty(
    input,
    requiredNativeArguments[toolName],
  );
  if (requested === undefined) throw new MissingToolArgumentError({ toolName });
  return requested;
}

/**
 * Pi's adapter mapping (Phase 3 step 1). Every native tool maps to its
 * operation; any other name, including Pi's unmapped native `powershell`, is
 * a custom tool. A governed name another extension owns is a custom tool
 * too (P5). Until Phase 4 adopts P5, Pi's gate reports every tool as owned
 * by Guard, which keeps today's decisions.
 */
export function piToolOperation({
  toolName,
  input,
  owner,
}: {
  readonly toolName: string;
  readonly input: unknown;
  readonly owner: ToolOwner;
}): Operation {
  if (owner === "other" || !isPiNativeToolName(toolName))
    return parseOperation({
      unverifiedOperation: { kind: "customTool", toolName, input },
    });
  if (toolName === "bash") {
    const command = readStringProperty(
      input,
      requiredNativeArguments[toolName],
    );
    if (command === undefined) throw new MissingToolArgumentError({ toolName });
    return parseOperation({
      unverifiedOperation: { kind: "shell", command },
    });
  }
  const path = requestedToolPath({ toolName, input });
  if (toolName === "grep")
    return parseOperation({ unverifiedOperation: { kind: "search", path } });
  return parseOperation({
    unverifiedOperation: { kind: "path", context: toolName, path },
  });
}

/**
 * The operation `/permissions explain <tool> <input>` asks about: the typed
 * input read as that tool's own argument (a native tool's command or path, a
 * custom tool's JSON arguments), then mapped exactly as the gate maps it.
 */
export function piExplainedOperation({
  tool,
  input,
}: {
  readonly tool: string;
  readonly input: string;
}): Operation {
  const toolInput = !isPiNativeToolName(tool)
    ? (safeJsonParse(input) ?? input)
    : tool === "bash"
      ? { [requiredNativeArguments.bash]: input }
      : { [nativePathArgument]: input };
  return piToolOperation({ toolName: tool, input: toolInput, owner: "guard" });
}

/** Pi's `/permissions explain`: the core explanation of Pi's operation. */
export function explainPiPermission(
  request: Omit<Parameters<typeof explainPermission>[0], "operation">,
): ReturnType<typeof explainPermission> {
  return explainPermission({
    ...request,
    operation: piExplainedOperation(request),
  });
}
