/**
 * Per-process model profile selection: the `--model-profile` startup flag, the
 * `/model-profile` command, and applying a profile's `main` model.
 * Subagent launches resolve their tier through the same active selection.
 */
import * as path from "node:path";
import {
	getAgentDir,
	parseArgs,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
	MODEL_PROFILES_FILE,
	MODEL_TIERS,
	getActiveSelection,
	prepareRepoProfile,
	readModelProfiles,
	requireProfile,
	resolveProfile,
	setActiveSelection,
	type ProfileSelection,
} from "./model-profiles.ts";

const MODEL_PROFILE_FLAG = "model-profile";
const STATUS_KEY = "model-profile";
const USAGE = "Usage: /model-profile [<name> | --save-repo <name>]";

/** A `--model` or `--provider` that Pi's own parser accepted takes precedence over the profile's main model. */
function explicitCliModel(): boolean {
	const args = parseArgs(process.argv.slice(2));
	return args.model !== undefined || args.provider !== undefined;
}

/** The requested profile; a supplied but blank flag is an error, not an absent one. */
function requestedProfile({ flag }: { flag: boolean | string | undefined }): string | undefined {
	if (flag === undefined) return undefined;
	if (typeof flag !== "string" || !flag.trim()) throw new Error(`--${MODEL_PROFILE_FLAG} needs a profile name`);
	return flag;
}

/**
 * Whether this session start should take the profile's main model. A fresh
 * session does; an opened one keeps what it recorded. Pi persists a session only
 * once it holds a conversation and restores its model under the same condition.
 */
function takesMainModel({ event, ctx }: { event: SessionStartEvent; ctx: ExtensionContext }): boolean {
	if (explicitCliModel()) return false;
	if (event.reason === "new") return true;
	return (
		event.reason === "startup" &&
		!ctx.sessionManager
			.getEntries()
			.some((entry) => entry.type === "message" && ["user", "assistant"].includes(entry.message.role))
	);
}

function describe({ selection }: { selection: ProfileSelection }): string {
	const tiers = MODEL_TIERS.map((tier) => `${tier}: ${selection.profile[tier]}`).join(", ");
	return `Model profile ${selection.name} (${selection.source}) — ${tiers}`;
}

