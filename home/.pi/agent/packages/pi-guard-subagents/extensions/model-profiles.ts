/**
 * Named model profiles: which model each agent tier uses.
 *
 * Pi reads model-profiles.json from its agent directory (setup links it to this
 * repository's home/.agents). Each Pi process selects one profile, in order:
 *   1. `--model-profile <name>` at startup, or `/model-profile <name>` later;
 *   2. the repository default in `<git common dir>/pi-model-profile`, shared by
 *      every worktree and never tracked;
 *   3. the configuration's `default`.
 *
 * A selection snapshots its profile's models, so configuration edits take effect
 * at the next startup or `/model-profile` selection, never midway through a turn.
 *
 * Dependency-free and limited to erasable TypeScript so that
 * scripts/generate-agent-config.mjs can import it directly with Node.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** Tiers a profile maps. `main` is the Pi session model; the rest select subagent models. */
export const MODEL_TIERS = ["main", "default", "fast", "review"] as const;
type ModelTier = (typeof MODEL_TIERS)[number];
/** @public Also imported by scripts/generate-agent-config.mjs. */
export const SUBAGENT_TIERS = MODEL_TIERS.filter((tier): tier is Exclude<ModelTier, "main"> => tier !== "main");
export type SubagentTier = (typeof SUBAGENT_TIERS)[number];
/** Tool-specific models that have no per-process selection; generated from the default profile. */
const GLOBAL_FIELDS = ["opencode"] as const;

/** Every field a profile defines, in one canonical order. */
const PROFILE_FIELDS = [...MODEL_TIERS, ...GLOBAL_FIELDS] as const;

export type ModelProfile = Record<(typeof PROFILE_FIELDS)[number], string>;
export type ModelProfiles = { default: string; profiles: Record<string, ModelProfile> };
type ProfileSource = "flag" | "session" | "repo" | "global";
export type ProfileSelection = { name: string; source: ProfileSource; profile: ModelProfile };

/** @public Also imported by scripts/generate-agent-config.mjs. */
export const MODEL_PROFILES_FILE = "model-profiles.json";
const PROFILE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_PROFILE_FILE = "pi-model-profile";
const GIT_TIMEOUT_MS = 10_000;

/** The value as a plain record, or undefined when it is not one. */
function asRecord({ value }: { value: unknown }): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return Object.fromEntries(Object.entries(value));
}

function isMissing({ error }: { error: unknown }): boolean {
	return asRecord({ value: error })?.code === "ENOENT";
}

function parseModelProfiles({ text, source }: { text: string; source: string }): ModelProfiles {
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(text);
	} catch (error) {
		throw new Error(`${source}: invalid JSON (${String(error)})`);
	}
	const value = asRecord({ value: parsedJson });
	if (!value) throw new Error(`${source}: expected an object`);
	const extra = Object.keys(value).filter((key) => !["$comment", "default", "profiles"].includes(key));
	if (extra.length) throw new Error(`${source}: unknown keys ${extra.join(", ")}`);
	const fallback = value.default;
	const profiles = asRecord({ value: value.profiles });
	if (!profiles || !Object.keys(profiles).length) throw new Error(`${source}: "profiles" must be a non-empty object`);
	const fields: readonly string[] = PROFILE_FIELDS;
	const parsed: Record<string, ModelProfile> = {};
	for (const [name, entry] of Object.entries(profiles)) {
		if (!PROFILE_NAME.test(name)) throw new Error(`${source}: invalid profile name ${JSON.stringify(name)}`);
		const profile = asRecord({ value: entry });
		if (!profile) throw new Error(`${source}: profile ${name} must be an object`);
		const keys = Object.keys(profile);
		const missing = fields.filter((field) => !keys.includes(field));
		const unknown = keys.filter((key) => !fields.includes(key));
		if (missing.length || unknown.length)
			throw new Error(
				`${source}: profile ${name} must define exactly ${fields.join(", ")}` +
					(missing.length ? `; missing ${missing.join(", ")}` : "") +
					(unknown.length ? `; unknown ${unknown.join(", ")}` : ""),
			);
		const model = ({ field }: { field: string }): string => {
			const id = profile[field];
			if (typeof id !== "string" || !/^\S+$/.test(id))
				throw new Error(`${source}: profile ${name} ${field} must be a model id without whitespace`);
			return id;
		};
		// Every PROFILE_FIELDS entry was just checked to be a model id.
		const models = Object.fromEntries(PROFILE_FIELDS.map((field) => [field, model({ field })])) as ModelProfile;
		if (!/^[^/]+\/[^/]+/.test(models.main)) throw new Error(`${source}: profile ${name} main must be provider/model`);
		parsed[name] = models;
	}
	if (typeof fallback !== "string" || !Object.hasOwn(parsed, fallback))
		throw new Error(`${source}: "default" must name one of ${Object.keys(parsed).join(", ")}`);
	return { default: fallback, profiles: parsed };
}

