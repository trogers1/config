import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import decisionTable from "./fixtures/decision-table.json";
import { createExtensionHarness } from "./support/extensionHarness";
import { Type } from "typebox";
import {
  builtinProfileNames,
  decisionSchema,
  parseOrThrow,
  type Decision,
} from "../modules/policyHelpers";
import { postureEnvironmentVariable, postureNames } from "../modules/posture";

/** Every row pins one Bash command against every shipped builtin profile. */
const decisionTableSchema = Type.Array(
  Type.Object(
    {
      command: Type.String({ minLength: 1 }),
      expected: Type.Object(
        Object.fromEntries(
          builtinProfileNames.map((profile) => [profile, decisionSchema]),
        ),
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
);

const typedTable = parseOrThrow({
  unverifiedData: decisionTable,
  schema: decisionTableSchema,
  message: "Invalid decision-table.json",
});
const profiles = builtinProfileNames;

const missingProfileConfigPath = path.resolve(
  "integrationTests/fixtures/does-not-exist.jsonc",
);

// The decision table is the plan's migration witness: it must observe
// decisions the way the agent experiences them — through the extension
// harness (session start, profile selection, tool_call gating), not by
// calling the resolver directly. `observeDecision` reports each outcome
// as any harness driver could: allow (not blocked, no prompt), ask (one
// permission request showing the command, declined here), deny (blocked,
// no prompt).
describe("decision table", () => {
  it("contains an expectation for every shipped builtin profile", () => {
    const coveredProfiles = new Set(
      typedTable.flatMap((row) => Object.keys(row.expected)),
    );
    expect(coveredProfiles).toEqual(new Set(builtinProfileNames));
  });

  it("lists each command once", () => {
    const commands = typedTable.map((row) => row.command);
    expect(new Set(commands).size).toBe(commands.length);
  });

  it("pins every command against every shipped builtin profile", () => {
    const expectedProfiles = new Set<string>(builtinProfileNames);

    for (const row of typedTable) {
      expect(
        new Set(Object.keys(row.expected)),
        `Incomplete decision-table row for command: ${row.command}`,
      ).toEqual(expectedProfiles);
    }
  });

  describe.each(profiles)("%s", (profile) => {
    let harness: ReturnType<typeof createExtensionHarness>;

    beforeAll(async () => {
      process.env.PI_GUARD_PROFILE_CONFIG = missingProfileConfigPath;
      process.env.PI_SUBAGENT_PROFILE = profile;
      delete process.env.PI_SUBAGENT_PERMISSIBLE_GLOBS;
      harness = createExtensionHarness({ confirm: false });
      await harness.start();
    });

    afterAll(async () => {
      await harness.shutdown();
      delete process.env.PI_GUARD_PROFILE_CONFIG;
      delete process.env.PI_SUBAGENT_PROFILE;
    });

    it.each(
      typedTable.filter(
        (row) => expectedForProfile(row, profile) !== undefined,
      ),
    )("$command", async ({ command, expected }) => {
      const decision = expectedForProfile({ command, expected }, profile);
      if (!decision)
        throw new Error(`Missing decision-table expectation for ${profile}`);

      const observed = await harness.observeDecision({
        toolName: "bash",
        input: { command },
      });

      expect(observed.decision).toBe(decision);
      // The harness declines every ASK, so allow is the only unblocked outcome.
      if (decision === "allow") expect(observed.result).toBeUndefined();
      else expect(observed.result).toMatchObject({ block: true });
      if (decision === "ask") expect(observed.askPrompt).toContain(command);
    });
  });
});

// The posture safety net: a session posture resolves every ASK left after
// composition at the permission gate, and changes nothing composition
// decided. An ASK path that bypassed the gate would open a prompt here or
// resolve differently from the posture, and fail.
// D14: the allow posture is honored only for top-level, user-started
// sessions; its expectation here holds for that case.
describe.each(postureNames)(
  "decision table under the %s posture",
  (posture) => {
    describe.each(profiles)("%s", (profile) => {
      let harness: ReturnType<typeof createExtensionHarness>;

      beforeAll(async () => {
        process.env.PI_GUARD_PROFILE_CONFIG = missingProfileConfigPath;
        process.env.PI_SUBAGENT_PROFILE = profile;
        process.env[postureEnvironmentVariable] = posture;
        delete process.env.PI_SUBAGENT_PERMISSIBLE_GLOBS;
        harness = createExtensionHarness({ confirm: false });
        await harness.start();
      });

      afterAll(async () => {
        await harness.shutdown();
        delete process.env.PI_GUARD_PROFILE_CONFIG;
        delete process.env.PI_SUBAGENT_PROFILE;
        delete process.env[postureEnvironmentVariable];
      });

      it.each(
        typedTable.filter(
          (row) => expectedForProfile(row, profile) !== undefined,
        ),
      )("$command", async ({ command, expected }) => {
        const composed = expectedForProfile({ command, expected }, profile);
        if (!composed)
          throw new Error(`Missing decision-table expectation for ${profile}`);

        const observed = await harness.observeDecision({
          toolName: "bash",
          input: { command },
        });

        // A posture resolves every ASK at the gate, without a prompt.
        expect(observed.decision).toBe(composed === "ask" ? posture : composed);
      });
    });
  },
);

function expectedForProfile(
  row: (typeof typedTable)[number],
  profile: (typeof builtinProfileNames)[number],
): Decision | undefined {
  return row.expected[profile];
}
