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
      from: { path: "^(extensions|modules)/", pathNot: "\\.test\\.ts$" },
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
        "The core must not reach adapter, UI, execution, or transport code: Pi's extension and its mapping, runtime discovery, prompt delivery, TUI editors, the sandbox executor, and any future daemon or adapter directory.",
      from: { path: "^modules/core\\.lib/" },
      to: {
        path: "^(extensions/|daemon/|adapters/|modules/(piToolOperations|piRuntimeInputs|policy|permissionUi|promptSections|startupProfile|embeddedComponents|profile[A-Za-z]*Editor|profileAuthoringFlow|profileAuthoringWizard|profileAuthoringOverview|profilePicker\\.lib|sandbox\\.lib)[./])",
        reachable: true,
      },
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
