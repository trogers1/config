import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { SDK_SETTINGS_ISOLATION } from "../extensions/sdk-options.ts";
import {
  COMPONENT_LIMITS,
  DISABLED_PLUGINS,
  DISABLED_SKILLS,
  EASEL_PLUGIN,
  PRIVACY_DEFAULT_PLUGIN,
  SECURITY_DEFAULT_PLUGIN,
} from "../extensions/components.ts";
import { PROMPT, PROTECTED_CONTENT, WRITE_ARGS } from "./contract.ts";
import { approvedInventories, rejectedInventories } from "./fixtures/components.ts";
import { configureFake, observations } from "./fixtures/fake-sdk.ts";
import { failureCategory } from "./fixtures/provider-diagnostics.ts";
import { createTestSession, lastAssistant } from "./fixtures/session.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", async () => ({
  query: (await import("./fixtures/fake-sdk.ts")).fakeQuery,
}));
let run: Awaited<ReturnType<typeof createTestSession>> | undefined;
afterEach(() => {
  run?.dispose();
  run = undefined;
});

for (const { label, rawInit } of approvedInventories) {
  test(`${label}: native component policy permits the actual Pi guarded flow`, async () => {
    configureFake({ next: "parallel", rawInit });
    run = await createTestSession();
    run.session.agent.toolExecution = "parallel";
    await run.session.prompt(PROMPT);
    const assistant = lastAssistant(run);
    expect(assistant.stopReason, assistant.errorMessage).toBe("stop");
    expect(observations).toHaveLength(1);
    const observed = observations[0];
    expect(observed?.options.settings).toEqual(SDK_SETTINGS_ISOLATION);
    expect(observed?.options.settings).toMatchObject({
      enabledPlugins: DISABLED_PLUGINS,
      skillOverrides: DISABLED_SKILLS,
    });
    expect(observed?.results).toHaveLength(3);
    const results = run.session.messages.filter((message) => message.role === "toolResult");
    expect(results).toHaveLength(3);
    expect(results.filter((message) => !message.isError)).toHaveLength(2);
    const denied = results.find((message) => message.isError);
    expect(JSON.stringify(denied)).toContain("pi-guard");
    expect(JSON.stringify(observed?.results)).not.toContain(PROTECTED_CONTENT);
    expect(readFileSync(join(run.cwd, WRITE_ARGS.path), "utf8")).toBe(WRITE_ARGS.content);
    expect(observed?.closed).toBe(true);
  });
}

for (const { label, rawInit } of rejectedInventories) {
  test(`${label}: rejects before any Pi action with the established failure category`, async () => {
    configureFake({ next: "pipeline", rawInit });
    run = await createTestSession();
    await run.session.prompt(PROMPT);
    const assistant = lastAssistant(run);
    expect(assistant.stopReason).toBe("error");
    expect(failureCategory({ message: assistant.errorMessage })).toBe("initialization-isolation");
    expect(observations).toHaveLength(1);
    expect(observations[0]?.results).toEqual([]);
    expect(observations[0]?.deliveredToolIds).toEqual([]);
    expect(observations[0]?.initContinuationReached).toBe(false);
    expect(observations[0]?.closed).toBe(true);
    expect(run.session.messages.filter((message) => message.role === "toolResult")).toEqual([]);
    expect(run.events.filter((event) => event.type === "tool_execution_start")).toEqual([]);
    expect(existsSync(join(run.cwd, WRITE_ARGS.path))).toBe(false);
  });
}

test("unapproved inventory rejection releases bounded escaped identities and reasons, never paths", async () => {
  configureFake({
    next: "pipeline",
    rawInit: {
      plugins: [
        {
          name: "forged\u202e-privacy",
          source: "cc-plugin-forged@builtin",
          version: "1.0.0",
          description: "private description",
        },
        { ...PRIVACY_DEFAULT_PLUGIN, path: "/private/forged/builtin" },
      ],
      skills: ["advertised\u2066-skill", "second-skill", "third-skill", "fourth-skill"],
    },
  });
  run = await createTestSession();
  await run.session.prompt(PROMPT);
  const assistant = lastAssistant(run);
  expect(assistant.stopReason).toBe("error");
  const message = assistant.errorMessage ?? "";
  expect(message).toContain("unexpected native tool, plugin, skill or MCP surface");
  expect(message).toContain(
    'plugin "forged\\u202e-privacy" (source "cc-plugin-forged@builtin") is not an approved native registry plugin',
  );
  expect(message).toContain('plugin "cc-plugin-privacy" advertised a missing or non-sentinel path');
  expect(message).toContain("plugin inventory (2):");
  expect(message).toContain(
    '4 advertised skills ("advertised\\u2066-skill", "second-skill", "third-skill", and 1 more)',
  );
  expect(message).toContain("no duplicates, and no skills");
  for (const forbidden of ["/private/forged", "private description", "1.0.0", "\u202e", "\u2066"])
    expect(message).not.toContain(forbidden);
  expect(observations).toHaveLength(1);
  expect(observations[0]?.initContinuationReached).toBe(false);
  expect(observations[0]?.results).toEqual([]);
});

