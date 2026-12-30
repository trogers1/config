import path from "node:path";
import { Type, type Static } from "typebox";
import { parseOrThrow } from "./policyHelpers";

/** An absolute path as a caller reports it, not yet resolved. */
export const absolutePathSchema = Type.String({ minLength: 1, pattern: "^/" });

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
    /**
     * The session root (D18): the working directory the harness reports at
     * session start. It is fixed for the session; later working-directory
     * changes do not move it.
     */
    sessionRoot: absolutePathSchema,
    /**
     * Guard's own files (D5, D26): paths the harness's tools may not read or
     * write. A directory names everything under it.
     */
    guardPaths: Type.Array(absolutePathSchema, { minItems: 1 }),
    /**
     * Agent directories a client reports for itself (P-1), beyond `agentDir`.
     * Deny-only: they feed the credential deny for each one's `auth.json`
     * and never feed an allow, so a client cannot grant itself reads by
     * reporting a directory. Absent means none.
     */
    reportedAgentDirs: Type.Optional(Type.Array(absolutePathSchema)),
  },
  { additionalProperties: false },
);

/** Validated runtime inputs: every input present, absent lists made empty. */
export type RuntimeInputs = Required<Static<typeof runtimeInputsSchema>>;

/**
 * How the built-in catalog and the rule-set registry
 * (`ruleSets.lib/index.ts`), the two consumers of `runtimeInputsKey`, treat
 * each input: `keyed` inputs are read while they are built, so inputs
 * differing in one build another; `ignored` inputs are never read, so they
 * must not split the cache (each new session root would otherwise cost a
 * ~1.1 s catalog build). The record must name every input, so adding one
 * fails to compile until it is classified.
 */
const runtimeInputCatalogUse = {
  home: "keyed",
  agentDir: "keyed",
  sessionRoot: "ignored",
  guardPaths: "keyed",
  // Read per session by the floor at adoption (applyGuardFloor), never by
  // the catalog, so a reported directory costs no catalog build.
  reportedAgentDirs: "ignored",
} as const satisfies Record<keyof RuntimeInputs, "keyed" | "ignored">;

/** The inputs the catalog and the registry read, in the record's order. */
const keyedRuntimeInputNames = Object.entries(runtimeInputCatalogUse).flatMap(
  ([inputName, use]) => (use === "keyed" ? [inputName] : []),
);

/** What an invalid runtime input's error starts with. */
export const invalidRuntimeInputsMessage = "Invalid Guard runtime inputs";

/** Validate adapter-supplied runtime inputs: absolute paths, normalized. */
export function parseRuntimeInputs({
  unverifiedInputs,
}: {
  readonly unverifiedInputs: unknown;
}): RuntimeInputs {
  const inputs = parseOrThrow({
    unverifiedData: unverifiedInputs,
    schema: runtimeInputsSchema,
    message: invalidRuntimeInputsMessage,
  });
  const home = path.resolve(inputs.home);
  const agentDir = path.resolve(inputs.agentDir);
  // The catalog already denies these two directories' credentials.
  const catalogAgentDirs = [agentDir, path.join(home, ".pi", "agent")];
  return {
    home,
    agentDir,
    sessionRoot: path.resolve(inputs.sessionRoot),
    guardPaths: inputs.guardPaths.map((guardPath) => path.resolve(guardPath)),
    reportedAgentDirs: [
      ...new Set(
        (inputs.reportedAgentDirs ?? []).map((reported) =>
          path.resolve(reported),
        ),
      ),
    ].filter((reported) => !catalogAgentDirs.includes(reported)),
  };
}

/** A runtime input the schema declares is absent from validated inputs. */
class MissingRuntimeInputError extends Error {
  readonly inputName: string;

  constructor({ inputName }: { readonly inputName: string }) {
    super(`Guard runtime input '${inputName}' is missing`);
    this.name = "MissingRuntimeInputError";
    this.inputName = inputName;
  }
}

/**
 * A stable key for memoizing what is built from runtime inputs, for the
 * built-in catalog and the rule-set registry. It names every input they read
 * (`runtimeInputCatalogUse`), so inputs that differ only in one they ignore
 * (the session root) share an entry, and a new input cannot go unclassified.
 * Values are already validated, so each is keyed as it is, whatever its type.
 */
export function runtimeInputsKey({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): string {
  const fields: Readonly<Record<string, unknown>> = runtime;
  return JSON.stringify(
    keyedRuntimeInputNames.map((inputName) => {
      const value = fields[inputName];
      if (value === undefined)
        throw new MissingRuntimeInputError({ inputName });
      return value;
    }),
  );
}
