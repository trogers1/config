import { describe, expect, it } from "vitest";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { discoverAgents, formatAgentCatalog, type AgentConfig, type CatalogModels } from "../extensions/agents.ts";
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
		const catalog = formatAgentCatalog({ agents, scope: "user", profile, models: [] });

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

describe("newest-version model patterns", () => {
	const models = [
		{ provider: "openai", id: "gpt-6-sol" },
		{ provider: "openai", id: "gpt-6.10-sol" },
		{ provider: "openai", id: "gpt-6.9-sol" },
		{ provider: "openai", id: "gpt-7.0-sol-healthcare" },
		{ provider: "openai", id: "gpt-7.1-luna" },
		{ provider: "openai-codex", id: "gpt-8-sol" },
	] satisfies CatalogModels;
	const patterned = (model: string) =>
		({
			name: "worker-sol",
			description: "Implements with Sol",
			model,
			systemPrompt: "",
			source: "builtin",
			filePath: "/agents/worker-sol.md",
		}) satisfies AgentConfig;

	it("lists the highest numeric version from the same provider, ignoring variants and other families", () => {
		const catalog = formatAgentCatalog({ agents: [patterned("openai/gpt-*-sol")], scope: "user", profile, models });
		expect(catalog).toContain("`worker-sol` — Implements with Sol (source: builtin; model: openai/gpt-6.10-sol;");
	});

	it("fails loudly when nothing in the catalog matches", () => {
		expect(() =>
			formatAgentCatalog({ agents: [patterned("openai/gpt-*-terra")], scope: "user", profile, models }),
		).toThrow('/agents/worker-sol.md: no openai model in Pi\'s catalog matches "openai/gpt-*-terra"');
	});

	it("rejects patterns without exactly one wildcard in the id", () => {
		expect(() => formatAgentCatalog({ agents: [patterned("openai/gpt-*-*")], scope: "user", profile, models })).toThrow(
			"must be provider/id with exactly one * in the id",
		);
	});

	it("resolves the shipped worker-sol to a Sol model in Pi's built-in OpenAI catalog", () => {
		const { agents: discovered } = discoverAgents(process.cwd(), "builtin");
		const catalog = formatAgentCatalog({
			agents: discovered.filter((agent) => agent.name === "worker-sol"),
			scope: "builtin",
			profile,
			models: getBuiltinModels("openai"),
		});
		const resolved = /model: openai\/(gpt-[\d.]+-sol);/.exec(catalog)?.[1];
		expect(resolved, catalog).toBeDefined();
		expect(getBuiltinModels("openai").map((model) => model.id)).toContain(resolved);
	});
});
