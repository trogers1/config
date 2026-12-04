import type { Rule } from "../policyHelpers";

/** Build/test execute trusted project code; unknown actions/options stay ASK. */
export const xcodeDevelopmentRules: Rule[] = [
  {
    pattern: "xcodebuild *",
    decision: "allow",
    argumentPolicy: "xcode-development",
  },
  ...[
    "xcrun simctl list",
    "xcrun simctl boot",
    "xcrun simctl bootstatus",
    "xcrun simctl shutdown",
    "xcrun simctl install",
    "xcrun simctl launch",
    "xcrun simctl terminate",
  ].flatMap((command): Rule[] => [
    { pattern: command, decision: "allow" },
    { pattern: `${command} *`, decision: "allow" },
  ]),
  ...["erase", "delete", "uninstall", "create", "clone", "runtime"].flatMap(
    (action): Rule[] => [
      { pattern: `xcrun simctl ${action}`, decision: "ask" },
      { pattern: `xcrun simctl ${action} *`, decision: "ask" },
    ],
  ),
];
