/** Record only the configured dev agent pane, never extra panes or subagents. */
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentActivityOutcome, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

const dev = join(homedir(), "bin", "dev");
const INBOX_POLL_MS = 1000;

// `dev _inbox path`: where this pane's messages arrive, or null when this
// pane isn't a dev session's tracked agent pane.
const InboxLocation = Type.Union([
	Type.Null(),
	Type.Object({ inbox: Type.String(), prefix: Type.String(), suffix: Type.String() }, { additionalProperties: false }),
]);
// `dev _agent-title pi`: the session name to set and a note for the user, either optional.
const AgentTitle = Type.Object(
	{ title: Type.Optional(Type.String()), message: Type.Optional(Type.String()) },
	{ additionalProperties: false },
);

function parseDevJson<T extends TSchema>({ schema, output, command }: { schema: T; output: string; command: string }): Static<T> {
	const value: unknown = JSON.parse(output);
	if (!Value.Check(schema, value)) throw new Error(`Unexpected output from dev ${command}: ${output}`);
	return value;
}

// Subagents run in their own panes of the same session but are never the
// tracked agent: they must not record conversations, take messages or rename
// the session. They still mark their own pane working (see markWorking).
function trackedPane({ ctx }: { ctx: ExtensionContext }): boolean {
	return ctx.mode === "tui" && Boolean(process.env.TMUX && process.env.TMUX_PANE) && (process.env.PI_SUBAGENT_DEPTH ?? "0") === "0";
}

function devOutput({ args, input }: { args: string[]; input?: string }): string {
	return execFileSync(dev, args, { encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
}

function markWorking({ ctx, action }: { ctx: ExtensionContext; action: "start" | "end" }): void {
	// Any Pi pane, subagents included, marks the session working while it runs:
	// the marker is per pane, so a subagent never clears its parent's.
	if (ctx.mode !== "tui" || !process.env.TMUX || !process.env.TMUX_PANE) return;
	// A status marker should never interrupt a turn if the pane has gone away.
	spawnSync(dev, ["_working", action, String(process.pid)], { stdio: "ignore", timeout: 500 });
}

function record({ ctx }: { ctx: ExtensionContext }): void {
	if (!trackedPane({ ctx })) return;
	const metadata = {
		agent: "pi",
		session_id: ctx.sessionManager.getSessionId(),
		transcript_path: ctx.sessionManager.getSessionFile() ?? null,
	};
	devOutput({ args: ["_record-agent", "pi"], input: JSON.stringify(metadata) });
}

// Pi invokes extension factories/handlers positionally by API contract.
export default function (pi: ExtensionAPI): void {
	let inboxTimer: ReturnType<typeof setInterval> | undefined;
	const stopInbox = () => {
		if (inboxTimer) clearInterval(inboxTimer);
		inboxTimer = undefined;
	};
	// Deliver messages from other dev sessions as labelled custom messages,
	// never as user messages, starting a turn when the agent is idle.
	const watchInbox = ({ ctx }: { ctx: ExtensionContext }) => {
		stopInbox();
		if (!trackedPane({ ctx })) return;
		const location = parseDevJson({ schema: InboxLocation, output: devOutput({ args: ["_inbox", "path"] }), command: "_inbox path" });
		if (location === null) return;
		const { inbox, prefix, suffix } = location;
		inboxTimer = setInterval(() => {
			let content: string;
			try {
				// Checking the directory first avoids starting dev every second.
				if (!readdirSync(inbox).some((name) => name.startsWith(prefix) && name.endsWith(suffix))) return;
				content = devOutput({ args: ["_inbox", "take"] });
			} catch (error) {
				stopInbox();
				ctx.ui.notify(`dev message delivery stopped: ${String(error)}`, "error");
				return;
			}
			if (!content) return;
			try {
				pi.sendMessage({ customType: "dev-message", content, display: true }, { triggerTurn: true, deliverAs: "steer" });
			} catch (error) {
				// The messages were already taken from the inbox; say what was lost.
				ctx.ui.notify(`dev message lost (${content.length} characters): ${String(error)}`, "error");
			}
		}, INBOX_POLL_MS);
		inboxTimer.unref(); // Never keep Pi alive just to poll.
	};
	// Keep the session name and the dev session name in sync: /name renames the
	// dev session, and a dev rename is picked up on the next start or prompt.
	const syncTitle = ({ ctx }: { ctx: ExtensionContext }) => {
		if (!trackedPane({ ctx })) return;
		const input = JSON.stringify({ session_id: ctx.sessionManager.getSessionId(), title: ctx.sessionManager.getSessionName() ?? null });
		const output = devOutput({ args: ["_agent-title", "pi"], input }).trim();
		if (!output) return;
		const { title, message } = parseDevJson({ schema: AgentTitle, output, command: "_agent-title pi" });
		if (message) ctx.ui.notify(message, "info");
		if (title) pi.setSessionName(title);
	};
	// session_start also fires after /new, /resume, /fork, /clone and /reload,
	// with the new context. Shutdown deliberately does NOT clear durable intent.
	// Each step runs even if an earlier one fails, and every failure is shown.
	pi.on("session_start", (_event, ctx) => {
		const steps = { record, watchInbox, syncTitle };
		for (const [name, step] of Object.entries(steps)) {
			try {
				step({ ctx });
			} catch (error) {
				ctx.ui.notify(`dev-session ${name} failed: ${String(error)}`, "error");
			}
		}
	});
	pi.on("session_info_changed", (_event, ctx) => syncTitle({ ctx }));
	pi.on("before_agent_start", (_event, ctx) => syncTitle({ ctx }));
	// Pi can retry or continue after agent_end. Publish only the outcome of
	// the final run. Escape may skip agent_before_settle entirely.
	let outcome: AgentActivityOutcome | undefined;
	let healthWarningShown = false;
	pi.on("agent_start", (_event, ctx) => {
		outcome = undefined;
		markWorking({ ctx, action: "start" });
	});
	pi.on("agent_before_settle", (event) => {
		outcome = event.outcome;
	});
	pi.on("agent_settled", (event, ctx) => {
		markWorking({ ctx, action: "end" });
		if (!trackedPane({ ctx })) return;
		const final = event.aborted ? "aborted" : outcome;
		if (!final) return; // No observed outcome: don't clear an earlier failure.
		const health = { completed: "clear", error: "error", aborted: "interrupted" } satisfies Record<AgentActivityOutcome, string>;
		const result = spawnSync(dev, ["_health", health[final]], { stdio: "ignore", timeout: 1500 });
		if (result.status !== 0 && !healthWarningShown) {
			ctx.ui.notify("dev: could not update agent health; check the installed dev version", "warning");
		}
		healthWarningShown = result.status !== 0;
	});
	pi.on("session_shutdown", (_event, ctx) => {
		stopInbox();
		markWorking({ ctx, action: "end" });
	});
}
