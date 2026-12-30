import {
  explainPermission,
  explainSubagentScope,
  formatExplanation,
  formatSearchExclusionDenial,
  injectRipgrepProtectedPathGlobs,
  type Operation,
} from "../core.lib/index";
import type { parseSubagentPermissibleRules } from "../subagentScopes";
import type { SessionPosture } from "./posture";
import type { createProfileAdoption } from "./profiles";
import { activeImplicitAskDecision, type SessionState } from "./state";

/** What a host asks `/permissions explain` about. */
export type ExplainRequest = {
  readonly tool: string;
  readonly input: string;
  readonly cwd: string;
  /** The host's mapping from the typed tool and input to an operation. */
  readonly explainedOperation: (
    request: Pick<ExplainRequest, "tool" | "input">,
  ) => Operation;
};

/**
 * What `/permissions explain <tool> <input>` reports, as the text to show.
 * The adapter maps the typed input to its harness's operation, so the engine
 * explains exactly what that harness's gate would decide.
 */
export function explainRequest({
  state,
  adoption,
  posture,
  tool,
  input,
  cwd,
  startupCwd,
  subagentPermissibleRules,
  explainedOperation,
}: ExplainRequest & {
  readonly state: SessionState;
  readonly adoption: Pick<
    ReturnType<typeof createProfileAdoption>,
    "activePolicy"
  >;
  readonly posture: SessionPosture;
  readonly startupCwd: string;
  readonly subagentPermissibleRules: ReturnType<
    typeof parseSubagentPermissibleRules
  >;
}): string {
  // Explains against the profile active at the request, like a tool call.
  const policy = adoption.activePolicy({ profile: state.activeProfile });
  const pathState = state.pathPolicyState;
  const scopeDecision = explainSubagentScope({
    pathState,
    profile: state.activeProfile,
    operation: explainedOperation({ tool, input }),
    tool: tool,
    input: input,
    startupCwd: startupCwd,
    cwd: cwd,
    policy: policy,
    subagentPermissibleRules: subagentPermissibleRules,
  });
  if (scopeDecision) return formatExplanation(scopeDecision);

  const injected =
    tool === "bash"
      ? injectRipgrepProtectedPathGlobs({
          pathState,
          command: input,
          cwd,
          // The Bash gate anchors relative rules at the session cwd.
          startupCwd: cwd,
          protectedPathRules: policy.protectedPathRules ?? [],
        })
      : { command: input };
  if ("reason" in injected)
    return formatSearchExclusionDenial({
      profile: state.activeProfile,
      tool,
      input,
      reason: injected.reason,
    });
  const evaluatedInput = injected.command;
  const postureError = posture.error();
  const explanation = explainPermission({
    pathState,
    policy,
    profileName: state.activeProfile,
    operation: explainedOperation({ tool, input: evaluatedInput }),
    tool,
    input: evaluatedInput,
    cwd,
    startupCwd,
    rawConfig: state.rawProfileConfig,
    implicitAskDecision: activeImplicitAskDecision({ state }),
    scopeRules: subagentPermissibleRules,
    posture: postureError === undefined ? posture.current() : undefined,
  });
  return postureError
    ? `${formatExplanation(explanation)}\n\n${postureError.message} Every tool call is blocked until it is corrected.`
    : formatExplanation(explanation);
}