export function readModelProfiles({ file }: { file: string }): ModelProfiles {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		throw new Error(`Cannot read model profiles at ${file}; run setup to link it (${String(error)})`);
	}
	return parseModelProfiles({ text, source: file });
}

/** Only profiles the configuration declares; inherited object properties are never names. */
export function requireProfile({ profiles, name }: { profiles: ModelProfiles; name: string }): ModelProfile {
	const profile = Object.hasOwn(profiles.profiles, name) ? profiles.profiles[name] : undefined;
	if (!profile)
		throw new Error(
			`Unknown model profile ${JSON.stringify(name)}; expected one of ${Object.keys(profiles.profiles).join(", ")}`,
		);
	return profile;
}

/** Narrow agent frontmatter to a subagent tier, naming the file on mismatch. */
export function parseSubagentTier({ value, source }: { value: string; source: string }): SubagentTier {
	const tier = SUBAGENT_TIERS.find((candidate) => candidate === value);
	if (!tier) throw new Error(`${source}: tier must be one of ${SUBAGENT_TIERS.join(", ")}`);
	return tier;
}

/**
 * The repository default file, or undefined outside a git repository. Git runs
 * without inherited GIT_* variables, so only the session directory decides the repository.
 */
function repoProfileFile({ cwd }: { cwd: string }): string | undefined {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	let commonDir: string;
	try {
		commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			cwd,
			env: { ...env, LC_ALL: "C" },
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: GIT_TIMEOUT_MS,
		}).trim();
	} catch (error) {
		const failure = asRecord({ value: error });
		const stderr = String(failure?.stderr ?? "");
		if (failure?.status === 128 && /^fatal: not a git repository/m.test(stderr)) return undefined;
		throw new Error(`Cannot locate the git common directory for ${cwd}: ${String(error)}`);
	}
	return path.join(commonDir, REPO_PROFILE_FILE);
}

/** The repository default file's state; only a missing file counts as no default. */
function repoProfileState({ file }: { file: string }): "absent" | "file" {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(file);
	} catch (error) {
		if (isMissing({ error })) return "absent";
		throw error;
	}
	if (!stat.isFile()) throw new Error(`${file}: expected a regular file holding a model profile name`);
	return "file";
}

function readRepoProfile({ profiles, cwd }: { profiles: ModelProfiles; cwd: string }): string | undefined {
	const file = repoProfileFile({ cwd });
	if (!file || repoProfileState({ file }) === "absent") return undefined;
	const name = fs.readFileSync(file, "utf8").trim();
	try {
		requireProfile({ profiles, name });
	} catch (error) {
		throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return name;
}

/**
 * Validate where a repository default would go before anything changes, and
 * return the function that publishes it atomically there.
 */
export function prepareRepoProfile({ cwd, name }: { cwd: string; name: string }): {
	file: string;
	publish: () => void;
} {
	const file = repoProfileFile({ cwd });
	if (!file) throw new Error(`${cwd} is not in a git repository; a repository default needs one`);
	repoProfileState({ file });
	return {
		file,
		publish: () => {
			// Readers in other worktrees see the old or the new name, never a partial file.
			const staged = `${file}.${randomUUID()}.tmp`;
			try {
				fs.writeFileSync(staged, `${name}\n`, { flag: "wx" });
				fs.renameSync(staged, file);
			} catch (error) {
				fs.rmSync(staged, { force: true });
				throw error;
			}
		},
	};
}

export function resolveProfile({
	file,
	requested,
	cwd,
}: {
	file: string;
	requested: string | undefined;
	cwd: string;
}): ProfileSelection {
	const profiles = readModelProfiles({ file });
	if (requested !== undefined)
		return { name: requested, source: "flag", profile: requireProfile({ profiles, name: requested }) };
	const repo = readRepoProfile({ profiles, cwd });
	const name = repo ?? profiles.default;
	return { name, source: repo ? "repo" : "global", profile: requireProfile({ profiles, name }) };
}

// Per-process selection. Pi rebuilds extension instances on /new, resume and
// fork, so module state would reset; globalThis lives as long as the process
// and, unlike environment variables, is never inherited by child processes.
declare global {
	var __piGuardSubagentsModelProfile: ProfileSelection | undefined;
}

/** Set only after the selection is fully applied; prompts are refused until then. */
export function getActiveSelection(): ProfileSelection | undefined {
	return globalThis.__piGuardSubagentsModelProfile;
}

export function setActiveSelection({ selection }: { selection: ProfileSelection }): void {
	globalThis.__piGuardSubagentsModelProfile = selection;
}

/** The active selection's models; one snapshot serves a whole catalog render or launch batch. */
export function requireActiveProfile(): ModelProfile {
	const selection = getActiveSelection();
	if (!selection) throw new Error("No model profile is active in this Pi process");
	return selection.profile;
}
