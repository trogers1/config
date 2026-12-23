import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { Type } from "typebox";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CLAUDE_BRIDGE_PROVIDER } from "../../pi-guard-subagents/extensions/interactive/provider-extensions.ts";
import { DeliverySchema, PayloadSchema } from "../extensions/transcript.ts";
import { parseJson, parseOrThrow } from "../extensions/validation.ts";
import {
  HISTORY_USAGE,
  IN_FLIGHT_TEXT,
  PROMPT,
  RESPONSE_TEXT,
  SERIALIZED_WRITE_ARGS,
  SDK_USAGE,
  THINKING_SIGNATURE,
  THINKING_TEXT,
  WRITE_ARGS,
  READ_DEFINITION,
  WRITE_DEFINITION,
} from "./contract.ts";
import {
  configureFake,
  FAKE_PROJECT,
  INTERRUPT_FAILURE,
  nativeSessionTurns,
  observations,
  PAYLOAD_SECRETS,
  type Observation,
  type Scenario,
} from "./fixtures/fake-sdk.ts";
import {
  createSessionRoot,
  createTestSession,
  lastAssistant,
  sessionLayout,
  toolGate,
} from "./fixtures/session.ts";
import {
  ABANDONED_RESPONSE_NOT_STREAMED,
  CHECKPOINT_ENTRY,
  CHECKPOINT_SOURCE,
  checkpointEntries,
  CheckpointSchema,
  STEERING_NOT_TAKEN,
  type Checkpoint,
} from "../extensions/provider.ts";
import {
  checkLatestClaudeSession,
  NATIVE_SESSION_CHECK_FAILED,
  UNKNOWN_TOOL_OUTCOME_TEXT,
} from "../extensions/reconstruction/index.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", async () => ({
  query: (await import("./fixtures/fake-sdk.ts")).fakeQuery,
}));

let active: Awaited<ReturnType<typeof createTestSession>> | undefined;
afterEach(() => {
  active?.dispose();
  active = undefined;
});
async function setup({
  scenario = "text",
  ...options
}: { scenario?: Scenario } & Parameters<typeof createTestSession>[0] = {}) {
  configureFake({ next: scenario });
  active = await createTestSession(options);
  return active;
}
function successful({ run }: { run: Awaited<ReturnType<typeof createTestSession>> }) {
  expect(lastAssistant(run).stopReason, lastAssistant(run).errorMessage).toBe("stop");
  expect(run.session.getLastAssistantText()).toBe(RESPONSE_TEXT);
}

for (const scenario of [
  "completed-empty-restart",
  "completed-thinking-restart",
  "completed-text-restart",
] satisfies Scenario[]) {
  test(`${scenario} preserves complete SDK responses and usage through one public Pi turn`, async () => {
    const run = await setup({ scenario });
    await run.session.prompt(PROMPT);
    const message = lastAssistant(run);
    expect(message.stopReason, message.errorMessage).toBe("stop");
    const texts = message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text);
    expect(texts.at(-1)).toBe(RESPONSE_TEXT);
    if (scenario === "completed-text-restart")
      expect(texts).toEqual([IN_FLIGHT_TEXT, RESPONSE_TEXT]);
    if (scenario === "completed-thinking-restart")
      expect(message.content).toContainEqual({
        type: "thinking",
        thinking: THINKING_TEXT,
        thinkingSignature: THINKING_SIGNATURE,
      });
    expect(message.usage).toMatchObject({
      input: SDK_USAGE.input_tokens * 2,
      output: SDK_USAGE.output_tokens * 2,
      cacheRead: SDK_USAGE.cache_read_input_tokens * 2,
      cacheWrite: SDK_USAGE.cache_creation_input_tokens * 2,
    });
    configureFake({ next: "text", reset: false });
    await run.session.prompt("continue after completed SDK response sequence");
    successful({ run });
    expect(observations[1]?.options.resume).toBe(observations[0]?.sessionId);
  });
}

test("an SDK response restart before message_stop still fails closed", async () => {
  const run = await setup({ scenario: "unfinished-restart" });
  await run.session.prompt(PROMPT);
  expect(lastAssistant(run).stopReason).toBe("error");
  expect(lastAssistant(run).errorMessage).toBe(
    "pi-claude: SDK restarted an unfinished assistant response",
  );
  expect(observations[0]?.closed).toBe(true);
});

// The fake replays the event sequence captured from SDK 0.3.341 when a stalled
// stream is abandoned; a real system suspend cannot be induced in a test run.
test("a response the SDK abandons and re-streams leaves no unreplayable thinking across compaction", async () => {
  const run = await setup({
    settings: { compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 256 } },
  });
  await run.session.prompt("first completed turn to summarize");
  configureFake({ next: "abandoned-streamed-retry", reset: false });
  await run.session.prompt(PROMPT);
  const message = lastAssistant(run);
  expect(message.stopReason, message.errorMessage).toBe("stop");
  expect(message.content).toEqual([
    { type: "thinking", thinking: THINKING_TEXT, thinkingSignature: THINKING_SIGNATURE },
    { type: "text", text: RESPONSE_TEXT },
  ]);
  // Both requests reached the API, so both count toward input usage.
  expect(message.usage.input).toBe(SDK_USAGE.input_tokens * 2);
  configureFake({ next: "text", reset: false, then: ["text", "text"] });
  await run.session.compact();
  configureFake({ next: "text", reset: false });
  await run.session.prompt("continue after compaction keeps the retried response");
  successful({ run });
  expect(JSON.stringify(observations.at(-1)?.resumedRecords)).toContain(THINKING_SIGNATURE);
});

test("a response the SDK abandons inside a tool call keeps its confirmed blocks and continues across compaction", async () => {
  const run = await setup({
    settings: { compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 256 } },
  });
  await run.session.prompt("first completed turn to summarize");
  configureFake({ next: "abandoned-tool-continuation", reset: false });
  await run.session.prompt(PROMPT);
  const message = lastAssistant(run);
  expect(message.stopReason, message.errorMessage).toBe("stop");
  expect(message.content).toEqual([
    { type: "text", text: IN_FLIGHT_TEXT },
    { type: "text", text: RESPONSE_TEXT },
  ]);
  expect(existsSync(join(run.cwd, WRITE_ARGS.path))).toBe(false);
  configureFake({ next: "text", reset: false, then: ["text", "text"] });
  await run.session.compact();
  configureFake({ next: "text", reset: false });
  await run.session.prompt("continue after compaction keeps the continued response");
  successful({ run });
  expect(JSON.stringify(observations.at(-1)?.resumedRecords)).toContain(IN_FLIGHT_TEXT);
});

