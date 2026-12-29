import {
  type Plugin,
  COMPONENT_LIMITS,
  ComponentInventorySchema,
  DISABLED_PLUGINS,
  DISABLED_SKILLS,
  NATIVE_REGISTRY_SENTINEL_PATH,
} from "../../extensions/components.ts";
import { parseOrThrow } from "../../extensions/validation.ts";

function builtin({ name }: { name: string }): Plugin {
  return { name, source: `${name}@builtin`, path: NATIVE_REGISTRY_SENTINEL_PATH };
}
export const SECURITY_DEFAULT_PLUGIN = builtin({ name: "cc-plugin-sec-default" });
export const PRIVACY_DEFAULT_PLUGIN = builtin({ name: "cc-plugin-privacy" });
export const EASEL_PLUGIN = builtin({ name: "cc-plugin-easel" });
const VERBS_PLUGIN = builtin({ name: "cc-plugin-verbs" });
const approvedPlugin = SECURITY_DEFAULT_PLUGIN;
const privacyPlugin = PRIVACY_DEFAULT_PLUGIN;
export const approvedInventories = [
  { label: "empty", rawInit: { plugins: [], skills: [] } },
  ...[
    [EASEL_PLUGIN],
    [
      SECURITY_DEFAULT_PLUGIN,
      PRIVACY_DEFAULT_PLUGIN,
      builtin({ name: "cc-plugin-flag-gate" }),
      builtin({ name: "cc-plugin-flag" }),
      VERBS_PLUGIN,
    ],
    [builtin({ name: "cc-plugin-future-42" })],
    [PRIVACY_DEFAULT_PLUGIN, EASEL_PLUGIN],
    [SECURITY_DEFAULT_PLUGIN, PRIVACY_DEFAULT_PLUGIN],
    [SECURITY_DEFAULT_PLUGIN, PRIVACY_DEFAULT_PLUGIN, EASEL_PLUGIN],
    [EASEL_PLUGIN, PRIVACY_DEFAULT_PLUGIN, SECURITY_DEFAULT_PLUGIN],
    [SECURITY_DEFAULT_PLUGIN, PRIVACY_DEFAULT_PLUGIN, VERBS_PLUGIN, EASEL_PLUGIN],
  ].map((plugins, index) => ({
    label: `approved combination ${index}`,
    rawInit: parseOrThrow({
      schema: ComponentInventorySchema,
      value: { plugins, skills: [] },
      source: `approved combination ${index}`,
    }),
  })),
  { label: "native singleton", rawInit: { plugins: [approvedPlugin], skills: [] } },
  {
    label: "native privacy singleton",
    rawInit: { plugins: [privacyPlugin], skills: [] },
  },
  {
    label: "native privacy singleton with manifest version",
    rawInit: {
      plugins: [{ ...privacyPlugin, version: "native-build.1" }],
      skills: [],
    },
  },
  {
    label: "native singleton with manifest version",
    rawInit: {
      plugins: [{ ...approvedPlugin, version: "native-build.1" }],
      skills: [],
    },
  },
];
const plugin = approvedPlugin;
const privacy = privacyPlugin;
export const rejectedInventories: { label: string; rawInit: Record<string, unknown> }[] = [
  { label: "missing plugins", rawInit: { plugins: undefined } },
  { label: "missing skills", rawInit: { skills: undefined } },
  ...[null, {}, "plugins", 42].map((plugins) => ({
    label: `non-array plugins ${JSON.stringify(plugins)}`,
    rawInit: { plugins },
  })),
  ...[null, {}, "skills", 42, [null], [42]].map((skills) => ({
    label: `malformed skills ${JSON.stringify(skills)}`,
    rawInit: { skills },
  })),
  ...[null, [], "plugin", 42, {}].map((record) => ({
    label: `malformed plugin record ${JSON.stringify(record)}`,
    rawInit: { plugins: [record] },
  })),
  ...[
    { name: plugin.name, path: plugin.path },
    { ...plugin, source: `${plugin.source}-foreign` },
    { ...plugin, source: `${plugin.name}@other-registry` },
    { ...plugin, source: null },
    { ...plugin, source: 42 },
    { ...plugin, source: "" },
    { ...plugin, name: `${plugin.name}-unknown` },
    { ...plugin, path: "/private/forged/builtin" },
    { ...plugin, path: "builtin/" },
    { ...plugin, path: undefined },
    { ...plugin, path: null },
    { ...plugin, path: 42 },
    { ...plugin, version: null },
    { ...plugin, version: 42 },
    { ...plugin, version: {} },
    { ...plugin, version: "" },
    { ...plugin, version: "x".repeat(COMPONENT_LIMITS.identityChars + 1) },
    { ...plugin, enabled: true },
  ].map((record, index) => ({
    label: `forged native plugin ${index}`,
    rawInit: { plugins: [record] },
  })),
  { label: "duplicate singleton", rawInit: { plugins: [plugin, plugin] } },
  {
    label: "verbs with foreign source",
    rawInit: {
      plugins: [{ ...VERBS_PLUGIN, source: `${VERBS_PLUGIN.source}-foreign` }],
      skills: [],
    },
  },
  { label: "duplicate easel", rawInit: { plugins: [EASEL_PLUGIN, EASEL_PLUGIN], skills: [] } },
  ...[
    { ...EASEL_PLUGIN, source: `${EASEL_PLUGIN.source}-foreign` },
    { ...EASEL_PLUGIN, path: "/private/forged/builtin" },
    { ...EASEL_PLUGIN, enabled: true },
  ].map((record, index) => ({
    label: `forged easel ${index}`,
    rawInit: { plugins: [privacy, record], skills: [] },
  })),
  {
    label: "duplicate privacy singleton",
    rawInit: { plugins: [privacy, privacy], skills: [] },
  },
  ...[
    { ...privacy, source: `${privacy.source}-foreign` },
    { ...privacy, source: `${privacy.name}@other-registry` },
    { ...privacy, source: undefined },
    { ...privacy, name: `${privacy.name}-unknown` },
    { ...privacy, path: "/private/forged/builtin" },
    { ...privacy, path: "builtin/" },
    { ...privacy, path: undefined },
    { ...privacy, enabled: true },
  ].map((record, index) => ({
    label: `forged native privacy plugin ${index}`,
    rawInit: { plugins: [record] },
  })),
  {
    label: "unknown builtin suffix",
    rawInit: { plugins: [{ name: "unknown", source: "unknown@builtin", path: plugin.path }] },
  },
  ...[
    "cc-plugin-",
    "cc-plugin--flag",
    "cc-plugin-Flag",
    "cc-plugin-flag/other",
    "cc-plugin-flag@builtin",
  ].map((name) => ({
    label: `invalid builtin name ${name}`,
    rawInit: { plugins: [builtin({ name })], skills: [] },
  })),
  ...Object.keys(DISABLED_PLUGINS).map((source) => ({
    label: `managed-forced additional ${source}`,
    rawInit: {
      plugins: [plugin, { name: source.split("@")[0], source, path: plugin.path }],
    },
  })),
  ...Object.keys(DISABLED_SKILLS).map((skill) => ({
    label: `advertised disabled skill ${skill}`,
    rawInit: { plugins: [plugin], skills: [skill] },
  })),
  { label: "unknown advertised skill", rawInit: { skills: ["unknown-skill"] } },
];
