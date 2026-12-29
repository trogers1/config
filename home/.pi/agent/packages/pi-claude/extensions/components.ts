import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { IDENTITY_CHAR_LIMIT, quotedIdentity } from "./validation.ts";

// Invocation-only optional components. Never disable or seat the managed
// security component; policy precedence is preserved by the native runtime.
export const DISABLED_PLUGINS = Object.freeze({
  "cc-plugin-agents-md@builtin": false,
  "cc-plugin-telemetry@builtin": false,
  "cc-plugin-plugin-authoring@builtin": false,
} satisfies NonNullable<Exclude<Options["settings"], string>>["enabledPlugins"]);
export const DISABLED_SKILLS = Object.freeze({
  design: "off",
  doctor: "off",
  "plugin-authoring": "off",
} satisfies NonNullable<Exclude<Options["settings"], string>>["skillOverrides"]);
/** The native registry sentinel path for `@builtin`-sourced plugins; a fixed
 * registry marker, never a filesystem path. */
export const NATIVE_REGISTRY_SENTINEL_PATH = "builtin";
export const COMPONENT_LIMITS = {
  inventoryItems: 64,
  identityChars: IDENTITY_CHAR_LIMIT,
  listedIdentities: 3,
};
const identity = Type.String({ minLength: 1, maxLength: COMPONENT_LIMITS.identityChars });
// Version metadata is informational, not an identity or trust check.
// Accept only a bounded nonempty string, never use it to establish provenance.
const version = Type.Optional(identity);

// Raw boundary schema also supports safe diagnostics of unapproved identities.
// source is additive native metadata absent from the pinned SDK init type.
export const ComponentInventorySchema = Type.Object({
  plugins: Type.Array(
    Type.Object({
      name: identity,
      source: Type.Optional(identity),
      path: Type.Optional(identity),
      version,
    }),
    { maxItems: COMPONENT_LIMITS.inventoryItems },
  ),
  skills: Type.Array(identity, { maxItems: COMPONENT_LIMITS.inventoryItems }),
});
export type Plugin = Static<typeof ComponentInventorySchema>["plugins"][number];
const builtinRecord = Type.Object(
  { name: identity, source: identity, path: Type.Literal(NATIVE_REGISTRY_SENTINEL_PATH), version },
  { additionalProperties: false },
);

function approvedIdentity({ name, source }: Plugin): boolean {
  return (
    /^cc-plugin-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) &&
    source === `${name}@builtin` &&
    !Object.hasOwn(DISABLED_PLUGINS, source)
  );
}

function approvedPlugin({ plugin }: { plugin: Plugin }): boolean {
  return approvedIdentity(plugin) && Value.Check(builtinRecord, plugin);
}

/** Any combination of exact approved records, without duplicates or skills.
 * Validate raw metadata, not the SDK's narrower declared plugin type. */
export function hasApprovedComponents({ value }: { value: unknown }): boolean {
  if (!Value.Check(ComponentInventorySchema, value) || value.skills.length) return false;
  const seen = new Set<string>();
  return value.plugins.every((plugin) => {
    if (seen.has(plugin.name)) return false;
    seen.add(plugin.name);
    return approvedPlugin({ plugin });
  });
}

function listedIdentities({ identities }: { identities: string[] }): string {
  const shown = identities
    .slice(0, COMPONENT_LIMITS.listedIdentities)
    .map((identity) => quotedIdentity({ identity }))
    .join(", ");
  const hidden = identities.length - COMPONENT_LIMITS.listedIdentities;
  return shown + (hidden > 0 ? `, and ${hidden} more` : "");
}

/** Bounded, escaped, content-free reason an init inventory is unapproved, for
 * actionable production rejection. Includes only schema-validated identities
 * and fixed classifications: never paths, plugin/skill payloads, versions, or
 * additional plugin-record field keys/values. */
export function componentMismatchReason({ value }: { value: unknown }): string | undefined {
  if (hasApprovedComponents({ value })) return undefined;
  if (!Value.Check(ComponentInventorySchema, value))
    return "component inventory failed the bounded raw-metadata schema";
  const { plugins, skills } = value;
  const reasons: string[] = [];
  // The complete inventory is bounded by ComponentInventorySchema. Report
  // exact-record approval, not just a familiar name or a @builtin suffix.
  reasons.push(
    `plugin inventory (${plugins.length}): ${
      plugins
        .map(
          (plugin) =>
            `${quotedIdentity({ identity: plugin.name })} (source ${plugin.source === undefined ? "<missing>" : quotedIdentity({ identity: plugin.source })}): ${approvedPlugin({ plugin }) ? "approved" : "unapproved"}`,
        )
        .join(", ") || "<empty>"
    }`,
  );
  const seen = new Set<string>();
  for (const plugin of plugins) {
    if (seen.has(plugin.name)) {
      reasons.push(`duplicate plugin ${quotedIdentity({ identity: plugin.name })}`);
      break;
    }
    seen.add(plugin.name);
  }
  const detailed = plugins.slice(0, COMPONENT_LIMITS.listedIdentities);
  for (const plugin of detailed) {
    if (!approvedIdentity(plugin))
      reasons.push(
        `plugin ${quotedIdentity({ identity: plugin.name })}${
          plugin.source === undefined
            ? " without a source"
            : ` (source ${quotedIdentity({ identity: plugin.source })})`
        } is not an approved native registry plugin`,
      );
    else if (plugin.path !== NATIVE_REGISTRY_SENTINEL_PATH)
      reasons.push(
        `plugin ${quotedIdentity({ identity: plugin.name })} advertised a missing or non-sentinel path`,
      );
    // Same name/source/path: any remaining mismatch against the approved
    // record's additionalProperties: false schema is extra field content.
    else if (!Value.Check(builtinRecord, plugin))
      reasons.push(
        `plugin ${quotedIdentity({ identity: plugin.name })} advertised unexpected additional fields`,
      );
  }
  const omitted = plugins.length - detailed.length;
  if (omitted > 0)
    reasons.push(
      `${omitted} more plugin${omitted === 1 ? "" : "s"} advertised without per-plugin detail`,
    );
  if (skills.length)
    reasons.push(
      `${skills.length} advertised skill${skills.length === 1 ? "" : "s"} (${listedIdentities({ identities: skills })}) where none are permitted`,
    );
  reasons.push(
    `expected only non-disabled cc-plugin-* plugins with matching <name>@builtin sources with path ${NATIVE_REGISTRY_SENTINEL_PATH}, no duplicates, and no skills`,
  );
  return reasons.join("; ");
}
