/** The path decision for native path tools, their scope, and explanations. */
import { evaluatePathByPattern } from "../shell/pathPolicy";
import {
  hasReadPathContext,
  type PathContext,
  type ProfilePolicy,
  type Rule,
} from "../policyHelpers";

type PathDecisionRequest = {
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
  policy,
  context,
  path,
  startupCwd,
}: PathDecisionRequest): ReturnType<typeof evaluatePathByPattern> {
  return evaluatePathByPattern(
    path,
    startupCwd,
    hasReadPathContext({ context }) ? policy.readPaths : policy.writePaths,
    "allow",
    context,
    policy.protectedPathRules ?? [],
  );
}

/** The protected-path stage alone, as the gate applies it first. */
export function decideProtectedPath({
  policy,
  context,
  path,
  startupCwd,
}: PathDecisionRequest): ReturnType<typeof evaluatePathByPattern> {
  return evaluatePathByPattern(
    path,
    startupCwd,
    [],
    "allow",
    context,
    policy.protectedPathRules ?? [],
  );
}

/** A subagent's declared scope: deny whatever its rules do not allow. */
export function decidePathScope({
  policy,
  context,
  path,
  startupCwd,
  scopeRules,
}: PathDecisionRequest & {
  readonly scopeRules: readonly Rule[];
}): ReturnType<typeof evaluatePathByPattern> {
  return evaluatePathByPattern(
    path,
    startupCwd,
    [...scopeRules],
    "deny",
    context,
    policy.protectedPathRules ?? [],
  );
}