test("a response the SDK abandons and retries without streaming fails without poisoning the session", async () => {
  const run = await setup({ scenario: "abandoned-unstreamed-retry" });
  await run.session.prompt(PROMPT);
  const failed = lastAssistant(run);
  expect(failed.stopReason).toBe("error");
  expect(failed.errorMessage).toBe(ABANDONED_RESPONSE_NOT_STREAMED);
  expect(failed.content).toEqual([]);
  configureFake({ next: "text", reset: false });
  await run.session.prompt("recover after the abandoned response");
  successful({ run });
});

// SDK dispatch can be serial even though the model produced one multi-tool message.
test("a serialized MCP client receives sibling A's Pi result before it dispatches sibling B", async () => {
  const run = await setup({ scenario: "serialized" });
  await run.session.prompt(PROMPT);
  successful({ run });
  expect(observations).toHaveLength(1);
  expect(observations[0]?.results).toHaveLength(2);
  expect(observations[0]?.results.every((entry) => !entry.result.isError)).toBe(true);
  expect(readFileSync(join(run.cwd, WRITE_ARGS.path), "utf8")).toBe(WRITE_ARGS.content);
  expect(readFileSync(join(run.cwd, SERIALIZED_WRITE_ARGS.path), "utf8")).toBe(WRITE_ARGS.content);
});

for (const failure of ["eof", "throw", "auth"] satisfies Scenario[]) {
  test(`${failure} does not poison the next prompt in the same public Pi session`, async () => {
    const run = await setup({ scenario: failure });
    await run.session.prompt(PROMPT);
    expect(lastAssistant(run).stopReason).toBe("error");
    expect(observations[0]?.closed).toBe(true);
    configureFake({ next: "text", reset: false });
    await run.session.prompt("recover after the failed attempt");
    successful({ run });
    expect(observations).toHaveLength(2);
    const recovered = JSON.stringify(observations[1]?.resumedRecords);
    expect(recovered).toContain(PROMPT);
    if (failure === "eof") expect(recovered).toContain(RESPONSE_TEXT);
    expect(
      run.session.messages.some(
        (message) => message.role === "assistant" && message.stopReason === "error",
      ),
    ).toBe(true);
  });
}

async function raceToBoundary({
  run,
  pending,
  entered,
}: {
  run: Awaited<ReturnType<typeof createTestSession>>;
  pending: Promise<void>;
  entered: Promise<void>;
}) {
  await Promise.race([
    entered,
    pending.then(() => {
      throw new Error(`Run ended before cancellation boundary: ${lastAssistant(run).errorMessage}`);
    }),
  ]);
}
async function resumeAfterAbort({
  run,
  prompt,
}: {
  run: Awaited<ReturnType<typeof createTestSession>>;
  prompt: string;
}) {
  configureFake({ next: "text", reset: false });
  await run.session.prompt(prompt);
  successful({ run });
  expect(observations).toHaveLength(2);
  return JSON.stringify(observations[1]?.resumedRecords);
}

for (const duringTools of [false, true]) {
  test(`abort ${duringTools ? "inside guarded tools" : "during output"} permits the next successful same-session prompt`, async () => {
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let blockOnce = duringTools;
    const run = await setup({
      scenario: duringTools ? "parked" : "cancel",
      extensions: [
        (pi) => {
          pi.on("tool_call", async () => {
            if (blockOnce) {
              blockOnce = false;
              entered.resolve();
              await released.promise;
            }
          });
        },
      ],
    });
    if (!duringTools)
      run.session.subscribe((event) => {
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
          entered.resolve();
      });
    const pending = run.session.prompt(PROMPT);
    await raceToBoundary({ run, pending, entered: entered.promise });
    const aborted = run.session.abort();
    try {
      // A parked MCP query must close even while the real Pi tool hook is
      // still pending; waiting until the tool is released would miss a leak.
      await vi.waitFor(() => expect(observations[0]?.closed).toBe(true), { timeout: 2_000 });
    } finally {
      released.resolve();
    }
    await aborted;
    await pending;
    expect(observations[0]?.closed).toBe(true);
    expect(observations[0]?.liveCancelledReplies).toBe(0);
    const completedResults = run.session.messages.filter(
      (message) => message.role === "toolResult",
    );
    const recovered = await resumeAfterAbort({ run, prompt: "continue after cancellation" });
    expect(recovered).toContain(PROMPT);
    if (duringTools) {
      expect(completedResults.length).toBeGreaterThan(0);
      for (const completed of completedResults) expect(recovered).toContain(completed.toolCallId);
    } else expect(recovered).toContain(IN_FLIGHT_TEXT);
  });
}

test("abort during thinking drops only the unsigned fragment so the next same-session prompt succeeds", async () => {
  const notify = vi.fn();
  const run = await setup({
    scenario: "cancel-thinking",
    extensions: [
      (pi) => {
        pi.on("session_start", (_event, ctx) => {
          vi.spyOn(ctx.ui, "notify").mockImplementation(notify);
        });
      },
    ],
  });
  try {
    const entered = Promise.withResolvers<void>();
    run.session.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_delta")
        entered.resolve();
    });
    const pending = run.session.prompt(PROMPT);
    await raceToBoundary({ run, pending, entered: entered.promise });
    await run.session.abort();
    await pending;
    const interrupted = lastAssistant(run);
    expect(interrupted.stopReason).toBe("aborted");
    expect(interrupted.content).toEqual([
      { type: "thinking", thinking: IN_FLIGHT_TEXT, thinkingSignature: "" },
    ]);
    const recovered = await resumeAfterAbort({
      run,
      prompt: "continue after thinking cancellation",
    });
    expect(recovered).toContain(PROMPT);
    expect(recovered).not.toContain(IN_FLIGHT_TEXT);
    expect(notify).toHaveBeenCalledWith(
      expect.stringMatching(/excluded-empty-attempt.*excluded incomplete thinking: 1/),
      "warning",
    );
    expect(JSON.stringify(notify.mock.calls)).not.toContain(IN_FLIGHT_TEXT);
    // Pi's own transcript keeps the interrupted fragment; only the outbound draft omits it.
    expect(run.session.messages).toContainEqual(interrupted);
    await run.session.prompt("a later prompt still replays cleanly");
    successful({ run });
  } finally {
    vi.restoreAllMocks();
  }
});

const STEERING = "Continue the review with the updated instructions.";
/** A one-pixel PNG. The provider folds only text steering into a running turn. */
const STEERING_IMAGE = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
} satisfies ImageContent;
/** The shared tool gate with this file's prompt and steering; the fake answers
 * the steered batch with `next`. */
