import {
  injectRipgrepProtectedPathGlobs,
  operationPathContext,
  type Operation,
  type ToolOwner,
} from "../modules/core.lib";
import {
  type Approver,
  type OperationApprover,
  type SandboxApproval,
} from "../modules/engine.lib";
import { type FinalDecision } from "./callTable";
import { type Session } from "./sessions";

// One call.request through the session's engine: the operation the adapter
// mapped stands in for the harness's live input, and a shell command's
// protected-path rewrite is kept here and answered as `rewrittenOperation`.

/** What the engine decided for one call. */
export type CallOutcome = {
  readonly decision: FinalDecision;
  readonly message: string;
  /** The operation to run instead: a shell command with protected globs. */
  readonly rewrittenOperation?: Operation;
  /** How an allowed shell command may run, for `call.begin`'s ticket. */
  readonly sandboxApproval?: SandboxApproval;
  /** The full shell command as decided, for the audit (Q-8); else `null`. */
  readonly command: string | null;
};

/** The shell command an operation asks to run, for the audit; else `null`. */
export function requestedCommand({
  operation,
}: {
  readonly operation: Operation;
}): string | null {
  return operation.kind === "shell" ? operation.command : null;
}

/**
 * What a non-shell operation acts on, for the audit: a file operation's path
 * or a fetch's URL; `null` for one with neither. Never contents, edit text
 * or a custom tool's input. A new kind does not compile until it is decided
 * here.
 */
export function auditedTarget({
  operation,
}: {
  readonly operation: Operation;
}): string | null {
  switch (operation.kind) {
    case "path":
    case "search":
      return operation.path;
    case "networkFetch":
      return operation.url;
    case "shell":
    case "customTool":
    case "childLaunch":
    case "componentLoad":
      return null;
  }
}

/** The tool name the engine decides an operation under, if it decides it. */
export function engineToolName({
  operation,
}: {
  readonly operation: Operation;
}): string | undefined {
  switch (operation.kind) {
    case "shell":
      return "bash";
    case "path":
    case "search":
      return operationPathContext({ operation });
    case "customTool":
      return operation.toolName;
    case "networkFetch":
    case "childLaunch":
    case "componentLoad":
      return undefined;
  }
}

/**
 * Decide `operation` for `session`; an ASK goes to `ask`. The caller has
 * reserved `callId` and re-checks the session after the await.
 * `reportState` runs in the tick the engine's evaluation settles, whether
 * or not it throws: the engine may have adopted a store change.
 */
export async function decideCall({
  session,
  callId,
  operation,
  owner,
  ask,
  reportState,
}: {
  readonly session: Session;
  readonly callId: string;
  readonly operation: Operation;
  readonly owner: ToolOwner;
  readonly ask: OperationApprover["ask"];
  readonly reportState: () => void;
}): Promise<CallOutcome> {
  const requested = requestedCommand({ operation });
  const deny = ({ message }: { readonly message: string }): CallOutcome => ({
    decision: "deny",
    message,
    command: requested,
  });
  // Fail closed: the adapter maps another component's tool (P5).
  if (owner === "other" && operation.kind !== "customTool")
    return deny({
      message: `A tool another component owns is decided as a custom tool, not as a ${operation.kind} operation`,
    });
  const toolName = engineToolName({ operation });
  if (toolName === undefined)
    return deny({
      message: `The daemon does not decide ${operation.kind} operations yet`,
    });
  let command = requested;
  const approver: Approver = {
    openOperation: () => ({
      interactive: true,
      ask: (request) => ask(request),
      close: () => undefined,
    }),
  };
  const { engine, surface } = session.engine;
  const evaluation = engine.evaluateCall({
    toolName,
    callId,
    surface,
    approver,
    input: operation.kind === "customTool" ? operation.input : operation,
    resetInput: () => {
      command = requested;
    },
    adapter: {
      operation: () => operation,
      rewriteShell: ({
        pathState,
        command: evaluated,
        cwd,
        protectedPathRules,
      }) => {
        const injected = injectRipgrepProtectedPathGlobs({
          pathState,
          command: evaluated,
          cwd,
          // The Bash gate anchors relative rules at the session cwd.
          startupCwd: cwd,
          protectedPathRules,
        });
        if ("reason" in injected) return injected.reason;
        command = injected.command;
        return undefined;
      },
      executedCommand: () => {
        if (command === null)
          throw new Error(`Call ${callId} is not a shell operation`);
        return command;
      },
    },
    // The daemon's audit log records every call and its outcome, so it keeps
    // no separate decision log.
    recordDecision: () => undefined,
  });
  let verdict: Awaited<typeof evaluation>;
  try {
    verdict = await evaluation;
  } finally {
    reportState();
  }
  if (verdict.block)
    return { decision: "deny", message: verdict.reason, command };
  return {
    decision: "allow",
    message: "Allowed",
    ...(command !== requested && command !== null
      ? { rewrittenOperation: { kind: "shell", command } }
      : {}),
    ...(verdict.sandboxApproval === undefined
      ? {}
      : { sandboxApproval: verdict.sandboxApproval }),
    command,
  };
}
