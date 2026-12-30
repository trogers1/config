import {
  emptyPathPolicyState,
  loadPathPolicies,
  type PathPolicyState,
} from "../../modules/shell/pathPolicy";
import { piRuntimeInputs } from "../../modules/piRuntimeInputs";

/**
 * Load the session state the gate's Guard-path floor needs (Pi's own Guard
 * paths and home), for a test that decides paths with rules it builds itself
 * instead of adopting a profile. The floor refuses to decide until loaded.
 * `policies` are loaded with it, as when they take effect, so their rule
 * paths resolve through links.
 */
export function loadGuardFloor({
  policies = [],
}: {
  readonly policies?: Parameters<typeof loadPathPolicies>[0]["policies"];
} = {}): PathPolicyState {
  const runtime = piRuntimeInputs({});
  return loadPathPolicies({
    previous: emptyPathPolicyState(),
    policies,
    scopeRules: [],
    startupCwd: process.cwd(),
    home: runtime.home,
    guardPaths: runtime.guardPaths,
  });
}
