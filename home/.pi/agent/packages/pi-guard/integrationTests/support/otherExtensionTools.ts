/**
 * Custom tools that the suite calls as if another extension registered
 * them. The harness validates every call against a registered tool, so a
 * test that calls one of these must pass this list as `extensionTools`.
 * Their schemas accept any object: Guard's custom-tool policy, not the
 * owning extension's schema, is what these tests characterize.
 */
export const otherExtensionTools = [
  "ask_question",
  "codemode",
  "constructor",
  "deploy",
  "opaque-custom-tool",
  "subagent",
  "subagent_message",
  "webfetch",
].map((name) => ({ name }));