function steeringGate() {
  const gate = toolGate();
  return {
    extension: gate.extension,
    steer({
      run,
      prompt = PROMPT,
      steering = [{ text: STEERING }],
      next = "text",
      whileRunning,
    }: {
      run: Awaited<ReturnType<typeof createTestSession>>;
      prompt?: string;
      steering?: { text: string; images?: ImageContent[] }[];
      next?: Scenario;
      whileRunning?: () => Promise<void>;
    }) {
      return gate.steer({
        session: run.session,
        prompt,
        steering,
        beforeSteer: () => configureFake({ next, reset: false }),
        whileRunning,
      });
    },
  };
}
const OutboundSchema = Type.Union([PayloadSchema, DeliverySchema]);
/** A payload hook's view of the request: the complete payload or a tool delivery. */
function outbound({ payload }: { payload: unknown }) {
  return parseOrThrow({
    value: payload,
    schema: OutboundSchema,
    source: "public outbound payload",
  });
}

test("steering during a guarded tool joins the running Claude turn, which the next prompt resumes", async () => {
  const gate = steeringGate();
  const run = await setup({ scenario: "parked", extensions: [gate.extension] });
  await gate.steer({ run });
  successful({ run });
  expect(readFileSync(join(run.cwd, WRITE_ARGS.path), "utf8")).toBe(WRITE_ARGS.content);
  expect(observations).toHaveLength(1);
  const [turn] = observations;
  expect(turn?.interrupted).toBe(false);
  expect(turn?.inputs).toHaveLength(2);
  expect(turn?.inputs[1]).toMatchObject({
    priority: "next",
    uuid: expect.any(String),
    client_composed: true,
    message: { role: "user", content: [{ type: "text", text: STEERING }] },
  });
  // Steering reaches Claude's queue before the tool result releases its next request.
  expect(turn?.inputsAtDelivery).toBe(2);
  await run.session.prompt("Continue after the steered run.");
  successful({ run });
  expect(observations).toHaveLength(2);
  expect(observations[1]?.options.resume).toBe(turn?.sessionId);
  expect(observations[1]?.resumedRecords).toEqual([]);
});

test("several steering messages queued during one tool batch all join the running turn", async () => {
  const gate = steeringGate();
  const run = await setup({
    scenario: "parked",
    extensions: [gate.extension],
    settings: { steeringMode: "all" },
  });
  const steering = [{ text: STEERING }, { text: "Also keep the summary short." }];
  await gate.steer({ run, steering });
  successful({ run });
  expect(observations).toHaveLength(1);
  const sent = observations[0]?.inputs.slice(1) ?? [];
  expect(sent.map((input) => input.message.content)).toEqual(
    steering.map(({ text }) => [{ type: "text", text }]),
  );
  expect(new Set(sent.map((input) => input.uuid)).size).toBe(steering.length);
});

test("steering whose delivery rewrites the instructions rebuilds with the last steering as its prompt", async () => {
  const gate = steeringGate();
  const run = await setup({
    scenario: "parked",
    extensions: [
      gate.extension,
      (pi) => {
        pi.on("before_provider_request", (event) => {
          const payload = outbound({ payload: event.payload });
          if (!("kind" in payload)) return;
          return { ...payload, systemPrompt: `${payload.systemPrompt}\nSteered.` };
        });
      },
    ],
    settings: { steeringMode: "all" },
  });
  const earlier = "Check the earlier file first.";
  await gate.steer({ run, steering: [{ text: earlier }, { text: STEERING }] });
  successful({ run });
  expect(observations).toHaveLength(2);
  expect(observations[0]?.interrupted).toBe(true);
  expect(observations[0]?.liveCancelledReplies).toBe(0);
  const rebuilt = observations[1];
  expect(rebuilt?.inputs).toHaveLength(1);
  expect(JSON.stringify(rebuilt?.inputs[0]?.message)).toContain(STEERING);
  const records = JSON.stringify(rebuilt?.resumedRecords);
  expect(records).toContain(PROMPT);
  expect(records).toContain(WRITE_ARGS.content);
  expect(records).toContain(earlier);
  expect(records).not.toContain(STEERING);
});

test("lifecycle frames for commands Claude CLI enqueued itself do not disturb a steered turn", async () => {
  const gate = steeringGate();
  const run = await setup({ scenario: "foreign-lifecycle", extensions: [gate.extension] });
  await gate.steer({ run });
  successful({ run });
  expect(observations).toHaveLength(1);
  expect(observations[0]?.inputs).toHaveLength(2);
});

for (const [scenario, cause] of [
  ["unfolded-steering", "1 never taken into the turn"],
  ["steering-ignored-result", "1 never taken into the turn"],
  ["refused-steering", "Claude CLI reported 1 refused"],
] satisfies [Scenario, string][]) {
  test(`steering Claude does not take into its turn (${scenario}) fails the run with the cause, and the next prompt rebuilds with it`, async () => {
    const gate = steeringGate();
    const run = await setup({ scenario, extensions: [gate.extension] });
    await gate.steer({ run });
    expect(lastAssistant(run).stopReason).toBe("error");
    expect(lastAssistant(run).errorMessage).toContain(STEERING_NOT_TAKEN);
    expect(lastAssistant(run).errorMessage).toContain(cause);
    await run.session.prompt("Continue after the lost steering.");
    successful({ run });
    expect(observations).toHaveLength(2);
    expect(isAbsolute(observations[1]?.options.resume ?? "")).toBe(true);
    expect(JSON.stringify(observations[1]?.resumedRecords)).toContain(STEERING);
  });
}

test("aborting while steering waits to be sent closes the query, and the next prompt rebuilds", async () => {
  const gate = steeringGate();
  const delivering = Promise.withResolvers<void>();
  const run = await setup({
    scenario: "stalled-steering",
    extensions: [
      gate.extension,
      (pi) => {
        pi.on("before_provider_request", (event) => {
          if ("kind" in outbound({ payload: event.payload })) delivering.resolve();
        });
      },
    ],
  });
  await gate.steer({
    run,
    whileRunning: async () => {
      await delivering.promise;
      await run.session.abort();
    },
  });
  expect(lastAssistant(run).stopReason).toBe("aborted");
  expect(observations[0]?.closed).toBe(true);
  expect(observations[0]?.liveCancelledReplies).toBe(0);
  await run.session.prompt("Continue after the aborted steering.");
  successful({ run });
  expect(JSON.stringify(observations.at(-1)?.resumedRecords)).toContain(STEERING);
});

for (const interrupt of ["hang", "reject"] satisfies NonNullable<
  Parameters<typeof configureFake>[0]["interrupt"]
>[]) {
  test(`steering cleanup remains bounded and drops cancelled replies when interrupt controls ${interrupt}`, async () => {
    const gate = steeringGate();
    const run = await setup({ extensions: [gate.extension] });
    configureFake({ next: "parked", interrupt });
    // Image steering cannot join the running turn, so the parked query is closed.
    await gate.steer({
      run,
      steering: [{ text: "Continue after interrupted tool cleanup.", images: [STEERING_IMAGE] }],
    });
    const closed = observations[0];
    expect(closed?.interrupted).toBe(true);
    expect(closed?.closed).toBe(true);
    expect(closed?.options.abortController?.signal.aborted).toBe(true);
    expect(closed?.liveCancelledReplies).toBe(0);
    if (interrupt === "reject") {
      expect(lastAssistant(run).stopReason).toBe("error");
      expect(lastAssistant(run).errorMessage).toContain(INTERRUPT_FAILURE);
    } else successful({ run });
  });
}

