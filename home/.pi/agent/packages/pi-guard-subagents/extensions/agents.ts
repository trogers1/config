/**
 * Agent discovery and configuration.
 *
 * Agents are markdown files with YAML frontmatter:
 *
 *   ---
 *   name: worker
 *   description: What this agent does
 *   tools: read, grep, find, ls   (optional; default = pi defaults)
 *   model: zai/glm-5.2            (optional; default = pi default model)
 *   model: openai/gpt-*-sol       (one `*` selects the highest numeric version
 *                                  in Pi's model catalog when the model is used)
 *   tier: review                  (optional instead of model; resolved through
 *                                  the process's active model profile)
 *   ---
 *
 *   System prompt body...
 *
 * Discovery precedence (later overrides earlier by name):
 *   1. builtin  - agents shipped inside this package
 *   2. user     - ~/.pi/agent/agents
 *   3. project  - .pi/agents (nearest ancestor; only for scope "project"/"all")
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { parseSubagentTier, type ModelProfile, type SubagentTier } from "./model-profiles.ts";

export type AgentScope = "builtin" | "user" | "project" | "all";
type AgentSource = "builtin" | "user" | "project";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	/** Model tier resolved through the active model profile; exclusive with `model`. */
	tier?: SubagentTier;
	/** Fallback permissions profile when the parent does not expose an active profile. */
	profile?: string;
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

/**
 * Render the discovered agents as prompt-ready delegation guidance. Keeping
 * this next to discovery makes the advertised names follow override precedence
 * instead of drifting from the actual dispatcher.
 */
export function formatAgentCatalog({
	agents,
	scope,
	profile,
	models,
}: {
	agents: readonly AgentConfig[];
	scope: AgentScope;
	profile: ModelProfile;
	models: CatalogModels;
}): string {
	const entries = [...agents]
		.sort((left, right) => left.name.localeCompare(right.name))
		.map((agent) => {
			const model = agentModel({ agent, profile, models });
			const details = [
				`source: ${agent.source}`,
				model ? `model: ${model}` : "model: Pi default",
				agent.profile ? `profile: ${agent.profile}` : "profile: inherited/default",
				agent.tools?.length ? `tools: ${agent.tools.join(", ")}` : "tools: default child allowlist",
			].join("; ");
			return `- \`${agent.name}\` — ${agent.description} (${details})`;
		});

	return [
		"## Available guarded subagents",
		`Use the \`subagent\` tool to delegate. Its default \`agentScope\` is \`${scope}\`; the names below are exactly the names accepted in \`agent\`.`,
		...entries,
		"",
		"Invocation patterns:",
		'- One child: `subagent({ agent: "scout", task: "Map retry handling and report the relevant files." })`.',
		'- Parallel independent work: `subagent({ tasks: [{ agent: "worker", task: "…", writes: ["src/auth"] }, { agent: "reviewer", task: "…" }] })`.',
		'- Ordered work: `subagent({ chain: [{ agent: "scout", task: "…" }, { agent: "planner", task: "Plan from: {previous}" }] })`.',
		'- To include repository-defined agents, set `agentScope: "project"` or `"all"`; project agents require confirmation unless explicitly disabled by the caller.',
		"- Children are interactive tmux panes. Launches return immediately: do not poll or sleep. Child questions and final results arrive automatically. Use `subagent_message({ name, message })` to steer a running child or resume a completed child. To answer a question, use `subagent_message({ name, message, questionId })` with the notification's exact questionId; missing or stale IDs are rejected.",
	].join("\n");
}

/** Pi's model catalog entries, as returned by the model registry. */
export type CatalogModels = readonly Pick<Model<Api>, "provider" | "id">[];

/**
 * The agent's explicit model, its tier's model in the given profile, or
 * undefined for Pi's default. An explicit `provider/prefix*suffix` model
 * resolves to the catalog model with the highest numeric version in place of
 * `*`; ids with any other text there (such as `-healthcare` variants) never match.
 */
export function agentModel({
	agent,
	profile,
	models,
}: {
	agent: AgentConfig;
	profile: ModelProfile;
	models: CatalogModels;
}): string | undefined {
	if (agent.tier !== undefined) return profile[agent.tier];
	if (agent.model === undefined || !agent.model.includes("*")) return agent.model;
	return newestModel({ pattern: agent.model, models, source: agent.filePath });
}

function newestModel({ pattern, models, source }: { pattern: string; models: CatalogModels; source: string }): string {
	const separator = pattern.indexOf("/");
	const provider = pattern.slice(0, separator);
	const [prefix, suffix, ...extra] = pattern.slice(separator + 1).split("*");
	if (separator <= 0 || prefix === undefined || suffix === undefined || extra.length || provider.includes("*"))
		throw new Error(`${source}: model pattern "${pattern}" must be provider/id with exactly one * in the id`);
	const candidates = models.flatMap((model) => {
		if (model.provider !== provider || !model.id.startsWith(prefix) || !model.id.endsWith(suffix)) return [];
		const version = model.id.slice(prefix.length, model.id.length - suffix.length);
		return /^\d+(?:\.\d+)*$/.test(version) ? [{ id: model.id, version: version.split(".").map(Number) }] : [];
	});
	const newest = candidates.sort((left, right) => compareVersions({ left: right.version, right: left.version }))[0];
	if (!newest) throw new Error(`${source}: no ${provider} model in Pi's catalog matches "${pattern}"`);
	return `${provider}/${newest.id}`;
}

function compareVersions({ left, right }: { left: readonly number[]; right: readonly number[] }): number {
	for (let index = 0; index < Math.max(left.length, right.length); index++) {
		const difference = (left[index] ?? 0) - (right[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

const BUILTIN_AGENTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "agents");

function loadAgentsFromDir(dir: string, source: AgentSource): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!fs.existsSync(dir)) {
		return agents;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<Record<string, string>>(content);

		if (!frontmatter.name || !frontmatter.description) {
			continue;
		}

		const tools = frontmatter.tools
			?.split(",")
			.map((t: string) => t.trim())
			.filter(Boolean);

		if (frontmatter.model && frontmatter.tier) throw new Error(`${filePath}: set either model or tier, not both`);
		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: tools && tools.length > 0 ? tools : undefined,
			model: frontmatter.model,
			tier:
				frontmatter.tier === undefined ? undefined : parseSubagentTier({ value: frontmatter.tier, source: filePath }),
			profile: frontmatter.profile,
			systemPrompt: body,
			source,
			filePath,
		});
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	const includeUser = scope === "user" || scope === "all";
	const includeProject = scope === "project" || scope === "all";

	const agentMap = new Map<string, AgentConfig>();

	// Later sources override earlier ones by name.
	for (const agent of loadAgentsFromDir(BUILTIN_AGENTS_DIR, "builtin")) agentMap.set(agent.name, agent);
	if (includeUser) {
		for (const agent of loadAgentsFromDir(userDir, "user")) agentMap.set(agent.name, agent);
	}
	if (includeProject && projectAgentsDir) {
		for (const agent of loadAgentsFromDir(projectAgentsDir, "project")) agentMap.set(agent.name, agent);
	}

	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}
