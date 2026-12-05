import {
  explainPermission,
  explainSubagentScope,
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
  const requested = readStringProperty(input, "path");
  if (requested) return requested;
  return toolName === "grep" || toolName === "find" || toolName === "ls"
    ? "."
    : "";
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
  if (toolName === "bash")
    return parseOperation({
      unverifiedOperation: {
        kind: "shell",
        command: readStringProperty(input, "command") ?? "",
      },
    });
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
function piExplainedOperation({
  tool,
  input,
}: {
  readonly tool: string;
  readonly input: string;
}): Operation {
  const toolInput = !isPiNativeToolName(tool)
    ? (safeJsonParse(input) ?? input)
    : tool === "bash"
      ? { command: input }
      : { path: input };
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

/** The subagent-scope explanation of Pi's operation, when the scope decides. */
export function explainPiSubagentScope(
  request: Omit<Parameters<typeof explainSubagentScope>[0], "operation">,
): ReturnType<typeof explainSubagentScope> {
  return explainSubagentScope({
    ...request,
    operation: piExplainedOperation(request),
  });
}
