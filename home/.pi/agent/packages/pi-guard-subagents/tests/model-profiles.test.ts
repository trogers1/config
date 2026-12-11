import { execFileSync, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Type } from "typebox";
import { parseOrThrow } from "../extensions/interactive/types.ts";
import type { ModelProfile, ModelProfiles } from "../extensions/model-profiles.ts";
import { writeModelProfiles } from "./fixtures/model-profiles.ts";
import {
	DROP_TRANSIENT_COMMAND,
	TRANSIENT_BASE_URL_ENV,
	TRANSIENT_LATE_ENV,
	TRANSIENT_MODEL_ID,
	TRANSIENT_PROVIDER,
} from "./fixtures/transient-provider.ts";
import { MODEL_SELECT_DELAY_ENV } from "./fixtures/slow-model-select.ts";

// Real installed Pi with only this package's extension, against a loopback
// OpenAI-compatible provider: the request shows the session model and the
// system prompt's subagent catalog. The child environment is allowlisted and
// HOME is temporary, so no real provider credentials are reachable.
const RequestSchema = Type.Object({
	model: Type.String(),
	messages: Type.Array(Type.Object({ role: Type.String(), content: Type.Unknown() })),
});
type ProviderRequest = { model: string; system: string };
const PROVIDER = "local";
const FALLBACK_MODEL = "deterministic";
const REPO_PROFILE_FILE = "pi-model-profile";
const profile = ({ suffix, main = `main-${suffix}` }: { suffix: string; main?: string }): ModelProfile => ({
	main: `${PROVIDER}/${main}`,
	default: `${PROVIDER}/default-${suffix}`,
	fast: `${PROVIDER}/fast-${suffix}`,
	review: `${PROVIDER}/review-${suffix}`,
	opencode: `unused/${suffix}`,
});
const PROFILES = {
	default: "first",
	profiles: {
		first: profile({ suffix: "first" }),
		second: profile({ suffix: "second" }),
		// Its main model is not registered, while the fallback model works.
		broken: profile({ suffix: "broken", main: "unregistered" }),
	},
} satisfies ModelProfiles;
/** The request model id for a profile's `provider/model` main model. */
const modelId = ({ model }: { model: string }) => model.slice(model.indexOf("/") + 1);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function readBody({ request }: { request: IncomingMessage }): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function git({ args, cwd, env }: { args: string[]; cwd: string; env?: NodeJS.ProcessEnv }): string {
	return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
}