export function registerModelProfiles({ pi }: { pi: ExtensionAPI }): void {
	pi.registerFlag(MODEL_PROFILE_FLAG, {
		type: "string",
		description: "Model profile for this Pi process (switchable with /model-profile)",
	});
	const file = () => path.join(getAgentDir(), MODEL_PROFILES_FILE);

	async function applyMain({ selection, ctx }: { selection: ProfileSelection; ctx: ExtensionContext }) {
		const main = selection.profile.main;
		const separator = main.indexOf("/");
		const model = ctx.modelRegistry.find(main.slice(0, separator), main.slice(separator + 1));
		if (!model) throw new Error(`Model profile ${selection.name}: main model ${main} is not available`);
		if (!(await pi.setModel(model)))
			throw new Error(`Model profile ${selection.name}: no credentials for main model ${main}`);
	}

	// Readiness belongs to this session's extension instance, which Pi rebuilds on
	// /new, resume, fork and reload; the preferred profile outlives it. Prompts and
	// switches are refused until this session's start applies the profile, and for
	// good once it has failed.
	let ready = false;
	let failure: string | undefined;
	// Set while /model-profile changes the model: Pi switches the live model before its
	// model_select handlers settle and runs other prompts meanwhile, so the gate stays
	// closed until the switch is activated or rolled back.
	let switching = false;

	type RuntimeState = { model: ExtensionContext["model"]; thinking: ReturnType<typeof pi.getThinkingLevel> };

	/** Put back `previous` after a failed switch, or close the session if that fails too. */
	async function restore({
		previous,
		reason,
		ctx,
	}: {
		previous: RuntimeState;
		reason: string;
		ctx: ExtensionContext;
	}): Promise<never> {
		const same =
			ctx.model?.provider === previous.model?.provider &&
			ctx.model?.id === previous.model?.id &&
			pi.getThinkingLevel() === previous.thinking;
		if (!same) {
			try {
				if (!previous.model || !(await pi.setModel(previous.model)))
					throw new Error("the previous model is not available");
				pi.setThinkingLevel(previous.thinking);
			} catch (error) {
				fail({ error: new Error(`${reason}; the previous model could not be restored (${String(error)})`), ctx });
			}
		}
		throw new Error(`${reason}; this session is unchanged`);
	}

	function activate({ selection, ctx }: { selection: ProfileSelection; ctx: ExtensionContext }) {
		setActiveSelection({ selection });
		ctx.ui.setStatus(STATUS_KEY, `models: ${selection.name}`);
	}

	function fail({ error, ctx }: { error: unknown; ctx: ExtensionContext }): never {
		ready = false;
		failure = error instanceof Error ? error.message : String(error);
		// Pi only reports extension errors; stop rather than run on unprofiled models.
		process.exitCode = 1;
		ctx.shutdown();
		throw error;
	}

	pi.on("session_start", async (event, ctx) => {
		ready = false;
		try {
			// Rebound for /new, resume, fork or reload: keep this process's choice.
			const selection =
				getActiveSelection() ??
				resolveProfile({
					file: file(),
					requested: requestedProfile({ flag: pi.getFlag(MODEL_PROFILE_FLAG) }),
					cwd: ctx.cwd,
				});
			if (takesMainModel({ event, ctx })) await applyMain({ selection, ctx });
			activate({ selection, ctx });
			ready = true;
		} catch (error) {
			fail({ error, ctx });
		}
	});

	// Shutdown is deferred and Pi continues past extension errors, so refuse every
	// prompt until this session's profile is fully applied. Extension commands run
	// before this hook; the command below checks the same state.
	pi.on("input", () => (ready && !switching ? { action: "continue" } : { action: "handled" }));

	pi.registerCommand("model-profile", {
		description: "Show or switch this Pi process's model profile; --save-repo sets the repository default",
		getArgumentCompletions: (prefix: string) => {
			const items = Object.keys(readModelProfiles({ file: file() }).profiles)
				.flatMap((name) => [name, `--save-repo ${name}`])
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			if (failure) throw new Error(`Model profile setup failed; restart Pi: ${failure}`);
			if (!ready) throw new Error("This session's model profile is not applied yet");
			const words = args.trim().split(/\s+/).filter(Boolean);
			if (!words.length) {
				const selection = getActiveSelection();
				if (!selection) throw new Error("No model profile is active in this Pi process");
				ctx.ui.notify(describe({ selection }), "info");
				return;
			}
			if (switching) throw new Error("A model profile switch is already in progress");
			const save = words[0] === "--save-repo";
			const [name, ...rest] = save ? words.slice(1) : words;
			if (!name || rest.length || name.startsWith("--")) throw new Error(USAGE);
			const profile = requireProfile({ profiles: readModelProfiles({ file: file() }), name });
			const selection: ProfileSelection = { name, source: "session", profile };
			// Check the destination before changing anything.
			const target = save ? prepareRepoProfile({ cwd: ctx.cwd, name }) : undefined;
			// A failed save restores this runtime state, so it must exist before switching.
			const previous = { model: ctx.model, thinking: pi.getThinkingLevel() };
			if (target && !previous.model)
				throw new Error("No current model to restore if saving fails; choose a model first");
			switching = true;
			try {
				let applied = false;
				try {
					await applyMain({ selection, ctx });
					applied = true;
					target?.publish();
				} catch (error) {
					// Nothing changes on failure: the selection was never replaced, and Pi may
					// have switched the model before failing, so restore the prior runtime state.
					const reason = applied
						? `Could not save the repository default to ${target?.file}: ${String(error)}`
						: String(error);
					await restore({ previous, reason, ctx });
				}
				activate({ selection, ctx });
			} finally {
				// A failed restore has already cleared `ready`, so the gate stays closed.
				switching = false;
			}
			ctx.ui.notify(
				`${describe({ selection })}${target ? `; saved as the repository default in ${target.file}` : ""}`,
				"info",
			);
		},
	});
}