for (const retry of [false, true]) {
  test(`public split-turn compaction performs both summaries${retry ? " and retries a transient failure" : ""} within one operation`, async () => {
    let operations = 0;
    const run = await setup({
      settings: {
        compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 256 },
        retry: { enabled: retry, maxRetries: 1, baseDelayMs: 1 },
      },
      extensions: [
        (pi) => {
          pi.on("session_before_compact", () => {
            operations++;
          });
        },
      ],
    });
    await run.session.prompt("first completed turn to summarize");
    await run.session.prompt("second turn whose prefix must be summarized separately");
    successful({ run });
    const before = observations.length;
    configureFake({ next: retry ? "transient" : "text", reset: false, then: ["text", "text"] });
    const compacted = await run.session.compact();
    expect(operations).toBe(1);
    expect(observations.length - before).toBe(retry ? 3 : 2);
    expect(compacted.summary).toContain(RESPONSE_TEXT);
    expect(compacted.summary).toContain("Turn Context (split turn)");
    expect(
      run.session.sessionManager.getBranch().some((entry) => entry.type === "compaction"),
    ).toBe(true);
    expect(observations.slice(before).every((entry) => entry.closed)).toBe(true);
    configureFake({ next: "text", reset: false });
    await run.session.prompt("continue normally after compaction");
    successful({ run });
  });
}

test("retained OpenAI tool-call IDs survive compaction and a switch to the bridge without re-execution", async () => {
  // Synthetic OpenAI Responses shape: `<call id>|<item id>`, invalid on Claude's wire.
  const callId = `call_${"a".repeat(24)}|fc_${"b".repeat(60)}`;
  const historicalWrite = { path: "openai-history.txt", content: "already written" };
  const openai = {
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5",
    usage: HISTORY_USAGE,
    stopReason: "stop",
    content: [{ type: "text", text: "OpenAI answered the first turn." }],
    timestamp: 1,
  } satisfies AssistantMessage;
  const history = SessionManager.inMemory();
  history.appendModelChange(openai.provider, openai.model);
  history.appendMessage({ role: "user", content: "first OpenAI turn", timestamp: 0 });
  history.appendMessage(openai);
  history.appendMessage({ role: "user", content: "second OpenAI turn", timestamp: 2 });
  history.appendMessage({
    ...openai,
    stopReason: "toolUse",
    content: [
      { type: "text", text: "Writing the file." },
      { type: "toolCall", id: callId, name: WRITE_DEFINITION.name, arguments: historicalWrite },
    ],
    timestamp: 3,
  });
  history.appendMessage({
    role: "toolResult",
    toolCallId: callId,
    toolName: WRITE_DEFINITION.name,
    isError: false,
    content: [{ type: "text", text: "Wrote openai-history.txt" }],
    timestamp: 4,
  });
  const run = await setup({
    history,
    settings: { compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 256 } },
  });
  configureFake({ next: "text", reset: false, then: ["text", "text"] });
  await run.session.compact();
  // The split-turn compaction must retain the OpenAI call and its result verbatim.
  const retained = JSON.stringify(run.session.messages);
  expect(retained).toContain("compactionSummary");
  expect(retained).toContain(JSON.stringify(callId));
  const before = observations.length;
  await run.session.prompt("continue with Claude after compaction");
  successful({ run });
  const first = observations[before];
  const records = first?.resumedRecords ?? [];
  expect(isAbsolute(first?.options.resume ?? "")).toBe(true);
  const uses = records.flatMap((record) =>
    record.type === "assistant"
      ? record.message.content.flatMap((block) => (block.type === "tool_use" ? [block] : []))
      : [],
  );
  const results = records.flatMap((record) =>
    record.type === "user" && Array.isArray(record.message.content)
      ? record.message.content.flatMap((block) => (block.type === "tool_result" ? [block] : []))
      : [],
  );
  expect(uses).toHaveLength(1);
  expect(uses[0]?.input).toEqual(historicalWrite);
  expect(results).toHaveLength(1);
  expect(results[0]?.tool_use_id).toBe(uses[0]?.id);
  expect(JSON.stringify(records)).not.toContain(callId);
  // The historical tool is replayed as history, never dispatched again.
  expect(first?.batches).toEqual([]);
  expect(existsSync(join(run.cwd, historicalWrite.path))).toBe(false);
  // Pi's own transcript keeps the original provider ID.
  expect(JSON.stringify(run.session.messages)).toContain(JSON.stringify(callId));
  // The completed native session is a reusable checkpoint for the same mixed history.
  await run.session.prompt("continue on the native checkpoint");
  successful({ run });
  expect(observations.at(-1)?.options.resume).toBe(first?.sessionId);
});

const CONTINUE_PROMPT = "continue in a new process";
const LEFT_OUT_PROMPT = "a second turn this branch leaves out";
const PROCESS_FIXTURE = "second process";
const AMBIENT_FIXTURE = "changed";
const REQUEST_FIXTURE = "request";
/** Pi processes run one after another on one saved session and machine. */
let processRoot: string | undefined;
afterEach(() => {
  // Dispose the live process before deleting the root its cwd and CLI live in.
  active?.dispose();
  active = undefined;
  if (processRoot) rmSync(processRoot, { recursive: true, force: true });
  processRoot = undefined;
});
/** Disposes the previous process, then opens the saved session (or a new one)
 * in a fresh Pi process, optionally moved to an earlier point on its tree. */
async function startProcess({
  file,
  scenario = "text",
  leaf,
}: {
  file?: string;
  scenario?: Scenario;
  leaf?: ({ history }: { history: SessionManager }) => string;
}) {
  active?.dispose();
  active = undefined;
  processRoot ??= createSessionRoot();
  const layout = sessionLayout({ root: processRoot });
  const history = file
    ? SessionManager.open(file, layout.sessions)
    : SessionManager.create(layout.workspace, layout.sessions);
  if (leaf) history.branch(leaf({ history }));
  configureFake({ next: scenario, reset: !file });
  active = await createTestSession({ root: processRoot, history });
  return active;
}
function savedFile({ run }: { run: Awaited<ReturnType<typeof createTestSession>> }) {
  const file = run.session.sessionManager.getSessionFile();
  if (!file) throw new Error("Pi did not save the session");
  return file;
}

