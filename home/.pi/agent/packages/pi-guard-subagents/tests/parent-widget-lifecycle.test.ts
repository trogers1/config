import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { attachParentRegistry, stopParentRegistryWatchers } from "../extensions/index.ts";
import { addChild, ensureRegistry, updateChild } from "../extensions/interactive/registry.ts";
import { atomicJsonWrite, type ChildRecord } from "../extensions/interactive/types.ts";
import { makeTmpDir } from "./helpers.ts";

function wait({ milliseconds }: { readonly milliseconds: number }): Promise<void> {
	return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));
}

describe("parent subagent widget lifecycle", () => {
	it("never installs a parent widget and stops delivery after shutdown", async () => {
		const cwd = makeTmpDir("parent-widget-lifecycle-");
		const file = join(cwd, "registry.json");
		const sessionId = "parent-session";
		ensureRegistry(file, sessionId);
		const child = {
			name: "worker-1",
			attemptId: "attempt-1",
			loadoutDigest: "0".repeat(64),
			loadoutSnapshot: {
				version: 1,
				attemptId: "attempt-1",
				agent: "worker",
				profile: null,
				writes: null,
				toolAllowlist: ["ask_question"],
				guardExtensionPath: resolve("../pi-guard/extensions/guard.ts"),
				childRuntimePath: resolve("../pi-guard-subagents/extensions/interactive/child-runtime.ts"),
				backingExtensionPaths: [],
				backingExtensionDigests: [],
				providerExtensions: [],
				model: null,
				thinking: null,
				systemPromptMode: null,
				identity: null,
				cwd,
				agentDir: null,
				codingAgentDir: null,
				autoExit: true,
			},
			authorityPath: join(cwd, "authority.json"),
			sessionId: "child-session",
			paneId: null,
			startedAt: new Date().toISOString(),
			task: "wait",
			agent: "worker",
			loadoutPath: join(cwd, "loadout.json"),
			state: "active",
		} satisfies ChildRecord;
		writeFileSync(child.loadoutPath, "{}");
		addChild(file, child, sessionId);

		const setWidget = vi.fn();
		const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
		const watchers: Parameters<typeof attachParentRegistry>[0]["watchers"] = new Map();
		const context = {
			hasUI: true,
			cwd,
			sessionManager: { getSessionId: () => sessionId },
			ui: { notify: vi.fn(), setWidget },
		};
		const events = createEventBus();
		attachParentRegistry({
			file,
			ctx: { ...context, sessionManager: { getSessionId: () => "another-parent" } },
			events,
			sendMessage,
			watchers,
		});
		expect(watchers.size).toBe(0);
		attachParentRegistry({ file, ctx: context, events, sendMessage, watchers });
		attachParentRegistry({ file, ctx: context, events, sendMessage, watchers });
		expect(watchers.size).toBe(1);

		updateChild(file, child.name, { state: "waiting" });
		await wait({ milliseconds: 300 });
		expect(setWidget).not.toHaveBeenCalled();
		expect(sendMessage).not.toHaveBeenCalled();

		stopParentRegistryWatchers({ watchers });
		updateChild(file, child.name, { state: "active" });
		atomicJsonWrite(`${child.loadoutPath}.terminal.json`, {
			status: "completed",
			attemptId: child.attemptId,
			result: "must not be delivered after shutdown",
		});
		await wait({ milliseconds: 350 });

		expect(sendMessage).not.toHaveBeenCalled();
		expect(setWidget).not.toHaveBeenCalled();
	});

	it("tells the parent once each time a run becomes unusable", async () => {
		const cwd = makeTmpDir("unusable-run-");
		const file = join(cwd, "registry.json");
		const sessionId = "parent-session";
		const registry = ensureRegistry(file, sessionId);
		const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
		const watchers: Parameters<typeof attachParentRegistry>[0]["watchers"] = new Map();
		const ctx = {
			hasUI: false,
			cwd,
			sessionManager: { getSessionId: () => sessionId },
			ui: { notify: vi.fn() },
		};
		attachParentRegistry({ file, ctx, events: createEventBus(), sendMessage, watchers });
		try {
			for (const reports of [1, 2]) {
				atomicJsonWrite(file, { ...registry, children: "corrupt" });
				await wait({ milliseconds: 700 });
				expect(sendMessage).toHaveBeenCalledTimes(reports);
				expect(sendMessage.mock.lastCall?.[0].content).toContain(file);
				atomicJsonWrite(file, registry);
				await wait({ milliseconds: 350 });
			}
			expect(sendMessage).toHaveBeenCalledTimes(2);
		} finally {
			stopParentRegistryWatchers({ watchers });
		}
	});
});
