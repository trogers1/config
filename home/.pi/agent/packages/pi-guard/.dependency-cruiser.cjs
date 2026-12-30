module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment:
        "Policy evaluation must stay acyclic so the pi extension can load reliably through jiti.",
      from: {},
      to: { circular: true },
    },
    {
      name: "not-to-unresolvable",
      severity: "error",
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: "not-to-deprecated-core",
      severity: "error",
      from: {},
      to: {
        dependencyTypes: ["core"],
        path: "^(punycode|domain|constants|sys)$",
      },
    },
    {
      name: "not-to-test",
      severity: "error",
      comment:
        "Runtime code must never depend on integration or colocated unit tests.",
      from: { pathNot: "(^integrationTests/|\\.test\\.ts$)" },
      to: { path: "(^integrationTests/|\\.test\\.ts$)" },
    },
    {
      name: "not-to-dev-dependency",
      severity: "error",
      comment:
        "Pi runtime code must not depend on packages declared only for development; host-provided peer APIs may also be installed as development dependencies for tests.",
      from: {
        path: "^(extensions|modules|daemon)/",
        pathNot: "\\.test\\.ts$",
      },
      // Host-provided peers also have exact dev pins for local SDK checks.
      to: { dependencyTypes: ["npm-dev"], dependencyTypesNot: ["npm-peer"] },
    },
    {
      name: "modules-do-not-import-extension-entrypoints",
      severity: "error",
      comment:
        "Runtime modules must remain reusable and must not import Pi extension entrypoints.",
      from: { path: "^modules/" },
      to: { path: "^extensions/" },
    },
    {
      name: "modules-do-not-import-daemon",
      severity: "error",
      comment:
        "The daemon is an application: shared code lives in flat modules/ files and the *.lib directories, which the Pi adapter can import, and never the other way around (D33).",
      from: { path: "^modules/" },
      to: { path: "^daemon/" },
    },
    {
      name: "daemon-allowed-imports",
      severity: "error",
      comment:
        "The daemon imports only its own files, the wire protocol and the core through their public entries, the session engine through its public entry (one engine per session, Q-1), kernel peer identity, the errno guard, policyHelpers (parseOrThrow), the shared guard layout, typebox, the package's own package.json (its version), and Node built-ins.",
      from: { path: "^daemon/" },
      to: {
        dependencyTypesNot: ["core"],
        pathNot:
          "^(daemon/|modules/(protocol\\.lib|core\\.lib)/index\\.ts$|modules/engine\\.lib/index\\.ts$|modules/(errno|peerIdentity|policyHelpers|guardLayout)\\.ts$|package\\.json$|node_modules/typebox/)",
      },
    },
    {
      name: "daemon-no-harness-sdk-or-extensions",
      severity: "error",
      comment:
        "Nothing the daemon reaches may load a harness SDK or TUI, Pi's extension, or adapter code: the daemon serves every harness (D25).",
      from: { path: "^daemon/" },
      to: {
        path: "^(node_modules/@earendil-works/|extensions/|adapters/)",
        reachable: true,
      },
    },
    {
      name: "core-no-harness-sdk",
      severity: "error",
      comment:
        "The portable core (modules/core.lib and everything it reaches) must not import a harness SDK or TUI, so the daemon and every adapter can run it (Phase 3 step 8).",
      from: { path: "^modules/core\\.lib/" },
      to: {
        path: "node_modules/@earendil-works/",
        reachable: true,
      },
    },
    {
      name: "core-no-adapters-or-transport",
      severity: "error",
      comment:
        "The core must not reach the session engine (it depends on the core, never the reverse), adapter, UI, execution, or transport code: Pi's extension and its mapping, runtime discovery, prompt delivery, TUI editors, the sandbox executor, and any future daemon or adapter directory.",
      from: { path: "^modules/core\\.lib/" },
      to: {
        path: "^(extensions/|daemon/|adapters/|modules/(engine\\.lib|piToolOperations|piRuntimeInputs|policy|permissionUi|promptSections|startupProfile|embeddedComponents|profile[A-Za-z]*Editor|profileAuthoringFlow|profileAuthoringWizard|profileAuthoringOverview|profilePicker\\.lib|sandbox\\.lib)[./])",
        reachable: true,
      },
    },
    {
      name: "core-no-protocol",
      severity: "error",
      comment:
        "The core must not reach the daemon wire protocol: the protocol depends on the core's schemas, never the reverse (D25).",
      from: { path: "^modules/core\\.lib/" },
      to: { path: "^modules/protocol\\.lib/", reachable: true },
    },
    {
      name: "protocol-lib-allowed-imports",
      severity: "error",
      comment:
        "The wire protocol (modules/protocol.lib) imports only its own files, the core's public entry, policyHelpers (parseOrThrow and rule schemas), typebox, and Node built-ins, so the daemon, every adapter, guard-exec's contract, and the trusted UI can share it (D25).",
      from: { path: "^modules/protocol\\.lib/" },
      to: {
        dependencyTypesNot: ["core"],
        pathNot:
          "^(modules/protocol\\.lib/|modules/core\\.lib/index\\.ts$|modules/policyHelpers\\.ts$|node_modules/typebox/)",
      },
    },
    {
      name: "protocol-lib-no-harness-sdk-or-adapters",
      severity: "error",
      comment:
        "Nothing the wire protocol reaches may load a harness SDK or TUI, Pi's extension, or daemon and adapter code (D25).",
      from: { path: "^modules/protocol\\.lib/" },
      to: {
        path: "^(node_modules/@earendil-works/|extensions/|daemon/|adapters/)",
        reachable: true,
      },
    },
    {
      name: "protocol-lib-no-index-self-import",
      severity: "error",
      comment:
        "Files inside protocol.lib import siblings directly, never through protocol.lib/index.ts, so the index stays the protocol's true public boundary (docs/.lib_definition.md).",
      from: { path: "^modules/protocol\\.lib/" },
      to: { path: "^modules/protocol\\.lib/index\\.ts$" },
    },
    {
      name: "engine-lib-allowed-imports",
      severity: "error",
      comment:
        "The session engine (modules/engine.lib) imports only its own files, the core's public entry, a named list of harness-free flat modules, and Node built-ins, so any adapter can drive it. A failure is the intended guard: never loosen this list to make an import pass.",
      from: { path: "^modules/engine\\.lib/" },
      to: {
        dependencyTypesNot: ["core"],
        pathNot:
          "^(modules/engine\\.lib/|modules/core\\.lib/index\\.ts$|modules/(policyHelpers|profileConfig|profileStore|directoryGlobs|posture|subagentScopes|workerProfileAuthority|profilePromptFile|profileColors|sandboxDenialHints)\\.ts$|modules/(profiles|ruleSets)\\.lib/index\\.ts$)",
      },
    },
    {
      name: "engine-lib-no-harness-sdk-or-adapters",
      severity: "error",
      comment:
        "Nothing the session engine reaches may load a harness SDK or TUI, Pi's extension, daemon or adapter code, Pi's tool and runtime mapping, prompt delivery, the TUI editors, or the sandbox executor: the engine talks to them only through ports its adapter supplies.",
      from: { path: "^modules/engine\\.lib/" },
      to: {
        path: "^(node_modules/@earendil-works/|extensions/|daemon/|adapters/|modules/(piToolOperations|piRuntimeInputs|startupProfile|permissionUi|promptSections|profile[A-Za-z]*Editor|profileAuthoringFlow|profileAuthoringWizard|profileAuthoringOverview|profilePicker\\.lib|sandbox\\.lib)[./])",
        reachable: true,
      },
    },
    {
      name: "engine-lib-no-index-self-import",
      severity: "error",
      comment:
        "Files inside engine.lib import siblings directly, never through engine.lib/index.ts, so the index stays the engine's true public boundary (docs/.lib_definition.md).",
      from: { path: "^modules/engine\\.lib/" },
      to: { path: "^modules/engine\\.lib/index\\.ts$" },
    },
    {
      name: "gates-decide-through-core",
      severity: "error",
      comment:
        "Pi's extension decides only through the core entry (modules/core.lib/index.ts): it must not import the evaluators the core wraps, so no parallel evaluator can return.",
      from: { path: "^extensions/" },
      to: {
        path: "^modules/(shell/|ruleSpecificity|canonicalPath|profileConfigVersion|runtimeInputs|ruleEditorDomain)",
      },
    },
    {
      name: "lib-public-entrypoint-only",
      severity: "error",
      comment:
        "Code outside a *.lib/ directory may only import it through its public index.ts (docs/.lib_definition.md).",
      from: { pathNot: "\\.lib/" },
      to: { path: "\\.lib/", pathNot: "\\.lib/index\\.ts$" },
    },
    {
      name: "profiles-lib-no-index-self-import",
      severity: "error",
      comment:
        "Files inside profiles.lib import siblings directly, never through profiles.lib/index.ts, so the index stays a true public boundary and knip can flag unused exports (docs/.lib_definition.md). index.test.ts is exempt so the public entrypoint itself remains testable.",
      from: { path: "^modules/profiles\\.lib/", pathNot: "index\\.test\\.ts$" },
      to: { path: "^modules/profiles\\.lib/index\\.ts$" },
    },
    {
      name: "sandbox-lib-no-index-self-import",
      severity: "error",
      comment:
        "Files inside sandbox.lib import siblings directly, never through sandbox.lib/index.ts, so the index stays a true public boundary and knip can flag unused exports (docs/.lib_definition.md). index.test.ts is exempt so the public entrypoint itself remains testable.",
      from: { path: "^modules/sandbox\\.lib/", pathNot: "index\\.test\\.ts$" },
      to: { path: "^modules/sandbox\\.lib/index\\.ts$" },
    },
    {
      name: "ruleSets-lib-no-index-self-import",
      severity: "error",
      comment:
        "Files inside ruleSets.lib import siblings directly, never through ruleSets.lib/index.ts, so the index stays a true public boundary and knip can flag unused exports (docs/.lib_definition.md). index.test.ts is exempt so the public entrypoint itself remains testable.",
      from: { path: "^modules/ruleSets\\.lib/", pathNot: "index\\.test\\.ts$" },
      to: { path: "^modules/ruleSets\\.lib/index\\.ts$" },
    },
    {
      name: "core-lib-no-index-self-import",
      severity: "error",
      comment:
        "Files inside core.lib import siblings directly, never through core.lib/index.ts, so the index stays the core's true public boundary (docs/.lib_definition.md).",
      from: { path: "^modules/core\\.lib/" },
      to: { path: "^modules/core\\.lib/index\\.ts$" },
    },
    {
      name: "profiles-lib-no-cross-deep-imports",
      severity: "error",
      comment:
        "profiles.lib may depend on ruleSets.lib only through ruleSets.lib/index.ts, never its deep files (docs/.lib_definition.md).",
      from: { path: "^modules/profiles\\.lib/", pathNot: "index\\.test\\.ts$" },
      to: {
        path: "^modules/ruleSets\\.lib/",
        pathNot: "^modules/ruleSets\\.lib/index\\.ts$",
      },
    },
    {
      name: "ruleSets-lib-no-cross-deep-imports",
      severity: "error",
      comment:
        "ruleSets.lib may depend on profiles.lib only through profiles.lib/index.ts, never its deep files (docs/.lib_definition.md).",
      from: { path: "^modules/ruleSets\\.lib/", pathNot: "index\\.test\\.ts$" },
      to: {
        path: "^modules/profiles\\.lib/",
        pathNot: "^modules/profiles\\.lib/index\\.ts$",
      },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
    reporterOptions: {
      dot: {
        collapsePattern: "node_modules/[^/]+",
      },
    },
  },
};
