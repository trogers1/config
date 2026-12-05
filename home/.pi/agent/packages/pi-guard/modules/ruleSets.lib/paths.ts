import fs from "node:fs";
import path from "node:path";
import type {
  ProfilePolicy,
  ReadPathRule,
  WritePathRule,
} from "../policyHelpers";
import type { RuntimeInputs } from "../runtimeInputs";

function resourcePathRules({
  resourcePath,
  directory,
}: {
  resourcePath: string;
  directory: boolean;
}): ReadPathRule[] {
  return [
    {
      pattern: resourcePath,
      pathMatch: directory ? "subtree" : "literal",
      decision: "allow",
      contexts: directory ? ["read", "ls", "find"] : ["read"],
    },
  ];
}

// Resolve only installed roots and their immediate linked entries. Never grant
// a target's parent checkout or discover arbitrary lookalike .agents folders.
function installedResourceRules({ root }: { root: string }): ReadPathRule[] {
  const rules = resourcePathRules({ resourcePath: root, directory: true });
  // These resource locations are optional. Existing broken links or invalid
  // installations must throw rather than silently lose their access policy.
  if (fs.lstatSync(root, { throwIfNoEntry: false }) === undefined) return rules;
  if (!fs.statSync(root).isDirectory()) {
    throw new Error(`Installed resource root is not a directory: ${root}`);
  }
  rules.push(
    ...resourcePathRules({
      resourcePath: fs.realpathSync(root),
      directory: true,
    }),
  );
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      const target = fs.realpathSync(path.join(root, entry.name));
      rules.push(
        ...resourcePathRules({
          resourcePath: target,
          directory: fs.statSync(target).isDirectory(),
        }),
      );
    }
  }
  return rules;
}

export function installedResourceReadRules({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}): ReadPathRule[] {
  return [
    // Pi instructions, configuration, packages and sessions are trusted read
    // resources for main sessions and children. Protected paths still win.
    path.join(runtime.home, ".pi"),
    path.join(runtime.home, ".agents", "skills"),
    path.join(runtime.home, ".agents", "snippets"),
    path.join(runtime.agentDir, "skills"),
  ].flatMap((root) => installedResourceRules({ root }));
}

const piReferencePathRules: ReadonlyArray<Omit<ReadPathRule, "contexts">> = [
  {
    pattern: "/**/node_modules/@earendil-works/pi-coding-agent/README.md",
    decision: "allow",
  },
  {
    pattern: "/**/node_modules/@earendil-works/pi-coding-agent/docs/**",
    decision: "allow",
  },
  // Pi packages are trusted implementation dependencies. This portable
  // pattern covers both the installed ~/.pi package directory and its source
  // under a configuration checkout without encoding a user's home path.
  {
    pattern: "/**/.pi/agent/packages/**/node_modules/**",
    decision: "allow",
  },
];

export const testFilePatterns = [
  "**/test",
  "**/test/**",
  "**/tests",
  "**/tests/**",
  "**/__tests__",
  "**/__tests__/**",
  "**/integrationTests",
  "**/integrationTests/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.*",
  "**/*.cy.*",
] as const;

/**
 * Test-file write denies (`ruleset:test-write-protection`), shared by
 * `builtin:tests-hidden` and `builtin:implementation-only`: tests stay
 * readable as the specification; only writes are denied.
 */
export const testWriteProtectionRules: WritePathRule[] = testFilePatterns.map(
  (pattern) => ({
    pattern,
    decision: "deny",
    guidance:
      "You are implementing only. Do not alter tests; adjust the system under test instead.",
  }),
);

/**
 * Write gating for docs-only profiles (`ruleset:docs-write`), used by
 * `builtin:scribe-only`: Markdown documentation, docs/, and /tmp scratch.
 */
export const docsWritePathRules: WritePathRule[] = [
  {
    pattern: "**",
    decision: "deny",
    contexts: ["edit", "write"],
    guidance:
      "The scribe-only profile may only write Markdown documentation and /tmp scratch files.",
  },
  {
    pattern: "**",
    decision: "deny",
    contexts: ["bash"],
    guidance:
      "Proven Bash reader operands use readPaths. Write-capable or unproven operands and redirections are gated as writes; only Markdown documentation paths and /tmp may be written.\n\nSuggested alternatives:\n- Use the read tool for concrete files\n- Use the grep tool for content searches\n- Use the find or ls tools for directory discovery",
  },
  { pattern: "*.md", decision: "allow" },
  { pattern: "**/*.md", decision: "allow" },
  { pattern: "docs/**", decision: "allow" },
  { pattern: "/tmp", decision: "allow" },
  { pattern: "/tmp/**", decision: "allow" },
  { pattern: "/private/tmp", decision: "allow" },
  { pattern: "/private/tmp/**", decision: "allow" },
];

