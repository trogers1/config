import { type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import type { JsonObject } from "@earendil-works/pi-ai";

export function validateJsonObject({
  value,
  source,
}: {
  value: unknown;
  source: string;
}): JsonObject {
  function valid({
    item,
    ancestors = new Set<object>(),
  }: {
    item: unknown;
    ancestors?: Set<object>;
  }): boolean {
    if (item === null || typeof item === "string" || typeof item === "boolean") return true;
    if (typeof item === "number") return Number.isFinite(item);
    if (typeof item !== "object" || item === null || ancestors.has(item)) return false;
    const array = Array.isArray(item);
    if (
      !array &&
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    )
      return false;
    if (Object.getOwnPropertySymbols(item).length) return false;
    const descriptors = Object.entries(Object.getOwnPropertyDescriptors(item)).filter(
      ([key]) => !(array && key === "length"),
    );
    if (array && descriptors.length !== item.length) return false;
    ancestors.add(item);
    const result = descriptors.every(([key, descriptor]) => {
      if (!("value" in descriptor) || !descriptor.enumerable) return false;
      if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length)) return false;
      return valid({ item: descriptor.value, ancestors });
    });
    ancestors.delete(item);
    return result;
  }
  function isObject(input: { value: unknown }): input is { value: JsonObject } {
    return (
      valid({ item: input.value }) &&
      input.value !== null &&
      typeof input.value === "object" &&
      !Array.isArray(input.value)
    );
  }
  const input = { value };
  if (!isObject(input)) throw new Error(`pi-claude: expected JSON object at ${source}`);
  return input.value;
}

/** ASCII-only text: JSON.stringify escapes C0, quotes and lone surrogates;
 * this pass also escapes DEL, bidi/format characters and other non-ASCII
 * UTF-16 code units so boundary messages cannot smuggle control or lookalike
 * content. */
export function asciiEscape({ text }: { text: string }): string {
  return text.replace(
    /[\u007f-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Quote-escaped, ASCII-only rendering of a bounded identity string. */
export function quotedIdentity({ identity }: { identity: string }): string {
  return asciiEscape({ text: JSON.stringify(identity) });
}

export const IDENTITY_CHAR_LIMIT = 256;

export function boundedQuotedIdentity({ identity }: { identity: string }): string {
  return quotedIdentity({
    identity:
      identity.length <= IDENTITY_CHAR_LIMIT
        ? identity
        : `${identity.slice(0, IDENTITY_CHAR_LIMIT)}...`,
  });
}

export function parseArguments({ text }: { text: string }): JsonObject {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("pi-claude: incomplete or malformed tool arguments");
  }
  return validateJsonObject({ value, source: "tool arguments" });
}

export function isMissingFile({ error }: { error: unknown }) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The fields that failed and the rule each broke, at most eight, for an
 * error message. Values are omitted: they may carry prompts or identities. */
export function schemaMismatches({ schema, value }: { schema: TSchema; value: unknown }): string {
  const mismatches = [
    ...new Set(
      Value.Errors(schema, value).flatMap((error) => {
        const fields =
          error.keyword === "required"
            ? error.params.requiredProperties
            : error.keyword === "additionalProperties"
              ? error.params.additionalProperties
              : undefined;
        const paths = Array.isArray(fields)
          ? fields.map((field) => `/${String(field)}`)
          : [error.instancePath || "/"];
        return paths.map((path) => `${boundedQuotedIdentity({ identity: path })} ${error.keyword}`);
      }),
    ),
  ];
  return `${mismatches.slice(0, 8).join(", ")}${mismatches.length > 8 ? ", ..." : ""}`;
}

/** Boundary errors name the failing fields and rules but omit rejected values,
 * which may contain prompts. */
export function parseOrThrow<T extends TSchema>({
  schema,
  value,
  source,
}: {
  schema: T;
  value: unknown;
  source: string;
}): Static<T> {
  if (!Value.Check(schema, value))
    throw new Error(
      `pi-claude: schema mismatch at ${source} (${schemaMismatches({ schema, value })}). Values are omitted.`,
    );
  return value;
}

export function parseJson<T extends TSchema>({
  text,
  schema,
  source,
}: {
  text: string;
  schema: T;
  source: string;
}): Static<T> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`pi-claude: invalid JSON at ${source}`);
  }
  return parseOrThrow({ schema, value, source });
}