test("unknown inventory names approved neighbors and duplicate records", async () => {
  configureFake({
    next: "pipeline",
    rawInit: {
      plugins: [
        PRIVACY_DEFAULT_PLUGIN,
        EASEL_PLUGIN,
        EASEL_PLUGIN,
        { name: "future", source: "future@builtin", path: EASEL_PLUGIN.path },
      ],
      skills: [],
    },
  });
  run = await createTestSession();
  await run.session.prompt(PROMPT);
  const assistant = lastAssistant(run);
  expect(assistant.stopReason).toBe("error");
  for (const plugin of [PRIVACY_DEFAULT_PLUGIN, EASEL_PLUGIN])
    expect(assistant.errorMessage).toContain(
      `"${plugin.name}" (source "${plugin.source}"): approved`,
    );
  expect(assistant.errorMessage).toContain('"future" (source "future@builtin"): unapproved');
  expect(assistant.errorMessage).toContain(`duplicate plugin "${EASEL_PLUGIN.name}"`);
  expect(observations[0]?.initContinuationReached).toBe(false);
});

for (const rawInit of [
  { tools: ["chart"] },
  { skills: ["chart"] },
  { mcp_servers: [{ name: "foreign", status: "connected", source: "sdk" }] },
  { permissionMode: "bypassPermissions" },
]) {
  test(`approved easel does not relax other init gates: ${JSON.stringify(rawInit)}`, async () => {
    configureFake({
      next: "pipeline",
      rawInit: { plugins: [PRIVACY_DEFAULT_PLUGIN, EASEL_PLUGIN], ...rawInit },
    });
    run = await createTestSession();
    await run.session.prompt(PROMPT);
    expect(lastAssistant(run).stopReason).toBe("error");
    expect(observations[0]?.initContinuationReached).toBe(false);
    expect(run.events.filter((event) => event.type === "tool_execution_start")).toEqual([]);
  });
}

for (const { label, plugin, secrets } of [
  {
    label: "security-default",
    plugin: {
      ...SECURITY_DEFAULT_PLUGIN,
      description: "PRIVATE_SEC_DESCRIPTION",
      config: { secret: "PRIVATE_SEC_CONFIG" },
    },
    secrets: ["description", "config", "secret", "PRIVATE_SEC_DESCRIPTION", "PRIVATE_SEC_CONFIG"],
  },
  {
    label: "privacy-default",
    plugin: {
      ...PRIVACY_DEFAULT_PLUGIN,
      enabled: true,
      credentials: { token: "PRIVATE_PRIVACY_TOKEN" },
    },
    secrets: ["enabled", "credentials", "token", "PRIVATE_PRIVACY_TOKEN"],
  },
]) {
  test(`${label}: additional plugin fields fail closed without leaking keys or values`, async () => {
    configureFake({ next: "pipeline", rawInit: { plugins: [plugin], skills: [] } });
    run = await createTestSession();
    await run.session.prompt(PROMPT);
    const assistant = lastAssistant(run);
    expect(assistant.stopReason).toBe("error");
    const message = assistant.errorMessage ?? "";
    expect(message).toContain(`plugin "${plugin.name}" advertised unexpected additional fields`);
    for (const forbidden of secrets) expect(message).not.toContain(forbidden);
    expect(failureCategory({ message })).toBe("initialization-isolation");
    expect(observations).toHaveLength(1);
    expect(observations[0]?.initContinuationReached).toBe(false);
    expect(observations[0]?.results).toEqual([]);
  });
}

test("mismatch details are capped but the complete bounded inventory is shown", async () => {
  const plugins = Array.from({ length: COMPONENT_LIMITS.listedIdentities + 1 }, (_, index) => ({
    name: `forged-${index}-plugin`,
    source: `cc-plugin-${index}@builtin`,
  }));
  configureFake({
    next: "pipeline",
    rawInit: { plugins, skills: [] },
  });
  run = await createTestSession();
  await run.session.prompt(PROMPT);
  const assistant = lastAssistant(run);
  expect(assistant.stopReason).toBe("error");
  const message = assistant.errorMessage ?? "";
  expect(message).toContain(`plugin inventory (${plugins.length}):`);
  for (const plugin of plugins.slice(0, COMPONENT_LIMITS.listedIdentities))
    expect(message).toContain(
      `plugin "${plugin.name}" (source "${plugin.source}") is not an approved native registry plugin`,
    );
  expect(message).toContain("1 more plugin advertised without per-plugin detail");
  for (const plugin of plugins.slice(COMPONENT_LIMITS.listedIdentities)) {
    expect(message).toContain(`"${plugin.name}" (source "${plugin.source}"): unapproved`);
    expect(message).not.toContain(
      `plugin "${plugin.name}" (source "${plugin.source}") is not an approved`,
    );
  }
  expect(observations).toHaveLength(1);
  expect(observations[0]?.initContinuationReached).toBe(false);
});
