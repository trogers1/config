/**
 * Holds guard-sbpl's Rust `ExecSpec` parser (`spec.rs`) to the TypeBox
 * schema the core and the daemon protocol use (D32): every valid and invalid
 * protocol sample, as it crosses the wire (a JSON round trip), must get the
 * same verdict from `parseOrThrow` on `execSpecSchema`, as the core parses
 * one, and from `ExecSpec::from_json`, run through guard-sbpl's `check_specs` example,
 * and Rust must refuse each invalid sample with the error code the sample
 * names. A field, constraint or value added on one side only fails here.
 *
 * Runs outside any agent sandbox: cargo builds into the package.
 */
import { spawnSync } from "node:child_process";
import { Type, type Static } from "typebox";
import { beforeAll, describe, expect, it } from "vitest";
import { execSpecSchema } from "../modules/core.lib";
import { nativeRoot } from "../modules/nativeArtifacts";
import {
  parseOrThrow,
  PolicySchemaValidationError,
} from "../modules/policyHelpers";
import { invalidExecSpecs, validExecSpecs } from "./support/protocolSamples";

const candidates = [
  ...validExecSpecs.map(({ label, spec }) => ({
    label,
    spec,
    valid: true,
    rustVerdict: { ok: true },
  })),
  ...invalidExecSpecs.map(({ label, spec, rustCode }) => ({
    label,
    spec,
    valid: false,
    rustVerdict: { ok: false, code: rustCode },
  })),
].map((candidate) => ({
  ...candidate,
  wire: JSON.parse(JSON.stringify(candidate.spec)) as unknown,
}));

const verdictsSchema = Type.Array(
  Type.Union([
    Type.Object({ ok: Type.Literal(true) }, { additionalProperties: false }),
    Type.Object(
      { ok: Type.Literal(false), code: Type.String() },
      { additionalProperties: false },
    ),
  ]),
  { minItems: candidates.length, maxItems: candidates.length },
);

let rustVerdicts: Static<typeof verdictsSchema> = [];

beforeAll(() => {
  const result = spawnSync(
    "cargo",
    ["run", "--quiet", "-p", "guard-sbpl", "--example", "check_specs"],
    {
      cwd: nativeRoot,
      encoding: "utf8",
      input: JSON.stringify(candidates.map((candidate) => candidate.wire)),
    },
  );
  if (result.status !== 0)
    throw new Error(`check_specs failed (${result.status}): ${result.stderr}`);
  rustVerdicts = parseOrThrow({
    unverifiedData: JSON.parse(result.stdout),
    schema: verdictsSchema,
    message: "check_specs printed malformed verdicts",
  });
}, 300_000);

describe("the Rust ExecSpec parser and the TypeBox schema agree", () => {
  it.each(candidates.map((candidate, index) => ({ ...candidate, index })))(
    "on an exec spec with $label",
    ({ wire, valid, rustVerdict, index }) => {
      const parse = () =>
        parseOrThrow({
          unverifiedData: wire,
          schema: execSpecSchema,
          message: "an exec spec",
        });
      if (valid) expect(parse()).toEqual(wire);
      else expect(parse).toThrow(PolicySchemaValidationError);
      expect(rustVerdicts[index]).toEqual(rustVerdict);
    },
  );
});
