import { type Operation } from "../modules/core.lib";
import { type ResponseMessage } from "../modules/protocol.lib";
import { engineToolName } from "./decideCall";
import { succeeded, type HandlerInput } from "./handler";
import { ownSessionOrFailure } from "./ownSession";
import { type DaemonSessionEngine } from "./sessionEngine";
import { reportSessionChange } from "./sessionReports";
import { sessionProfile } from "./sessions";

// What an adapter asks about its own session: the status line, an
// explanation, and the prompt section. A request to show an approver view is
// openUi.ts.

type Engine = DaemonSessionEngine["engine"];

/** The status line of a session whose profile configuration is invalid. */
function invalidPermissionsLine({
  engine,
}: {
  readonly engine: Engine;
}): string | undefined {
  const reason = engine.configurationErrorReason();
  return reason === undefined ? undefined : `invalid-permissions: ${reason}`;
}

/**
 * The configuration error a failed refresh left: the answer instead of a
 * prompt section or an explanation, as the status line shows it. A failed
 * refresh with no error recorded is a bug in the engine.
 */
function refreshFailure({ engine }: { readonly engine: Engine }): string {
  const line = invalidPermissionsLine({ engine });
  if (line === undefined)
    throw new Error(
      "The engine could not refresh its configuration but records no configuration error",
    );
  return line;
}

/**
 * Answer `session.status`: the engine's profile status, as Pi's status bar
 * shows it, or the configuration error that blocks every call.
 */
export function handleSessionStatus({
  request,
  connection,
}: HandlerInput<"session.status">): ResponseMessage<"session.status"> {
  const owned = ownSessionOrFailure({ request, connection });
  if (!owned.ok) return owned.failure;
  const { session } = owned;
  const { engine } = session.engine;
  return succeeded({
    request,
    result: {
      statusLine:
        invalidPermissionsLine({ engine }) ??
        engine.formatProfileStatus({ profile: sessionProfile({ session }) }),
    },
  });
}

/**
 * The tool and input text the engine explains `operation` as: the names the
 * call gate decides it under, as `/permissions explain` takes them. The
 * daemon decides no other kind yet.
 */
function explainedTool({
  operation,
}: {
  readonly operation: Operation;
}): { readonly tool: string; readonly input: string } | undefined {
  const tool = engineToolName({ operation });
  if (tool === undefined) return undefined;
  switch (operation.kind) {
    case "shell":
      return { tool, input: operation.command };
    case "path":
    case "search":
      return { tool, input: operation.path };
    case "customTool":
      return { tool, input: JSON.stringify(operation.input) };
    case "networkFetch":
    case "childLaunch":
    case "componentLoad":
      return undefined;
  }
}

/**
 * Answer `session.explain`: refresh the configuration, as Pi's `/permissions
 * explain` does, then explain `operation` against the session's policy and
 * posture. A configuration error is the answer, as the status line shows it.
 */
export async function handleSessionExplain({
  request,
  connection,
}: HandlerInput<"session.explain">): Promise<
  ResponseMessage<"session.explain">
> {
  const owned = ownSessionOrFailure({ request, connection });
  if (!owned.ok) return owned.failure;
  const { session } = owned;
  const { operation } = request.params;
  const { engine, surface } = session.engine;
  const refreshed = await engine.refreshOrPreserveConfiguration({ surface });
  const tool = explainedTool({ operation });
  const explanation = !refreshed
    ? refreshFailure({ engine })
    : tool === undefined
      ? `The daemon does not decide ${operation.kind} operations yet, so a call is denied.`
      : engine.explain({
          ...tool,
          cwd: surface.cwd ?? session.root,
          // A shell command is explained as its injected rewrite runs.
          explainedOperation: ({ input }) =>
            operation.kind === "shell"
              ? { kind: "shell", command: input }
              : operation,
        });
  reportSessionChange({ session, services: connection.services });
  return succeeded({ request, result: { explanation } });
}

/**
 * Answer `session.prompt`: the engine's prompt section for the next turn,
 * or, when its configuration cannot be refreshed, the configuration error.
 */
export async function handleSessionPrompt({
  request,
  connection,
}: HandlerInput<"session.prompt">): Promise<ResponseMessage<"session.prompt">> {
  const owned = ownSessionOrFailure({ request, connection });
  if (!owned.ok) return owned.failure;
  const { session } = owned;
  const { engine, surface } = session.engine;
  const section = await engine.promptSection({ surface });
  const promptSection = section ?? refreshFailure({ engine });
  reportSessionChange({ session, services: connection.services });
  return succeeded({ request, result: { promptSection } });
}
