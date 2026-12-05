import { describe, expect, it } from "vitest";
import { formatDecision, terminalSafeText } from "../modules/core.lib";
import type { ProfileConfigFile } from "../modules/policyHelpers";
import { createExtensionHarness } from "./support/extensionHarness";
import { otherExtensionTools } from "./support/otherExtensionTools";
import {
  denyChoice,
  installProfileUpdateFixture,
  writeConfig,
} from "./support/profileUpdateTestSupport";

installProfileUpdateFixture({});

// Agent-supplied commands and paths reach the permission modal. Each must
// show as inert text: a right-to-left override, an ESC/CSI sequence or a C1
// control would otherwise reorder, erase or restyle what the user approves.
const hostile = "x‮txt.exe\u001b[2J\u001b]0;pwned\u0007\u009b31m";
const hostilePath = `../evil-${hostile}`;
// Bash denies a shell path with "[" (an unprovable glob) before any prompt.
const globFreeHostile = hostile.replace("\u001b[2J", "\u001bc");

const deployer = {
  description: "Deploys from a manifest it reads",
  extends: ["builtin:default"],
  tools: {
    bash: [{ pattern: "echo *", decision: "ask" }],
    deploy: [{ decision: "allow" }],
  },
  toolPathArguments: { deploy: { manifest: "readPath" } },
} satisfies ProfileConfigFile["profiles"][string];

const requests = [
  {
    kind: "Bash command",
    toolName: "bash",
    input: { command: `echo '${hostile}'` },
    shown: hostile,
  },
  {
    kind: "Bash dynamic reference",
    toolName: "bash",
    input: { command: `cat "$HOME/${globFreeHostile}"` },
    shown: globFreeHostile,
  },
  {
    kind: "Bash parse error",
    toolName: "bash",
    input: { command: `echo '${hostile}` },
    shown: hostile,
  },
  {
    kind: "Bash path",
    toolName: "bash",
    input: { command: `cat '../evil-${globFreeHostile}'` },
    shown: globFreeHostile,
  },
  {
    kind: "read path",
    toolName: "read",
    input: { path: hostilePath },
    shown: hostile,
  },
  {
    kind: "write path",
    toolName: "write",
    input: { path: hostilePath, content: "" },
    shown: hostile,
  },
  {
    kind: "custom-tool path",
    toolName: "deploy",
    input: { manifest: hostilePath },
    shown: hostile,
  },
] as const;

describe("the permission modal shows agent text inert", () => {
  it.each(requests)(
    "escapes RLO, ESC/CSI and C1 in a $kind request",
    async ({ toolName, input, shown }) => {
      process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
        config: { defaultProfile: "current", profiles: { current: deployer } },
      });
      const harness = createExtensionHarness({
        contextCwd: process.cwd(),
        extensionTools: otherExtensionTools,
        interactiveUi: true,
      });
      await harness.start();
      const pending = harness.callTool({ toolName, input });
      const picker = await harness.ui.waitForPermissionChoice();
      const rendered = picker.render().join("\n");
      picker.choose(denyChoice);
      expect((await pending)?.block).toBe(true);

      expect(rendered).toContain(terminalSafeText({ text: shown }));
      expect(rendered).not.toContain("‮");
      expect(rendered).not.toContain("\u001b[2J");
      expect(rendered).not.toContain("\u001b]0;");
      expect(rendered).not.toMatch(/[\u0080-\u009f]/u);
    },
  );

  it("keeps Guard's own decision labels styled", async () => {
    process.env.PI_GUARD_PROFILE_CONFIG = writeConfig({
      config: { defaultProfile: "current", profiles: { current: deployer } },
    });
    const harness = createExtensionHarness({
      contextCwd: process.cwd(),
      interactiveUi: true,
    });
    await harness.start();
    const pending = harness.callTool({
      toolName: "bash",
      input: { command: `echo '${hostile}'` },
    });
    const picker = await harness.ui.waitForPermissionChoice();
    const rendered = picker.render().join("\n");
    picker.choose(denyChoice);
    await pending;
    expect(rendered).toContain(formatDecision("ask"));
  });
});