export function readOnlyPathRules({
  installedResources,
}: {
  /** `installedResourceReadRules` for the catalog's runtime. */
  readonly installedResources: readonly ReadPathRule[];
}): ProfilePolicy["readPaths"] {
  return [
    { pattern: "*", decision: "allow" },
    {
      pattern: "..",
      decision: "deny",
      guidance:
        "The read-only profile can only read inside the startup directory and /tmp.",
    },
    {
      pattern: "../**",
      decision: "deny",
      guidance:
        "The read-only profile can only read inside the startup directory and /tmp.",
    },
    { pattern: "/tmp", decision: "allow" },
    { pattern: "/tmp/**", decision: "allow" },
    { pattern: "/private/tmp", decision: "allow" },
    { pattern: "/private/tmp/**", decision: "allow" },
    ...installedResources,
    ...piReferencePathRules.map((rule) => ({
      ...rule,
      contexts: ["read" as const],
    })),
  ];
}

export const readOnlyWritePathRules: ProfilePolicy["writePaths"] = [
  {
    pattern: "**",
    decision: "deny",
    guidance:
      "The read-only profile only permits writing /tmp, handoff.md, and progress.md.",
  },
  { pattern: "/tmp", decision: "allow" },
  { pattern: "/tmp/**", decision: "allow" },
  { pattern: "/private/tmp", decision: "allow" },
  { pattern: "/private/tmp/**", decision: "allow" },
  { pattern: "handoff.md", decision: "allow" },
  { pattern: "progress.md", decision: "allow" },
  ...piReferencePathRules.map((rule) => ({
    ...rule,
    contexts: ["bash" as const],
  })),
];

export function defaultReadPaths({
  installedResources,
}: {
  /** `installedResourceReadRules` for the catalog's runtime. */
  readonly installedResources: readonly ReadPathRule[];
}): ProfilePolicy["readPaths"] {
  return [
    { pattern: "*", decision: "allow" },
    {
      pattern: "..",
      decision: "ask",
      contexts: ["read", "grep", "ls", "find"],
    },
    {
      pattern: "../**",
      decision: "ask",
      contexts: ["read", "grep", "ls", "find"],
    },
    { pattern: "/tmp/**", decision: "allow" },
    ...installedResources,
    ...piReferencePathRules.map((rule) => ({
      ...rule,
      contexts: ["read" as const],
    })),
  ];
}

export function defaultWritePaths(
  extra: WritePathRule[] = [],
): ProfilePolicy["writePaths"] {
  return [
    { pattern: "*", decision: "allow" },
    { pattern: "..", decision: "ask", contexts: ["bash"] },
    { pattern: "../**", decision: "ask" },
    { pattern: "/tmp/**", decision: "allow" },
    // macOS resolves /tmp to /private/tmp after sandbox policy evaluation.
    { pattern: "/private/tmp", decision: "allow" },
    { pattern: "/private/tmp/**", decision: "allow" },
    ...piReferencePathRules.map((rule) => ({
      ...rule,
      contexts: ["bash" as const],
    })),
    ...extra,
  ];
}

/**
 * Workspace harness configuration. It can disable hooks or start MCP servers
 * at the next launch. Decided 2026-11-11 (Taylor, P2): profile-dependent;
 * the built-in default profiles ask before an agent writes it
 * (`ruleset:harness-config-ask`), and other profiles decide for themselves.
 */
export const workspaceHarnessConfigFiles = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".mcp.json",
  ".codex/config.toml",
] as const;

const workspaceHarnessConfigGuidance =
  "Workspace harness configuration can disable hooks or start MCP servers at the next launch, so the user confirms each change.";

/**
 * Asks for each harness file, under any directory and under each absolute
 * subtree the default write paths allow (`/private/tmp/**` would otherwise
 * outrank the any-directory `.mcp.json` ask by specificity).
 *
 * Best-effort, like every ordinary rule: these match the spelling only, so
 * an absolute workspace allow in an extending profile, a link to the file
 * or its directory, a case variant, and operations on `.claude` or a parent
 * directory as a whole are not asked. The kernel sandbox is the boundary.
 * See plans/harness-config-ask-floor.md for the considered fix.
 */
export function workspaceHarnessConfigAskRules(): WritePathRule[] {
  const allowedSubtrees = defaultWritePaths()
    .filter(
      (rule) =>
        rule.decision === "allow" &&
        rule.pattern.startsWith("/") &&
        rule.pattern.endsWith("/**"),
    )
    .map((rule) => rule.pattern);
  return workspaceHarnessConfigFiles.flatMap((file) =>
    ["**", ...allowedSubtrees].map((prefix) => ({
      pattern: `${prefix}/${file}`,
      decision: "ask" as const,
      guidance: workspaceHarnessConfigGuidance,
    })),
  );
}
