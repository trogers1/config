import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseOrThrow,
  profileConfigFileSchema,
} from "../modules/policyHelpers";
import { loadProfileConfig } from "../modules/profileConfig";
import { askPermissionChoices } from "../modules/profileUpdate";
import { abortReason } from "./support/abortReason";
import { createExtensionHarness } from "./support/extensionHarness";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

// Guard's own cancellation (D19), without the host. InteractiveMode closes
// its dialogs on abort and the SDK checks the signal after tool_call, so the
// real-UI tests in codemodePermissionUi.test.ts pass whatever Guard does.
// Here only Guard sees the signal: the harness UI never closes a dialog by
// itself, so a call settles only if Guard's permission interaction
// (modules/permissionUi.ts) dismisses it.

const command = "echo cancel-probe";
const profileName = "asks";
const [, , saveRulesChoice] = askPermissionChoices;
/** Long enough for Guard's dismissal, short enough to fail before the suite's test timeout. */
const settleWithinMs = 2_000;

let directory: string;
let configPath: string;

beforeEach(() => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-cancel-")),
  );
  configPath = path.join(directory, "profiles.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      parseOrThrow({
        unverifiedData: {
          defaultProfile: profileName,
          profiles: {
            [profileName]: {
              description: "The probe command asks.",
              extends: ["builtin:default"],
              sandbox: false,
              tools: { bash: [{ pattern: command, decision: "ask" }] },
            },
          },
        },
        schema: profileConfigFileSchema,
        message: "Invalid cancellation fixture",
      }),
    ),
  );
  // The file schema accepts profiles the loader rejects; load it as Guard will.
  loadProfileConfig({ runtimeInputs: piRuntimeInputs({}), configPath });
  vi.stubEnv("HOME", directory);
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
  vi.stubEnv("PI_GUARD_POSTURE", "");
  vi.stubEnv("PI_SUBAGENT_PROFILE", undefined);
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

/** The call's outcome, or a failure naming the hang if Guard never settles it. */
async function outcomeOf({
  pending,
}: {
  readonly pending: Promise<unknown>;
}): Promise<{ readonly rejected: unknown } | { readonly resolved: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending.then(
        (resolved) => ({ resolved }),
        (rejected: unknown) => ({ rejected }),
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error("The cancelled call was still waiting on its dialog"),
            ),
          settleWithinMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("a pending ASK cancelled without help from the host", () => {
  async function start() {
    const harness = createExtensionHarness({ interactiveUi: true });
    await harness.start();
    return harness;
  }

  it("dismisses the open picker and rejects the call", async () => {
    const harness = await start();
    const controller = new AbortController();
    const pending = harness.callTool({
      toolName: "bash",
      input: { command },
      signal: controller.signal,
    });
    await harness.ui.waitForPermissionChoice();
    controller.abort();
    const outcome = await outcomeOf({ pending });
    // A tool_call handler that throws fails the call closed in Pi.
    expect(outcome).toMatchObject({ rejected: { name: abortReason.name } });
    expect(harness.ui.editor).not.toHaveBeenCalled();
  });

  it("rejects a call whose signal was already aborted when the ASK opened", async () => {
    const harness = await start();
    const controller = new AbortController();
    controller.abort();
    const outcome = await outcomeOf({
      pending: harness.callTool({
        toolName: "bash",
        input: { command },
        signal: controller.signal,
      }),
    });
    expect(outcome).toMatchObject({ rejected: { name: abortReason.name } });
  });

  // D16 keeps the cancelled call denied. Today the abort also dismisses the
  // open Save form, so no rule is saved; D16 would permit one that applies
  // only to later calls.
  it("dismisses an open Save form and saves nothing", async () => {
    const configBefore = fs.readFileSync(configPath, "utf8");
    const harness = await start();
    const controller = new AbortController();
    const pending = harness.callTool({
      toolName: "bash",
      input: { command },
      signal: controller.signal,
    });
    (await harness.ui.waitForPermissionChoice()).choose(saveRulesChoice);
    const form = await harness.ui.waitForRuleForm();
    controller.abort();
    const outcome = await outcomeOf({ pending });
    expect(outcome).toMatchObject({ rejected: { name: abortReason.name } });
    // Enter on the dismissed form reaches nothing.
    form.press("Enter");
    // The same command must ask again; that ASK is the barrier for any
    // commit the Enter could have started.
    const again = harness.callTool({ toolName: "bash", input: { command } });
    (await harness.ui.waitForPermissionChoice()).choose(
      askPermissionChoices[1],
    );
    expect(await outcomeOf({ pending: again })).toEqual({
      resolved: undefined,
    });
    expect(fs.readFileSync(configPath, "utf8")).toBe(configBefore);
  });

  it("still approves an uncancelled call answered Allow once", async () => {
    const harness = await start();
    const pending = harness.callTool({
      toolName: "bash",
      input: { command },
      signal: new AbortController().signal,
    });
    (await harness.ui.waitForPermissionChoice()).choose(
      askPermissionChoices[1],
    );
    expect(await outcomeOf({ pending })).toEqual({ resolved: undefined });
  });
});