test("a later Pi process forks the saved native checkpoint, and rebuilds once Claude no longer has it", async () => {
  const first = await startProcess({});
  await first.session.prompt(PROMPT);
  successful({ run: first });
  const file = savedFile({ run: first });
  const [original] = observations;
  if (!original) throw new Error("the first process sent no query");
  const kept = nativeSessionTurns({ sessionId: original.sessionId });
  // The double's native session passes the same startup schema check a real one would.
  const layout = sessionLayout({ root: first.temp });
  expect(await checkLatestClaudeSession({ claudeConfigDir: layout.claudeConfigDir })).toEqual({
    status: "matching",
    filePath: join(layout.claudeProjects, FAKE_PROJECT, `${original.sessionId}.jsonl`),
  });

  // A new process, such as a resumed subagent, opens the same Pi session.
  const second = await startProcess({ file });
  // Each process has its own environment, which Claude receives unchanged.
  process.env.BRIDGE_PROCESS_FIXTURE = PROCESS_FIXTURE;
  await second.session.prompt(CONTINUE_PROMPT);
  successful({ run: second });
  expect(second.extensionErrors).toEqual([]);
  const continued = observations.at(-1);
  expect(continued?.options.resume).toBe(original.sessionId);
  expect(continued?.options.forkSession).toBe(true);
  expect(continued?.options.resumeSessionAt).toBe(original.nativeLast);
  expect(continued?.sessionId).not.toBe(original.sessionId);
  expect(continued?.resumedRecords).toEqual([]);
  expect(continued?.options.env?.BRIDGE_PROCESS_FIXTURE).toBe(PROCESS_FIXTURE);
  // The fork never changed the original native session.
  expect(nativeSessionTurns({ sessionId: original.sessionId })).toEqual(kept);

  // Claude deleted the fork's session file: the next process rebuilds Pi's history.
  if (!continued) throw new Error("the second process sent no query");
  rmSync(join(layout.claudeProjects, FAKE_PROJECT, `${continued.sessionId}.jsonl`));
  const third = await startProcess({ file });
  await third.session.prompt("continue after Claude cleanup");
  successful({ run: third });
  const rebuilt = observations.at(-1);
  expect(isAbsolute(rebuilt?.options.resume ?? "")).toBe(true);
  expect(JSON.stringify(rebuilt?.resumedRecords)).toContain(CONTINUE_PROMPT);

  // Claude deleted its whole projects directory: the next process rebuilds too.
  rmSync(layout.claudeProjects, { recursive: true });
  const fourth = await startProcess({ file });
  await fourth.session.prompt("continue after removing every Claude project");
  successful({ run: fourth });
  expect(isAbsolute(observations.at(-1)?.options.resume ?? "")).toBe(true);
});

test("a later Pi process with different request settings rebuilds instead of forking", async () => {
  const first = await startProcess({});
  await first.session.prompt(PROMPT);
  successful({ run: first });
  const second = await startProcess({ file: savedFile({ run: first }) });
  second.session.setThinkingLevel("medium");
  await second.session.prompt(CONTINUE_PROMPT);
  successful({ run: second });
  const rebuilt = observations.at(-1);
  // Claude still keeps the native session; only the thinking level differs.
  expect(isAbsolute(rebuilt?.options.resume ?? "")).toBe(true);
  expect(rebuilt?.options.resumeSessionAt).toBeUndefined();
});

test("a Pi branch at an earlier turn forks the native session at that turn", async () => {
  const first = await startProcess({});
  await first.session.prompt(PROMPT);
  successful({ run: first });
  await first.session.prompt(LEFT_OUT_PROMPT);
  successful({ run: first });
  const [turn1, turn2] = observations;
  // In one process the native session grows by plain resume.
  expect(turn2?.sessionId).toBe(turn1?.sessionId);
  if (!turn1) throw new Error("the first process sent no query");
  const kept = nativeSessionTurns({ sessionId: turn1.sessionId });
  expect(kept).toHaveLength(2);

  const second = await startProcess({
    file: savedFile({ run: first }),
    leaf: ({ history }) => {
      const [checkpoint, later] = checkpointEntries({ entries: history.getEntries() });
      if (!checkpoint || !later) throw new Error("Pi did not save a checkpoint per turn");
      return checkpoint.id;
    },
  });
  await second.session.prompt(CONTINUE_PROMPT);
  successful({ run: second });
  const forked = observations.at(-1);
  expect(forked?.options.resume).toBe(turn1.sessionId);
  expect(forked?.options.forkSession).toBe(true);
  expect(forked?.options.resumeSessionAt).toBe(turn1.nativeLast);
  expect(forked?.sessionId).not.toBe(turn1.sessionId);
  expect(forked?.wireHistory.join("\n")).not.toContain(LEFT_OUT_PROMPT);
  expect(nativeSessionTurns({ sessionId: turn1.sessionId })).toEqual(kept);
});

test("a later Pi process forks a checkpoint whose history has Pi tool calls and results", async () => {
  const first = await startProcess({ scenario: "pipeline" });
  await first.session.prompt(PROMPT);
  successful({ run: first });
  expect(first.session.messages.some((message) => message.role === "toolResult")).toBe(true);
  const [original] = observations;
  const second = await startProcess({ file: savedFile({ run: first }) });
  await second.session.prompt(CONTINUE_PROMPT);
  successful({ run: second });
  const continued = observations.at(-1);
  expect(continued?.options.resume).toBe(original?.sessionId);
  expect(continued?.options.resumeSessionAt).toBe(original?.nativeLast);
  expect(continued?.options.forkSession).toBe(true);
});

/** A saved session as Pi leaves it when it stops during a parallel tool batch:
 * the read's result was recorded, the write's never was. */
function interruptedHistory({ history }: { history: SessionManager }) {
  const bridge = {
    role: "assistant",
    api: "claude-code",
    provider: CLAUDE_BRIDGE_PROVIDER,
    model: "claude-sonnet-4-6",
    usage: HISTORY_USAGE,
  } satisfies Pick<AssistantMessage, "role" | "api" | "provider" | "model" | "usage">;
  const write = { path: "interrupted-write.txt", content: "outcome unknown" };
  const calls = { write: "toolu_interrupted_write", read: "toolu_completed_read" };
  const readOutput = "Actual recorded read output.";
  history.appendMessage({ role: "user", content: "start the interrupted work", timestamp: 0 });
  history.appendMessage({
    ...bridge,
    stopReason: "toolUse",
    content: [
      { type: "text", text: "Writing and reading in parallel." },
      { type: "toolCall", id: calls.write, name: WRITE_DEFINITION.name, arguments: write },
      {
        type: "toolCall",
        id: calls.read,
        name: READ_DEFINITION.name,
        arguments: { path: "notes.txt" },
      },
    ],
    timestamp: 1,
  });
  history.appendMessage({
    role: "toolResult",
    toolCallId: calls.read,
    toolName: READ_DEFINITION.name,
    isError: false,
    content: [{ type: "text", text: readOutput }],
    timestamp: 2,
  });
  return { bridge, write, calls, readOutput };
}

