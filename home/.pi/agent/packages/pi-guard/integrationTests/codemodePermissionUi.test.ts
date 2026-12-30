import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  PERMISSION_BLOCK_PREFIX,
  permissionRequestHeadings,
} from "../extensions/guard";
import { abortReason } from "./support/abortReason";
import {
  parseOrThrow,
  profileConfigFileSchema,
} from "../modules/policyHelpers";
import { loadRawProfileConfig } from "../modules/profileConfig";
import { ruleSetDefinition } from "../modules/ruleSets.lib";
import { askPermissionChoices } from "../modules/profileUpdate";
import {
  startInteractiveSdkSession,
  type DialogAnswer,
} from "./support/interactiveSdkSession";

const [denyChoice, allowOnceChoice, saveChoice] = askPermissionChoices;
const readPermissionDialog = permissionRequestHeadings.read;
/** The guidance editor that follows a declined ASK. */
const denyGuidanceDialog = "optional steering for the agent";
/** The rule form Save opens for a read-tool path request. */
const readRuleForm = "read · read tool";
const profileName = "permission-ui";

/** The content each fixture file holds, so a read's disclosure is visible. */
function fixtureContent({ file }: { readonly file: string }): string {
  return `fixture ${path.basename(file)}\n`;
}

function createFixture() {
  const directory = fs.mkdtempSync(path.join(tmpdir(), "guard-permission-ui-"));
  const gated = [
    path.join(directory, "outside-one.txt"),
    path.join(directory, "outside-two.txt"),
  ];
  const skill = path.join(
    directory,
    ".agents",
    "skills",
    "fixture",
    "SKILL.md",
  );
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  for (const file of [...gated, skill])
    fs.writeFileSync(file, fixtureContent({ file }));
  const configPath = path.join(directory, "profiles.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      parseOrThrow({
        unverifiedData: {
          defaultProfile: profileName,
          profiles: {
            [profileName]: {
              description: "Interactive permission regression fixture",
              // The outer codemode call is allowed; its nested reads are the
              // permission requests under test.
              extends: ["ruleset:codemode"],
              sandbox: false,
              writePaths: [{ pattern: "**", decision: "deny" }],
              readPaths: ruleSetDefinition({
                runtime: piRuntimeInputs({}),
                name: "ruleset:path-guards",
              }).policy.readPaths,
            },
          },
        },
        schema: profileConfigFileSchema,
        message: "Invalid permission-UI fixture",
      }),
    ),
  );
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
  vi.stubEnv("PI_SUBAGENT_PROFILE", "");
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", "");
  return { directory, gated, skill, configPath };
}

async function withInteractiveFixture({
  run,
}: {
  readonly run: (context: {
    fixture: ReturnType<typeof createFixture>;
    interactive: Awaited<ReturnType<typeof startInteractiveSdkSession>>;
  }) => Promise<void>;
}) {
  const fixture = createFixture();
  let interactive:
    Awaited<ReturnType<typeof startInteractiveSdkSession>> | undefined;
  try {
    interactive = await startInteractiveSdkSession({
      directory: fixture.directory,
    });
    await run({ fixture, interactive });
  } finally {
    interactive?.stop();
    vi.unstubAllEnvs();
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  }
}

const allowOnce: DialogAnswer = {
  marker: readPermissionDialog,
  keys: [allowOnceChoice, "\r"],
};

/**
 * Allow once for the dialog about one file. Pi renders by diff, so a dialog
 * that replaces an identical one rewrites only its changed lines; the
 * matched-policy path (relative to Guard's root, process.cwd()) is the line
 * unique to each request, and tool rows never render it.
 */
function allowOnceFor({ file }: { readonly file: string }): DialogAnswer {
  return {
    marker: path.relative(process.cwd(), file),
    keys: [allowOnceChoice, "\r"],
  };
}

