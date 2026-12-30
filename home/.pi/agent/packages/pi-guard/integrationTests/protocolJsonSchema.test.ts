import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import Schema from "typebox/schema";
import { describe, expect, it } from "vitest";
import { parseOrThrow } from "../modules/policyHelpers";
import {
  commonResponseErrorCodes,
  connectionErrorCodes,
  jsonSchemaDialect,
  methodNames,
  protocolJsonSchemas,
  protocolMethods,
  type ProtocolErrorCode,
  type WireMessage,
} from "../modules/protocol.lib";
import {
  errorFrame,
  eventMessage,
  execSpec,
  failureMessage,
  invalidExecSpecs,
  methodSamples,
  requestMessage,
  sampleMessages,
  successMessage,
  validExecSpecs,
} from "./support/protocolSamples";

// The emitted JSON Schemas under schemas/protocol/ are the contract the Rust
// clients validate against (D25). These tests read the files from disk and
// validate the same sample messages with TypeBox's standalone JSON Schema
// 2020-12 validator (typebox/schema), which checks raw JSON Schema documents
// rather than TypeBox's own schema objects. No other JSON Schema validator
// is a dependency, so no Rust-side validator is exercised here.

type Family = keyof typeof protocolJsonSchemas;

const schemaDirectory = path.resolve(
  import.meta.dirname,
  "../schemas/protocol",
);

const familyNames = Object.keys(protocolJsonSchemas).filter(
  (name): name is Family => Object.hasOwn(protocolJsonSchemas, name),
);

function readFamily({ family }: { readonly family: Family }): object {
  const text = fs.readFileSync(
    path.join(schemaDirectory, `${family}.json`),
    "utf8",
  );
  return parseOrThrow({
    unverifiedData: JSON.parse(text),
    schema: Type.Object({}),
    message: `Invalid ${family}.json`,
  });
}

const titledUnionSchema = Type.Object({
  anyOf: Type.Array(Type.Object({ title: Type.String() })),
});

/** The union member a family file titles with a method name. */
function familyMember({
  family,
  title,
}: {
  readonly family: Family;
  readonly title: string;
}): object {
  const union = parseOrThrow({
    unverifiedData: readFamily({ family }),
    schema: titledUnionSchema,
    message: `${family}.json is not a titled union`,
  });
  const member = union.anyOf.find((candidate) => candidate.title === title);
  if (member === undefined)
    throw new Error(`${family}.json has no member titled '${title}'`);
  return member;
}

/** Which family file each message type belongs to. */
const familyOfType = {
  hello: "handshake",
  welcome: "handshake",
  request: "request",
  response: "response",
  event: "event",
  error: "error",
} as const satisfies Record<WireMessage["type"], Family>;

describe("emitted protocol JSON Schemas", () => {
  it("emits exactly one file per family", () => {
    const files = fs.readdirSync(schemaDirectory).sort();
    const expected = familyNames.map((family) => `${family}.json`).sort();
    expect(files).toEqual(expected);
  });

  it.each(familyNames)("emits %s.json from the current schemas", (family) => {
    const document = {
      $schema: jsonSchemaDialect,
      ...protocolJsonSchemas[family],
    };
    const emitted: unknown = JSON.parse(JSON.stringify(document));
    expect(readFamily({ family })).toEqual(emitted);
  });

  it.each(sampleMessages.map((message) => ({ message })))(
    "validates a $message.type message against its family file",
    ({ message }) => {
      const family = familyOfType[message.type];
      expect(Schema.Check(readFamily({ family }), message)).toBe(true);
    },
  );

  it.each(methodNames)("titles the %s request and response", (method) => {
    const request = familyMember({ family: "request", title: method });
    const response = familyMember({ family: "response", title: method });
    const requestId = 5;
    const success = successMessage({ method, requestId });
    const code = methodSamples[method].errorCode;
    const failure = failureMessage({ method, requestId, code });
    expect(Schema.Check(request, requestMessage({ method, requestId }))).toBe(
      true,
    );
    expect(Schema.Check(response, success)).toBe(true);
    expect(Schema.Check(response, failure)).toBe(true);
  });

  it.each(methodNames)("refuses a code %s does not use", (method) => {
    const response = familyMember({ family: "response", title: method });
    const answered: readonly ProtocolErrorCode[] = [
      ...protocolMethods[method].errorCodes,
      ...commonResponseErrorCodes,
    ];
    const foreign = methodNames
      .map((other) => methodSamples[other].errorCode)
      .find((code) => !answered.includes(code));
    expect(foreign).toBeDefined();
    const failure = {
      type: "response",
      requestId: 1,
      ok: false,
      error: { code: foreign, message: "foreign" },
    };
    expect(Schema.Check(response, failure)).toBe(false);
  });

  it.each(connectionErrorCodes)(
    "accepts a %s error frame in error.json",
    (code) => {
      const frame = { ...errorFrame, error: { code, message: code } };
      expect(Schema.Check(readFamily({ family: "error" }), frame)).toBe(true);
    },
  );

  it("refuses an error frame with a code that does not close connections", () => {
    const code = methodSamples["call.begin"].errorCode;
    const frame = { ...errorFrame, error: { code, message: code } };
    expect(Schema.Check(readFamily({ family: "error" }), frame)).toBe(false);
  });

  it("refuses a request for an unknown method", () => {
    const request = requestMessage({ method: "session.status", requestId: 1 });
    const unknown = { ...request, method: "session.delete" };
    expect(Schema.Check(readFamily({ family: "request" }), unknown)).toBe(
      false,
    );
  });

  it("refuses an event with an unknown name", () => {
    const event = eventMessage({ event: "session.ended" });
    const unknown = { ...event, event: "session.paused" };
    expect(Schema.Check(readFamily({ family: "event" }), unknown)).toBe(false);
  });

  it("accepts the sample exec spec", () => {
    const spec = readFamily({ family: "exec-spec" });
    expect(Schema.Check(spec, execSpec)).toBe(true);
  });

  it.each(validExecSpecs)("accepts an exec spec with $label", (valid) => {
    const spec = readFamily({ family: "exec-spec" });
    expect(Schema.Check(spec, valid.spec)).toBe(true);
  });

  it.each(invalidExecSpecs)("refuses an exec spec with $label", (invalid) => {
    const spec = readFamily({ family: "exec-spec" });
    expect(Schema.Check(spec, invalid.spec)).toBe(false);
  });
});