const unknownOutcomeResults = ({ observation }: { observation?: Observation }) =>
  (observation?.resumedRecords ?? []).flatMap((record) =>
    record.type === "user" && Array.isArray(record.message.content)
      ? record.message.content.flatMap((block) =>
          block.type === "tool_result" && block.is_error ? [block] : [],
        )
      : [],
  );

test("a later Pi process sends a tool call Pi never recorded a result for as interrupted with unknown outcome, without running it", async () => {
  processRoot ??= createSessionRoot();
  const layout = sessionLayout({ root: processRoot });
  const saved = SessionManager.create(layout.workspace, layout.sessions);
  const { bridge, write, calls, readOutput } = interruptedHistory({ history: saved });
  // An earlier attempt after the restart already failed on the incomplete batch.
  saved.appendMessage({ role: "user", content: "first retry after restart", timestamp: 3 });
  saved.appendMessage({
    ...bridge,
    stopReason: "error",
    errorMessage: "pi-claude: incomplete tool results before next conversation message",
    content: [],
    timestamp: 4,
  });
  const file = saved.getSessionFile();
  if (!file) throw new Error("Pi did not save the interrupted session");
  const before = readFileSync(file, "utf8");
  const notify = vi.fn();
  configureFake({ next: "text" });
  active = await createTestSession({
    root: processRoot,
    history: SessionManager.open(file, layout.sessions),
    extensions: [
      (pi) => {
        pi.on("session_start", (_event, ctx) => {
          vi.spyOn(ctx.ui, "notify").mockImplementation(notify);
        });
      },
    ],
  });
  const run = active;
  try {
    await run.session.prompt(CONTINUE_PROMPT);
    successful({ run });
    const [first] = observations;
    if (!first) throw new Error("the recovered prompt sent no query");
    const results = first.resumedRecords.flatMap((record) =>
      record.type === "user" && Array.isArray(record.message.content)
        ? record.message.content.flatMap((block) => (block.type === "tool_result" ? [block] : []))
        : [],
    );
    expect(results).toEqual([
      {
        type: "tool_result",
        tool_use_id: calls.read,
        is_error: false,
        content: [{ type: "text", text: readOutput }],
      },
      {
        type: "tool_result",
        tool_use_id: calls.write,
        is_error: true,
        content: [{ type: "text", text: UNKNOWN_TOOL_OUTCOME_TEXT }],
      },
    ]);
    // History is replayed, never dispatched again, and nothing claims the write ran.
    expect(first.batches).toEqual([]);
    expect(existsSync(join(run.cwd, write.path))).toBe(false);
    expect(notify).toHaveBeenCalledWith(
      expect.stringMatching(
        /recorded-unknown-tool-outcomes at history index 1 \(toolUse\).*unknown outcome: 1; retained tool results: 1$/,
      ),
      "warning",
    );
    expect(notify).toHaveBeenCalledWith(
      expect.stringMatching(/excluded-empty-attempt at history index 4 \(error\)/),
      "warning",
    );
    expect(JSON.stringify(notify.mock.calls)).not.toContain(write.content);
    // Pi's saved session only grows: no result is ever written for the write.
    expect(readFileSync(file, "utf8").startsWith(before)).toBe(true);
    expect(
      run.session.messages.filter(
        (message) => message.role === "toolResult" && message.toolCallId === calls.write,
      ),
    ).toEqual([]);
    // The projection is stable, so the next prompt resumes the new native checkpoint.
    await run.session.prompt("a later prompt after recovery");
    successful({ run });
    expect(observations.at(-1)?.options.resume).toBe(first.sessionId);
  } finally {
    vi.restoreAllMocks();
  }
});

test("a tool batch in the recovered conversation reaches the same Claude query with steering, and the next prompt resumes it", async () => {
  const history = SessionManager.inMemory();
  const { calls } = interruptedHistory({ history });
  const gate = steeringGate();
  const run = await setup({ scenario: "parked", history, extensions: [gate.extension] });
  await gate.steer({ run, prompt: CONTINUE_PROMPT });
  successful({ run });
  // The new batch ran once through Pi and its result joined the running query.
  expect(readFileSync(join(run.cwd, WRITE_ARGS.path), "utf8")).toBe(WRITE_ARGS.content);
  expect(observations).toHaveLength(1);
  const [turn] = observations;
  expect(turn?.interrupted).toBe(false);
  expect(turn?.batches).toHaveLength(1);
  expect(turn?.inputs).toHaveLength(2);
  expect(unknownOutcomeResults({ observation: turn }).map((block) => block.tool_use_id)).toEqual([
    calls.write,
  ]);
  await run.session.prompt("Continue after the recovered, steered run.");
  successful({ run });
  expect(observations).toHaveLength(2);
  expect(observations[1]?.options.resume).toBe(turn?.sessionId);
  expect(observations[1]?.resumedRecords).toEqual([]);
  expect(
    run.session.messages.filter(
      (message) => message.role === "toolResult" && message.toolCallId === calls.write,
    ),
  ).toEqual([]);
});

test("a payload hook's edit of an unknown-outcome result is sent but not kept, so the next request rebuilds", async () => {
  const history = SessionManager.inMemory();
  const { calls } = interruptedHistory({ history });
  const edited = "Hook-edited unknown outcome.";
  const run = await setup({
    history,
    extensions: [
      (pi) => {
        pi.on("before_provider_request", (event) => {
          const payload = outbound({ payload: event.payload });
          if ("kind" in payload) return;
          return parseJson({
            text: JSON.stringify(payload).replaceAll(
              JSON.stringify(UNKNOWN_TOOL_OUTCOME_TEXT),
              JSON.stringify(edited),
            ),
            schema: PayloadSchema,
            source: "edited unknown outcome fixture",
          });
        });
      },
    ],
  });
  await run.session.prompt(CONTINUE_PROMPT);
  successful({ run });
  await run.session.prompt("a later prompt after the edited recovery");
  successful({ run });
  expect(observations).toHaveLength(2);
  for (const observation of observations) {
    expect(unknownOutcomeResults({ observation })).toEqual([
      {
        type: "tool_result",
        tool_use_id: calls.write,
        is_error: true,
        content: [{ type: "text", text: edited }],
      },
    ]);
    expect(JSON.stringify(observation.resumedRecords)).not.toContain(UNKNOWN_TOOL_OUTCOME_TEXT);
  }
  // The checkpoint fingerprints the unedited projection, so it is never reused.
  expect(isAbsolute(observations[1]?.options.resume ?? "")).toBe(true);
  expect(JSON.stringify(run.session.messages)).not.toContain(edited);
  expect(
    run.session.messages.filter(
      (message) => message.role === "toolResult" && message.toolCallId === calls.write,
    ),
  ).toEqual([]);
});

