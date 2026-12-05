import path from "node:path";
import { Type, type Static } from "typebox";
import { parseOrThrow } from "./policyHelpers";

const absolutePathSchema = Type.String({ minLength: 1, pattern: "^/" });

/**
 * The environment the built-in catalog is built for, supplied by the
 * adapter instead of discovered by the core (Phase 3 step 3). A daemon
 * serving another user's session passes that user's values.
 */
const runtimeInputsSchema = Type.Object(
  {
    /** The session user's home directory. */
    home: absolutePathSchema,
    /** The harness's agent directory (Pi: `getAgentDir()`). */
    agentDir: absolutePathSchema,
  },
  { additionalProperties: false },
);

export type RuntimeInputs = Static<typeof runtimeInputsSchema>;

/** Validate adapter-supplied runtime inputs: absolute paths, normalized. */
export function parseRuntimeInputs({
  unverifiedInputs,
}: {
  readonly unverifiedInputs: unknown;
}): RuntimeInputs {
  const inputs = parseOrThrow({
    unverifiedData: unverifiedInputs,
    schema: runtimeInputsSchema,
    message: "Invalid Guard runtime inputs",
  });
  return {
    home: path.resolve(inputs.home),
    agentDir: path.resolve(inputs.agentDir),
  };
}

/** A stable key for memoizing what is built from runtime inputs. */
export function runtimeInputsKey({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): string {
  return JSON.stringify([runtime.home, runtime.agentDir]);
}
