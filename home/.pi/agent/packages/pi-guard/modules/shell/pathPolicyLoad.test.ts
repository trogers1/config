import { describe, expect, it } from "vitest";
import { thrownBy } from "../../integrationTests/support/thrownBy";
import {
  emptyPathPolicyState,
  PathPolicyNotLoadedError,
  rankedPathRuleSpecificity,
} from "./pathPolicy";
import { resolveToolPaths } from "./toolPath";

// A state loadPathPolicies never filled: `~` has no session home to expand
// under yet.
const pathState = emptyPathPolicyState();

describe("path policy before it is loaded", () => {
  it("refuses to expand a ~ operand", () => {
    const requestedPath = "~/notes.md";
    const error = thrownBy({
      run: () =>
        resolveToolPaths({
          pathState,
          requestedPath,
          cwd: process.cwd(),
          context: "read",
        }),
    });
    expect(error).toBeInstanceOf(PathPolicyNotLoadedError);
    expect(error).toMatchObject({ subject: requestedPath });
  });

  it("refuses to rank a ~ rule", () => {
    const pattern = "~/notes/**";
    const error = thrownBy({
      run: () => rankedPathRuleSpecificity({ pathState, rule: { pattern } }),
    });
    expect(error).toBeInstanceOf(PathPolicyNotLoadedError);
    expect(error).toMatchObject({ subject: pattern });
  });
});