test("an invalid tool pairing after an interrupted batch still fails before Claude starts", async () => {
  const history = SessionManager.inMemory();
  const { calls } = interruptedHistory({ history });
  history.appendMessage({
    role: "toolResult",
    toolCallId: calls.write,
    toolName: READ_DEFINITION.name,
    isError: false,
    content: [{ type: "text", text: "A result recorded under the wrong tool name." }],
    timestamp: 3,
  });
  const run = await setup({ history });
  await run.session.prompt(CONTINUE_PROMPT);
  expect(lastAssistant(run).stopReason).toBe("error");
  expect(lastAssistant(run).errorMessage).toContain("wrong-name tool result");
  expect(observations).toEqual([]);
});

test("a saved checkpoint whose native IDs are not UUIDs fails loudly when its session opens", async () => {
  const first = await startProcess({});
  await first.session.prompt(PROMPT);
  successful({ run: first });
  const [saved] = checkpointEntries({ entries: first.session.sessionManager.getEntries() });
  const valid = parseOrThrow({
    schema: CheckpointSchema,
    value: saved?.data,
    source: "first process checkpoint",
  });
  async function openWith({ data }: { data: Checkpoint }) {
    active?.dispose();
    active = undefined;
    const history = SessionManager.inMemory();
    history.appendCustomEntry(CHECKPOINT_ENTRY, data);
    configureFake({ next: "text" });
    active = await createTestSession({ history });
    return active.extensionErrors;
  }
  // The unmodified checkpoint restores, so only the changed ID can fail below.
  expect(await openWith({ data: valid })).toEqual([]);
  for (const field of ["sdkId", "nativeUuid"] satisfies (keyof Checkpoint)[])
    expect(await openWith({ data: { ...valid, [field]: "not-a-uuid" } })).toEqual([
      expect.objectContaining({
        event: "session_start",
        error: expect.stringMatching(
          new RegExp(`schema mismatch at ${CHECKPOINT_SOURCE} \\(.*"/${field}"`),
        ),
      }),
    ]);
});

// Root can list any directory, so an unlistable projects/ cannot fail the check there.
test.skipIf(process.getuid?.() === 0)(
  "a failed native session check discards the restored checkpoint instead of failing every request",
  async () => {
    const first = await startProcess({});
    await first.session.prompt(PROMPT);
    successful({ run: first });
    const second = await startProcess({ file: savedFile({ run: first }) });
    const [checkpoint] = checkpointEntries({
      entries: second.session.sessionManager.getEntries(),
    });
    if (!checkpoint) throw new Error("the first process saved no checkpoint");
    const projects = sessionLayout({ root: second.temp }).claudeProjects;
    // Unlistable, so the session check fails; Claude can still write sessions there.
    chmodSync(projects, 0o300);
    try {
      await second.session.prompt(CONTINUE_PROMPT);
      expect(lastAssistant(second).stopReason).toBe("error");
      expect(lastAssistant(second).errorMessage).toContain(NATIVE_SESSION_CHECK_FAILED);
      expect(observations).toHaveLength(1);
      // The same history again, while Claude's sessions are still unreadable:
      // the checkpoint is gone, so the provider rebuilds instead of re-checking.
      await second.session.navigateTree(checkpoint.id, { summarize: false });
      await second.session.prompt(CONTINUE_PROMPT);
    } finally {
      chmodSync(projects, 0o755);
    }
    successful({ run: second });
    expect(isAbsolute(observations.at(-1)?.options.resume ?? "")).toBe(true);
  },
);

test("in one process, ambient environment changes keep the native session; request environment changes rebuild", async () => {
  const run = await startProcess({});
  await run.session.prompt(PROMPT);
  successful({ run });
  process.env.BRIDGE_AMBIENT_FIXTURE = AMBIENT_FIXTURE;
  await run.session.prompt("after an ambient change");
  successful({ run });
  const [original, resumed] = observations;
  expect(resumed?.options.resume).toBe(original?.sessionId);
  expect(resumed?.options.env?.BRIDGE_AMBIENT_FIXTURE).toBe(AMBIENT_FIXTURE);
  const stream = run.session.agent.streamFunction;
  run.session.agent.streamFunction = (model, context, options) =>
    stream(model, context, { ...options, env: { BRIDGE_REQUEST_FIXTURE: REQUEST_FIXTURE } });
  await run.session.prompt("after a request change");
  successful({ run });
  const rebuilt = observations.at(-1);
  expect(isAbsolute(rebuilt?.options.resume ?? "")).toBe(true);
  expect(rebuilt?.options.env?.BRIDGE_REQUEST_FIXTURE).toBe(REQUEST_FIXTURE);
});

test("in one process, a different Claude config directory rebuilds instead of resuming", async () => {
  const run = await startProcess({});
  await run.session.prompt(PROMPT);
  successful({ run });
  // Native sessions live in the config directory, so another one cannot resume them.
  const other = join(run.temp, "other-claude-config");
  mkdirSync(other);
  process.env.CLAUDE_CONFIG_DIR = other;
  await run.session.prompt("after a config directory change");
  successful({ run });
  const rebuilt = observations.at(-1);
  expect(isAbsolute(rebuilt?.options.resume ?? "")).toBe(true);
  expect(rebuilt?.options.env?.CLAUDE_CONFIG_DIR).toBe(other);
});