it.each(["direct", "nested", "parallel"] as const)(
  "renders and answers gated reads in InteractiveMode with Allow once: %s",
  async (scenario) => {
    await withInteractiveFixture({
      run: async ({ fixture, interactive }) => {
        const calls =
          scenario === "parallel"
            ? [...fixture.gated, fixture.skill]
            : [fixture.gated[0]];
        const code = `// @options: {"timeout_ms": 2000}\nreturn await Promise.allSettled(${JSON.stringify(calls)}.map(path => tools.read({path})));`;
        const { rendered, result } = await interactive.runToolCall({
          call:
            scenario === "direct"
              ? { name: "read", arguments: { path: fixture.gated[0] } }
              : { name: "codemode", arguments: { code } },
          // Every read is gated, the skill file included: each opens its own
          // dialog.
          answers: calls.map((file) => allowOnceFor({ file })),
        });
        expect(rendered).toContain(readPermissionDialog);
        expect(result.isError, JSON.stringify(result)).toBe(false);
        if (scenario !== "direct") {
          expect(
            result.nestedCalls?.calls.map((call) => ({
              name: call.name,
              status: call.status,
            })),
          ).toEqual(calls.map(() => ({ name: "read", status: "ok" })));
        }
      },
    });
  },
  15000,
);

it("denies a gated read answered No in InteractiveMode and records nothing", async () => {
  await withInteractiveFixture({
    run: async ({ fixture, interactive }) => {
      const configBefore = fs.readFileSync(fixture.configPath);
      const read = { name: "read", arguments: { path: fixture.gated[0] } };
      const denied = await interactive.runToolCall({
        call: read,
        answers: [
          { marker: readPermissionDialog, keys: [denyChoice, "\r"] },
          { marker: denyGuidanceDialog, keys: ["\x1b"] },
        ],
      });
      expect(denied.result.isError).toBe(true);
      // Guard's denial, not an abort the Escape could have caused.
      expect(denied.text).toContain(PERMISSION_BLOCK_PREFIX);
      expect(denied.text).not.toContain(abortReason.message);
      expect(denied.text).not.toContain(
        fixtureContent({ file: fixture.gated[0] }),
      );
      expect(fs.readFileSync(fixture.configPath)).toEqual(configBefore);

      // A denial is not remembered: the same read asks again.
      const again = await interactive.runToolCall({
        call: read,
        answers: [allowOnce],
      });
      expect(again.rendered).toContain(readPermissionDialog);
      expect(again.result.isError).toBe(false);
    },
  });
}, 15000);

it("saves a rule from a gated read in InteractiveMode, then allows the next read without asking", async () => {
  await withInteractiveFixture({
    run: async ({ fixture, interactive }) => {
      const read = { name: "read", arguments: { path: fixture.gated[0] } };
      const saved = await interactive.runToolCall({
        call: read,
        answers: [
          { marker: readPermissionDialog, keys: [saveChoice, "\r"] },
          { marker: readRuleForm, keys: ["\r"] },
        ],
      });
      // Saving re-evaluates the same live call under the new rule (D16).
      expect(saved.result.isError, saved.text).toBe(false);
      expect(saved.text).toContain(fixtureContent({ file: fixture.gated[0] }));
      expect(
        loadRawProfileConfig({ configPath: fixture.configPath })?.profiles[
          profileName
        ]?.readPaths,
      ).toContainEqual(
        expect.objectContaining({
          pattern: fixture.gated[0],
          decision: "allow",
        }),
      );

      const later = await interactive.runToolCall({ call: read, answers: [] });
      expect(later.rendered).not.toContain(readPermissionDialog);
      expect(later.result.isError).toBe(false);
    },
  });
}, 15000);

