import { describe, expect, it } from "vitest";
import { formatAgentCatalog, type AgentConfig } from "../extensions/agents.ts";
import type { ModelProfile } from "../extensions/model-profiles.ts";

const profile = {
	main: "local/main",
	default: "local/default-tier",
	fast: "local/fast-tier",
	review: "local/review-tier",
	opencode: "unused/opencode",
} satisfies ModelProfile;

const agents = [
	{
		name: "worker",
		description: "Implements an isolated task",
		model: "openai/gpt-5.6-luna",
		profile: "builtin:worker",
		systemPrompt: "",
		source: "builtin",
		filePath: "/agents/worker.md",
	},
	{
		name: "scout",
		description: "Maps a codebase",
		tools: ["read", "grep"],
		systemPrompt: "",
		source: "user",
		filePath: "/agents/scout.md",
	},
	{
		name: "reviewer",
		description: "Reviews a change",
		tier: "review",
		systemPrompt: "",
		source: "builtin",
		filePath: "/agents/reviewer.md",
	},
] satisfies AgentConfig[];

describe("subagent catalog prompt", () => {
	it("lists the resolved names and concrete single, parallel, and chain invocation patterns", () => {
		const catalog = formatAgentCatalog({ agents, scope: "user", profile });

		expect(catalog).toContain("Available guarded subagents");
		expect(catalog).toContain("`scout` — Maps a codebase (source: user");
		expect(catalog).toContain("`worker` — Implements an isolated task (source: builtin");
		expect(catalog.indexOf("`scout`")).toBeLessThan(catalog.indexOf("`worker`"));
		expect(catalog).toContain(`\`reviewer\` — Reviews a change (source: builtin; model: ${profile.review};`);
		expect(catalog).toContain("`worker` — Implements an isolated task (source: builtin; model: openai/gpt-5.6-luna;");
		expect(catalog).toContain('subagent({ agent: "scout", task:');
		expect(catalog).toContain("subagent({ tasks:");
		expect(catalog).toContain("subagent({ chain:");
		expect(catalog).toContain('agentScope: "project"');
		expect(catalog).toContain("subagent_message({ name, message })");
	});
});