async function fixture() {
	const requests: ProviderRequest[] = [];
	const server: Server = createServer(async (request, response) => {
		const body = parseOrThrow(RequestSchema, await readBody({ request }), "local provider request");
		const system = body.messages.find((message) => message.role === "system")?.content;
		requests.push({ model: body.model, system: typeof system === "string" ? system : JSON.stringify(system) });
		response.writeHead(200, { "content-type": "text/event-stream" });
		const delta = { role: "assistant", content: "done" };
		response.write(
			`data: ${JSON.stringify({ id: "l", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: "stop" }] })}\n\n`,
		);
		response.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("local provider did not bind");
	const root = mkdtempSync(join(tmpdir(), "pi-model-profiles-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "repo");
	const agentDir = join(root, "agent-config");
	const home = join(root, "home");
	for (const directory of [repo, agentDir, home]) mkdirSync(directory);
	const baseEnv = {
		PATH: process.env.PATH,
		HOME: home,
		TMPDIR: tmpdir(),
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_STATE_HOME: join(home, ".state"),
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
	};
	git({ args: ["init", "-q"], cwd: repo, env: baseEnv });
	git({
		args: ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"],
		cwd: repo,
		env: baseEnv,
	});
	const baseUrl = `http://127.0.0.1:${address.port}/v1`;
	const commonDir = git({ args: ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd: repo });
	const registered = [
		FALLBACK_MODEL,
		...Object.values(PROFILES.profiles)
			.map(({ main }) => modelId({ model: main }))
			.filter((id) => id !== "unregistered"),
	];
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[PROVIDER]: {
					baseUrl,
					api: "openai-completions",
					apiKey: "local",
					models: registered.map((id) => ({ id })),
				},
			},
		}),
	);
	// Pi's own default is the fallback a fail-open selection would reach.
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: PROVIDER, defaultModel: FALLBACK_MODEL }),
	);
	writeModelProfiles({ agentDir, profiles: PROFILES });

	/** `before` lists extensions loaded ahead of this package, so their handlers run first. */
	function launch({
		args,
		cwd,
		env,
		before = [],
	}: {
		args: string[];
		cwd: string;
		env: Record<string, string | undefined>;
		before?: string[];
	}) {
		const extensions = [...before, join(process.cwd(), "extensions", "index.ts")].flatMap((file) => ["-e", file]);
		const child = spawn("pi", ["--no-extensions", ...extensions, ...args], {
			cwd,
			env: { ...baseEnv, ...env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stderr.on("data", (chunk) => (stderr += String(chunk)));
		const exit = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
			const timer = setTimeout(() => {
				child.kill();
				reject(new Error(`pi timed out: ${stderr}`));
			}, 20_000);
			child.once("error", reject);
			child.once("close", (code) => {
				clearTimeout(timer);
				resolve({ code, stdout, stderr });
			});
		});
		return { child, exit, output: () => stdout };
	}

	/** One print-mode process; each message runs in order in that process. */
	async function pi({
		args,
		cwd = repo,
		env = {},
		before: extensions,
	}: {
		args: string[];
		cwd?: string;
		env?: Record<string, string | undefined>;
		before?: string[];
	}) {
		const before = requests.length;
		const run = launch({ args: ["--print", ...args], cwd, env, before: extensions });
		// Print mode reads piped stdin before prompting; close it so the prompt runs.
		run.child.stdin.end();
		const { code, stderr } = await run.exit;
		return { code, stderr, requests: requests.slice(before) };
	}

	/** An RPC process driven one command at a time, each awaiting its response. */
	async function rpc({
		args,
		env = {},
		before,
	}: {
		args: string[];
		env?: Record<string, string | undefined>;
		before?: string[];
	}) {
		const run = launch({ args: ["--mode", "rpc", ...args], cwd: repo, env, before });
		// A command written after Pi shut itself down gets EPIPE; its missing response is the failure signal.
		run.child.stdin.on("error", () => undefined);
		let id = 0;
		/** Send a command and return its RPC response line. */
		async function send({ command }: { command: Record<string, unknown> }): Promise<string> {
			const tag = `c${++id}`;
			run.child.stdin.write(`${JSON.stringify({ ...command, id: tag })}\n`);
			const deadline = Date.now() + 15_000;
			for (;;) {
				const response = run
					.output()
					.split("\n")
					.find((line) => line.includes(`"id":"${tag}"`));
				if (response) return response;
				if (Date.now() > deadline) throw new Error(`no RPC response to ${String(command.type)}`);
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		}
		const count = ({ text }: { text: string }) => run.output().split(text).length - 1;
		/** Wait until the output shows `text` once more than `before`. */
		async function waitForOutput({ text, before }: { text: string; before: number }): Promise<void> {
			const deadline = Date.now() + 15_000;
			while (count({ text }) <= before) {
				if (Date.now() > deadline) throw new Error(`no RPC output ${text}`);
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		}
		/** Run an extension command; it settles once its status update appears. */
		async function command({ message, status }: { message: string; status: string }): Promise<void> {
			const before = count({ text: status });
			await send({ command: { type: "prompt", message } });
			await waitForOutput({ text: status, before });
		}
		/** Send a prompt and wait until its provider request is answered. */
		async function prompt({ message }: { message: string }): Promise<ProviderRequest> {
			const before = requests.length;
			const ended = count({ text: '"type":"agent_end"' });
			await send({ command: { type: "prompt", message } });
			await waitForOutput({ text: '"type":"agent_end"', before: ended });
			const deadline = Date.now() + 15_000;
			while (requests.length === before) {
				if (Date.now() > deadline) throw new Error("prompt did not reach the provider");
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			const request = requests[before];
			if (!request) throw new Error("missing provider request");
			return request;
		}
		cleanups.push(() => void run.child.kill());
		async function close() {
			run.child.stdin.end();
			return run.exit;
		}
		return { send, command, prompt, close, count, waitForOutput };
	}
	return { repo, root, commonDir, requests, pi, rpc, baseUrl };
}

/** The resolved model the catalog advertises for a builtin agent. */
function catalogModel({ request, agent }: { request: ProviderRequest | undefined; agent: string }): string | undefined {
	return request?.system.match(new RegExp(`\`${agent}\` — [^\\n]*?model: ([^;]+);`))?.[1];
}

describe("per-process model profiles", () => {
	it("selects a process's profile from its flag, then the repository default shared by worktrees, then the global default", async () => {
		const { repo, root, commonDir, pi } = await fixture();
		const { first, second } = PROFILES.profiles;

		const {
			requests: [global],
		} = await pi({ args: ["hello"] });
		expect(global?.model).toBe(modelId({ model: first.main }));
		expect(catalogModel({ request: global, agent: "reviewer" })).toBe(first.review);
		expect(catalogModel({ request: global, agent: "scout" })).toBe(first.fast);

		writeFileSync(join(commonDir, REPO_PROFILE_FILE), "second\n");
		const worktree = join(root, "worktree");
		git({ args: ["worktree", "add", "-q", "--detach", worktree], cwd: repo });
		for (const cwd of [repo, worktree]) {
			const {
				requests: [fromRepo],
			} = await pi({ args: ["hello"], cwd });
			expect(fromRepo?.model).toBe(modelId({ model: second.main }));
			expect(catalogModel({ request: fromRepo, agent: "reviewer" })).toBe(second.review);
		}

		const {
			requests: [flagged],
		} = await pi({ args: ["--model-profile", "first", "hello"] });
		expect(flagged?.model).toBe(modelId({ model: first.main }));
		expect(catalogModel({ request: flagged, agent: "worker" })).toBe(first.default);

		// An explicit --model keeps the session model; subagent tiers still follow the profile.
		const {
			requests: [explicit],
		} = await pi({ args: ["--model", `${PROVIDER}/${FALLBACK_MODEL}`, "hello"] });
		expect(explicit?.model).toBe(FALLBACK_MODEL);
		expect(catalogModel({ request: explicit, agent: "reviewer" })).toBe(second.review);

		// A message that merely reads like --model, after Pi's option terminator, is not an override.
		const {
			requests: [positional],
		} = await pi({ args: ["--", "--model"] });
		expect(positional?.model).toBe(modelId({ model: second.main }));

		// Git location variables do not redirect the repository default away from the session directory.
		const other = join(root, "other");
		mkdirSync(other);
		git({ args: ["init", "-q"], cwd: other });
		const {
			requests: [redirected],
		} = await pi({ args: ["hello"], env: { GIT_DIR: join(other, ".git"), GIT_COMMON_DIR: join(other, ".git") } });
		expect(redirected?.model).toBe(modelId({ model: second.main }));
	}, 120_000);

	it("switches this process's main model and tiers for later prompts, including /new, but keeps a resumed session's model", async () => {
		const { root, pi, rpc } = await fixture();
		const { first, second } = PROFILES.profiles;

		const {
			requests: [switched],
		} = await pi({ args: ["/model-profile second", "hello"] });
		expect(switched?.model).toBe(modelId({ model: second.main }));
		expect(catalogModel({ request: switched, agent: "reviewer" })).toBe(second.review);

		const { send, command, prompt, close } = await rpc({ args: ["--no-session"] });
		await command({ message: "/model-profile second", status: "models: second" });
		await send({ command: { type: "set_model", provider: PROVIDER, modelId: FALLBACK_MODEL } });
		await send({ command: { type: "new_session" } });
		const fresh = await prompt({ message: "hello" });
		expect(fresh.model).toBe(modelId({ model: second.main }));
		expect(catalogModel({ request: fresh, agent: "reviewer" })).toBe(second.review);
		await close();

		const file = join(root, "resumed.jsonl");
		const {
			requests: [recorded],
		} = await pi({ args: ["--session", file, "hello"] });
		expect(recorded?.model).toBe(modelId({ model: first.main }));
		const {
			requests: [resumed],
		} = await pi({ args: ["--model-profile", "second", "--session", file, "again"] });
		expect(resumed?.model).toBe(modelId({ model: first.main }));
		expect(catalogModel({ request: resumed, agent: "reviewer" })).toBe(second.review);
	}, 120_000);

	it("keeps a resumed or forked conversation on its recorded model when Pi could not restore it, and gives an empty fork the profile's main model", async () => {
		const { root, pi, rpc, baseUrl } = await fixture();
		const transient = join(process.cwd(), "tests", "fixtures", "transient-provider.ts");
		const file = join(root, "recorded.jsonl");
		const {
			requests: [recorded],
		} = await pi({
			args: ["-e", transient, "--model", `${TRANSIENT_PROVIDER}/${TRANSIENT_MODEL_ID}`, "--session", file, "hello"],
			env: { [TRANSIENT_BASE_URL_ENV]: baseUrl },
		});
		expect(recorded?.model).toBe(TRANSIENT_MODEL_ID);

		// Each runtime registers the provider only after Pi chose the session's model.
		const late = { before: [transient], env: { [TRANSIENT_BASE_URL_ENV]: baseUrl, [TRANSIENT_LATE_ENV]: "1" } };
		const {
			requests: [resumed],
		} = await pi({ ...late, args: ["--session", file, "again"] });
		expect(resumed?.model).toBe(TRANSIENT_MODEL_ID);

		const { send, prompt, close } = await rpc({ ...late, args: ["--session", file] });
		const ForkMessages = Type.Object({
			data: Type.Object({ messages: Type.Array(Type.Object({ entryId: Type.String(), text: Type.String() })) }),
		});
		const forkable = parseOrThrow(
			ForkMessages,
			JSON.parse(await send({ command: { type: "get_fork_messages" } })),
			"fork messages",
		).data.messages;
		const entry = ({ text }: { text: string }) => {
			const match = forkable.find((message) => message.text === text);
			if (!match) throw new Error(`no forkable message ${text}`);
			return match.entryId;
		};
		await send({ command: { type: "fork", entryId: entry({ text: "again" }) } });
		expect((await prompt({ message: "forked" })).model).toBe(TRANSIENT_MODEL_ID);
		await send({ command: { type: "fork", entryId: entry({ text: "hello" }) } });
		expect((await prompt({ message: "fresh" })).model).toBe(modelId({ model: PROFILES.profiles.first.main }));
		await close();
	}, 90_000);

	it("refuses prompts and overlapping switches while a profile switch is still applying", async () => {
		const { rpc, requests } = await fixture();
		const { second } = PROFILES.profiles;
		const delay = 2_000;
		const { send, prompt, close, count, waitForOutput } = await rpc({
			args: ["--no-session", "-e", join(process.cwd(), "tests", "fixtures", "slow-model-select.ts")],
			env: { [MODEL_SELECT_DELAY_ENV]: String(delay) },
		});
		const status = "models: second";
		const switched = count({ text: status });
		const before = requests.length;
		// Pi answers a command only once it finishes, so do not await the switch before the
		// overlapping commands: they arrive after Pi changed the live model but before the
		// profile is activated.
		const pending = send({ command: { type: "prompt", message: "/model-profile second" } });
		await new Promise((resolve) => setTimeout(resolve, delay / 4));
		await send({ command: { type: "prompt", message: "/model-profile first" } });
		await send({ command: { type: "prompt", message: "hello" } });
		await pending;
		await waitForOutput({ text: status, before: switched });
		expect(requests.slice(before)).toEqual([]);
		// The overlapping switch was refused, so the first one stands for later prompts.
		const after = await prompt({ message: "again" });
		expect(after.model).toBe(modelId({ model: second.main }));
		expect(catalogModel({ request: after, agent: "reviewer" })).toBe(second.review);
		await close();
	}, 60_000);

	it("/model-profile --save-repo records the repository default for later processes", async () => {
		const { repo, commonDir, pi } = await fixture();
		expect(await pi({ args: ["/model-profile --save-repo second"] })).toEqual({ code: 0, stderr: "", requests: [] });
		expect(readFileSync(join(commonDir, REPO_PROFILE_FILE), "utf8")).toBe("second\n");
		const {
			requests: [later],
		} = await pi({ args: ["hello"], cwd: repo });
		expect(later?.model).toBe(modelId({ model: PROFILES.profiles.second.main }));
	}, 60_000);

	it("leaves the session unchanged when the repository default cannot be saved", async () => {
		const { root, commonDir, pi } = await fixture();
		const { first } = PROFILES.profiles;
		const expectUnchanged = ({ request }: { request: ProviderRequest | undefined }) => {
			expect(request?.model).toBe(modelId({ model: first.main }));
			expect(catalogModel({ request, agent: "reviewer" })).toBe(first.review);
		};

		// Refused before switching: outside a repository.
		const outside = join(root, "outside");
		mkdirSync(outside);
		const unrepo = await pi({ args: ["/model-profile --save-repo second", "hello"], cwd: outside });
		expect(unrepo.stderr).toContain("not in a git repository");
		expectUnchanged({ request: unrepo.requests[0] });

		// Fails while publishing, after the main model switched: the prior model is restored.
		chmodSync(commonDir, 0o555);
		cleanups.push(() => chmodSync(commonDir, 0o755));
		const unwritable = await pi({ args: ["/model-profile --save-repo second", "hello"] });
		expect(unwritable.stderr).toContain("this session is unchanged");
		expectUnchanged({ request: unwritable.requests[0] });
	}, 90_000);

	it("refuses later prompts when a failed save cannot restore the previous model", async () => {
		const { commonDir, pi, baseUrl } = await fixture();
		chmodSync(commonDir, 0o555);
		cleanups.push(() => chmodSync(commonDir, 0o755));
		// The session starts on an extension provider that disappears before the save, so
		// rolling back to it fails while the profile's main model is still selected.
		const run = await pi({
			args: [
				"-e",
				join(process.cwd(), "tests", "fixtures", "transient-provider.ts"),
				"--model",
				`${TRANSIENT_PROVIDER}/${TRANSIENT_MODEL_ID}`,
				`/${DROP_TRANSIENT_COMMAND}`,
				"/model-profile --save-repo second",
				"hello",
			],
			env: { [TRANSIENT_BASE_URL_ENV]: baseUrl },
		});
		expect(run.code).not.toBe(0);
		expect(run.stderr).toContain("the previous model could not be restored");
		expect(run.requests).toEqual([]);
	}, 60_000);

	it("stops without sending any prompt when the profile cannot be fully applied", async () => {
		const { commonDir, pi, requests } = await fixture();
		// Only a missing repository default counts as none; another file type stops startup.
		mkdirSync(join(commonDir, REPO_PROFILE_FILE));
		const directory = await pi({ args: ["hello"] });
		expect(directory.code).not.toBe(0);
		expect(directory.stderr).toContain("expected a regular file");
		rmSync(join(commonDir, REPO_PROFILE_FILE), { recursive: true });
		for (const [args, diagnostic] of [
			[["--model-profile", "missing", "hello"], /Unknown model profile "missing"/],
			[["--model-profile", "constructor", "hello"], /Unknown model profile "constructor"/],
			[["--model-profile=", "hello"], /--model-profile needs a profile name/],
			// The fallback model works, so only a fail-closed gate stops these prompts.
			[["--model-profile", "broken", "hello", "again"], /main model local\/unregistered is not available/],
			// A queued valid switch cannot reopen a session whose startup failed.
			[["--model-profile", "broken", "/model-profile first", "hello"], /Model profile setup failed; restart Pi/],
		] as const) {
			const { code, stderr } = await pi({ args: [...args] });
			expect(code).not.toBe(0);
			expect(stderr).toMatch(diagnostic);
		}
		expect(requests).toEqual([]);
	}, 90_000);

	it("refuses prompts after /new when the profile's main model cannot be applied to the new session", async () => {
		const { root, pi, rpc, requests } = await fixture();
		// A resumed transcript keeps its recorded model, so /new is the first place the broken main applies.
		const file = join(root, "recorded.jsonl");
		expect((await pi({ args: ["--session", file, "hello"] })).requests).toHaveLength(1);
		const before = requests.length;
		const { send, close } = await rpc({ args: ["--model-profile", "broken", "--session", file] });
		await send({ command: { type: "new_session" } });
		// Pi may already be shutting down; either way the prompt must not reach the provider.
		await send({ command: { type: "prompt", message: "hello" } }).catch(() => undefined);
		const { stdout, stderr } = await close();
		expect(stdout + stderr).toContain("main model local/unregistered is not available");
		expect(requests.slice(before)).toEqual([]);
	}, 60_000);
});