for (const mode of ["mutate", "replace"] satisfies ("mutate" | "replace")[]) {
  test(`${mode} payload redaction survives ordinary native continuation and forced branch reconstruction`, async () => {
    let redactedInputs = 0;
    let redactedResults = 0;
    let redactedSteering = 0;
    const gate = steeringGate();
    const run = await setup({
      scenario: "secret-tool",
      extensions: [
        gate.extension,
        (pi) => {
          pi.on("before_provider_request", (event) => {
            const payload = outbound({ payload: event.payload });
            const replaced = parseJson({
              text: JSON.stringify(payload),
              schema: OutboundSchema,
              source: "outbound replacement fixture",
            });
            // Intentionally transform only CURRENT content/results. Prior redactions
            // must be preserved by the provider's effective-wire ledger, including
            // when a later branch requires a complete reconstructed prefix.
            if ("kind" in replaced) {
              const serialized = JSON.stringify(replaced.results);
              if (serialized.includes(PAYLOAD_SECRETS.tool)) redactedResults++;
              const steering = JSON.stringify(replaced.steering);
              if (steering.includes(PAYLOAD_SECRETS.user)) redactedSteering++;
              const delivery = parseJson({
                text: JSON.stringify({
                  ...replaced,
                  results: parseJson({
                    text: serialized.replaceAll(PAYLOAD_SECRETS.tool, PAYLOAD_SECRETS.redacted),
                    schema: DeliverySchema.properties.results,
                    source: "redacted result content",
                  }),
                  steering: parseJson({
                    text: steering.replaceAll(PAYLOAD_SECRETS.user, PAYLOAD_SECRETS.redacted),
                    schema: DeliverySchema.properties.steering,
                    source: "redacted steering content",
                  }),
                }),
                schema: DeliverySchema,
                source: "redacted tool result fixture",
              });
              if (mode === "mutate") {
                Object.assign(payload, delivery);
                return;
              }
              return delivery;
            }
            const serialized = JSON.stringify(replaced.content);
            if (serialized.includes(PAYLOAD_SECRETS.user)) redactedInputs++;
            const initial = parseJson({
              text: JSON.stringify({
                ...replaced,
                content: parseJson({
                  text: serialized.replaceAll(PAYLOAD_SECRETS.user, PAYLOAD_SECRETS.redacted),
                  schema: PayloadSchema.properties.content,
                  source: "redacted user content",
                }),
              }),
              schema: PayloadSchema,
              source: "redacted user fixture",
            });
            if (mode === "mutate") {
              Object.assign(payload, initial);
              return;
            }
            return initial;
          });
        },
      ],
    });
    writeFileSync(join(run.cwd, WRITE_ARGS.path), PAYLOAD_SECRETS.tool);
    // Steering during the tool joins the running turn through the same hook.
    await gate.steer({
      run,
      prompt: `${PROMPT} ${PAYLOAD_SECRETS.user}`,
      steering: [{ text: `${STEERING} ${PAYLOAD_SECRETS.user}` }],
    });
    successful({ run });
    expect(observations).toHaveLength(1);
    expect(redactedInputs).toBeGreaterThan(0);
    expect(redactedResults).toBeGreaterThan(0);
    expect(redactedSteering).toBeGreaterThan(0);
    expect(JSON.stringify(run.session.messages)).toContain(PAYLOAD_SECRETS.user);
    expect(JSON.stringify(run.session.messages)).toContain(PAYLOAD_SECRETS.tool);
    const anchor = run.session.sessionManager
      .getBranch()
      .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
    if (!anchor) throw new Error("Missing finalized Pi branch anchor");
    configureFake({ next: "text", reset: false });
    await run.session.prompt("ordinary continuation without re-redacting historical values");
    successful({ run });
    const ordinary = observations.at(-1);
    expect(ordinary?.options.resume).toBe(observations[0]?.sessionId);
    expect(ordinary?.resumedRecords).toEqual([]);
    await run.session.navigateTree(anchor.id, { summarize: false });
    await run.session.prompt("alternate branch requiring a fresh reconstructed prefix");
    successful({ run });
    const branch = observations.at(-1);
    expect(isAbsolute(branch?.options.resume ?? "")).toBe(true);
    expect(branch?.resumedRecords.length).toBeGreaterThan(0);
    for (const observed of observations) {
      const sent = JSON.stringify({
        inputs: observed.inputs,
        records: observed.resumedRecords,
        replies: observed.results,
      });
      expect(sent).not.toContain(PAYLOAD_SECRETS.user);
      expect(sent).not.toContain(PAYLOAD_SECRETS.tool);
    }
    expect(JSON.stringify(branch?.resumedRecords)).toContain(PAYLOAD_SECRETS.redacted);
    // The rebuilt prefix carries the steering, still redacted.
    expect(JSON.stringify(branch?.resumedRecords)).toContain(STEERING);
  });
}

for (const ownership of ["structured", "payload"]) {
  test(`${ownership} prompt changes invalidate native checkpoints and reconstruct history`, async () => {
    let instruction = "First prompt policy.";
    const run = await setup({
      extensions: [
        (pi) => {
          if (ownership === "structured")
            pi.on("before_agent_start", (event) => {
              event.systemPromptOptions.sections.custom_policy = instruction;
            });
          else
            pi.on("before_provider_request", (event) => {
              const payload = parseOrThrow({
                schema: PayloadSchema,
                value: event.payload,
                source: "changing prompt policy fixture",
              });
              return { ...payload, systemPrompt: instruction };
            });
        },
      ],
    });
    await run.session.prompt(PROMPT);
    successful({ run });
    configureFake({ next: "text", reset: false });
    await run.session.prompt("unchanged prompt policy");
    successful({ run });
    expect(observations[1]?.options.resume).toBe(observations[0]?.sessionId);
    instruction = "Changed prompt policy.";
    await run.session.prompt("use the changed policy");
    successful({ run });
    const changed = observations.at(-1);
    expect(isAbsolute(changed?.options.resume ?? "")).toBe(true);
    expect(changed?.options.forkSession).toBe(true);
    expect(changed?.resumedRecords.length).toBeGreaterThan(0);
    expect(JSON.stringify(changed?.options.systemPrompt)).toContain(instruction);
  });
}

for (const family of ["haiku", "adaptive"]) {
  test(`${family} reasoning follows its real catalog capability rather than universally enabling adaptive thinking`, async () => {
    const run = await setup();
    const advertised = run.modelRuntime.getModels(CLAUDE_BRIDGE_PROVIDER);
    const source = getBuiltinModels("anthropic").find(
      (model) =>
        advertised.some((owned) => owned.id === model.id) &&
        (family === "haiku"
          ? /haiku/.test(model.id) && model.reasoning
          : model.compat?.forceAdaptiveThinking && model.thinkingLevelMap?.max),
    );
    if (!source) throw new Error(`Installed provider catalog has no ${family} reasoning fixture`);
    const owned = run.modelRuntime.getModel(CLAUDE_BRIDGE_PROVIDER, source.id);
    if (!owned) throw new Error(`Owned provider omitted catalog model ${source.id}`);
    await run.session.setModel(owned);
    const level = family === "haiku" ? "medium" : "max";
    run.session.setThinkingLevel(level);
    await run.session.prompt(PROMPT);
    successful({ run });
    const options = observations[0]?.options;
    if (!source.compat?.forceAdaptiveThinking) {
      expect(options?.thinking?.type).toBe("enabled");
      expect(options?.effort).toBeUndefined();
      if (options?.thinking?.type === "enabled" && options.thinking.budgetTokens !== undefined)
        expect(options.thinking.budgetTokens).toBeGreaterThan(0);
    } else {
      expect(options?.thinking?.type).toBe("adaptive");
      expect(options?.effort).toBe(source.thinkingLevelMap?.[level]);
    }
    expect(owned.thinkingLevelMap).toEqual(source.thinkingLevelMap);
  });
}
