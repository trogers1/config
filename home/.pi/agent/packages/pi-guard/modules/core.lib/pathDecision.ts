/** The path decision for native path tools, their scope, and explanations. */
import {
  evaluatePathByPattern,
  type PathPolicyState,
} from "../shell/pathPolicy";
import {
  hasReadPathContext,
  type PathContext,
  type ProfilePolicy,
  type Rule,
} from "../policyHelpers";

type PathDecisionRequest = {
  /** The session's loaded path policies (`loadPathPolicies`). */
  readonly pathState: PathPolicyState;
  readonly policy: ProfilePolicy;
  readonly context: PathContext;
  /** Absolute, as the tool opens it (see `resolveToolPaths`). */
  readonly path: string;
  /** The session root relative rule patterns resolve against. */
  readonly startupCwd: string;
};

/**
 * Protected-path rules, then every ordinary rule for the context on both
 * the requested and the link-reached path; allow when none matches.
 */
export function decidePath({
  pathState,
  policy,
  context,
  path,
  startupCwd,
}: PathDecisionRequest): ReturnType<typeof evaluatePathByPattern> {
  return evaluatePathByPattern({
    pathState,
    requestedPath: path,
    startupCwd,
    rules: hasReadPathContext({ context })
      ? policy.readPaths
      : policy.writePaths,
    defaultDecision: "allow",
    context,
    protectedPathRules: policy.protectedPathRules ?? [],
  });
}

/** The protected-path stage alone, as the gate applies it first. */
export function decideProtectedPath({
  pathState,
  policy,
  context,
  path,
  startupCwd,
}: PathDecisionRequest): ReturnType<typeof evaluatePathByPattern> {
  return evaluatePathByPattern({
    pathState,
    requestedPath: path,
    startupCwd,
    rules: [],
    defaultDecision: "allow",
    context,
    protectedPathRules: policy.protectedPathRules ?? [],
  });
}

/** A subagent's declared scope: deny whatever its rules do not allow. */
export function decidePathScope({
  pathState,
  policy,
  context,
  path,
  startupCwd,
  scopeRules,
}: PathDecisionRequest & {
  readonly scopeRules: readonly Rule[];
}): ReturnType<typeof evaluatePathByPattern> {
  return evaluatePathByPattern({
    pathState,
    requestedPath: path,
    startupCwd,
    rules: scopeRules,
    defaultDecision: "deny",
    context,
    protectedPathRules: policy.protectedPathRules ?? [],
  });
}