// Pending ASK cancellation (backlog 4). Pi has no host timeout, so a call
// ends only when the ASK is answered or the call is cancelled (D19). The
// cancelled call stays denied (D16, D19). Today the abort also closes the
// open dialog, so no rule is saved; D16 would permit a save that applies
// only to later calls. InteractiveMode closes dialogs on abort too, so
// these pass whatever Guard does; askCancellation.test.ts proves Guard's
// own dismissal.
describe("a pending ASK cancelled in InteractiveMode", () => {
  /** Start a gated read and wait for its permission dialog. */
  async function openGatedRead({
    fixture,
    interactive,
  }: {
    fixture: ReturnType<typeof createFixture>;
    interactive: Awaited<ReturnType<typeof startInteractiveSdkSession>>;
  }) {
    const read = { name: "read", arguments: { path: fixture.gated[0] } };
    const running = interactive.startToolCall({ call: read });
    const shown = await interactive.waitForRender({
      marker: readPermissionDialog,
      from: running.outputFrom,
    });
    return { read, running, shown };
  }

  function expectAbortedWithoutEffect({
    outcome,
    file,
  }: {
    outcome: { result: { isError?: boolean }; text: string };
    /** The gated file whose content must not be disclosed. */
    file: string;
  }) {
    expect(outcome.result.isError).toBe(true);
    expect(outcome.text).toContain(abortReason.message);
    expect(outcome.text).not.toContain(fixtureContent({ file }));
  }

  it("aborting with the picker open denies the call; a later Save cannot apply to it", async () => {
    await withInteractiveFixture({
      run: async ({ fixture, interactive }) => {
        const configBefore = fs.readFileSync(fixture.configPath);
        const { read, running, shown } = await openGatedRead({
          fixture,
          interactive,
        });
        await interactive.session.abort();
        const aborted = await running.settle();
        expectAbortedWithoutEffect({
          outcome: aborted,
          file: fixture.gated[0],
        });
        // The dialog closed with the call; Save typed now reaches no dialog.
        expect(interactive.output.slice(shown)).not.toContain(
          readPermissionDialog,
        );
        // Let the abort finish rendering, so the keys below land after it.
        await interactive.waitForRender({
          marker: abortReason.message,
          from: shown,
        });
        const typedAt = interactive.type({ keys: [saveChoice, "\r", "\r"] });

        // Nothing was remembered: the next identical call asks again. Its
        // rendered ASK is the barrier for any commit the keys could start.
        const again = await interactive.runToolCall({
          call: read,
          answers: [allowOnce],
        });
        expect(again.rendered).toContain(readPermissionDialog);
        expect(again.result.isError).toBe(false);
        expect(interactive.output.slice(typedAt)).not.toContain(readRuleForm);
        expect(fs.readFileSync(fixture.configPath)).toEqual(configBefore);
        interactive.stop();
        expect(fs.readFileSync(fixture.configPath)).toEqual(configBefore);
      },
    });
  }, 20000);

  it("aborting with the Save rule form open denies the call and saves nothing", async () => {
    await withInteractiveFixture({
      run: async ({ fixture, interactive }) => {
        const configBefore = fs.readFileSync(fixture.configPath);
        const { read, running, shown } = await openGatedRead({
          fixture,
          interactive,
        });
        const formAt = await interactive.waitForRender({
          marker: readRuleForm,
          from: interactive.type({ keys: [saveChoice, "\r"] }),
        });
        expect(formAt).toBeGreaterThan(shown);
        await interactive.session.abort();
        const aborted = await running.settle();
        expectAbortedWithoutEffect({
          outcome: aborted,
          file: fixture.gated[0],
        });
        // Confirming the form now must not commit the rule.
        interactive.type({ keys: ["\r"] });
        // The next identical call must ask again; its rendered ASK is the
        // barrier for any commit the Enter could start.
        const again = await interactive.runToolCall({
          call: read,
          answers: [allowOnceFor({ file: fixture.gated[0] })],
        });
        expect(again.result.isError).toBe(false);
        expect(fs.readFileSync(fixture.configPath)).toEqual(configBefore);
        interactive.stop();
        expect(fs.readFileSync(fixture.configPath)).toEqual(configBefore);
      },
    });
  }, 20000);

  it("shutting down with the picker open ends the call denied", async () => {
    await withInteractiveFixture({
      run: async ({ fixture, interactive }) => {
        const configBefore = fs.readFileSync(fixture.configPath);
        const { running } = await openGatedRead({ fixture, interactive });
        interactive.stop();
        const ended = await running.settle();
        expectAbortedWithoutEffect({ outcome: ended, file: fixture.gated[0] });
        expect(fs.readFileSync(fixture.configPath)).toEqual(configBefore);
      },
    });
  }, 20000);
});
