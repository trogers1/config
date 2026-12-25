import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import type {
  AccountInfo,
  HookEvent,
  Options,
  Query,
  SDKAssistantMessage,
  SDKMessage,
  SDKControlGetUsageResponse,
  SDKSystemMessage,
  SDKUserMessage,
  SDKUserMessageReplay,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CANCELLED_QUERY_TEXT, MCP_NAME, sdkToolName } from "../../extensions/mcp.ts";
import { SDK_RUNTIME_METADATA } from "../../extensions/cli.ts";
import {
  COMMAND_LIFECYCLE,
  CommandLifecycleSchema,
  REPLAY_USER_MESSAGES,
} from "../../extensions/sdk-options.ts";
import { CLAUDE_PROJECTS_DIRECTORY } from "../../extensions/reconstruction/index.ts";
import {
  NativeRecordSchema,
  WrittenRecordSchema,
  type WrittenRecord,
} from "../../extensions/reconstruction/schema.ts";
import { parseJson, parseOrThrow } from "../../extensions/validation.ts";
import {
  apiMessage,
  IN_FLIGHT_TEXT,
  EDIT_DEFINITION,
  ESCAPED_EDIT,
  ESCAPED_WRITE,
  MISDECODED_WRITE,
  SERIALIZED_WRITE_ARGS,
  finish,
  frame,
  READ_ARGS,
  READ_DEFINITION,
  SKILL_READ_ARGS,
  PROTECTED_SKILL_ARGS,
  PROTECTED_ARGS,
  result,
  start,
  textEvents,
  WRITE_ARGS,
  WRITE_DEFINITION,
} from "../contract.ts";

/** The meta prompt CLI 2.1.341 sends to continue a response it abandoned mid-stream. */
const CUT_OFF_CONTINUATION_PROMPT =
  "Your response above was cut off mid-stream. Resume directly from where it stops — no apology, no recap. If none of it survived, answer the request from the start.";
const PingFrameSchema = Type.Object({
  type: Type.Literal("stream_event"),
  event: Type.Object({ type: Type.Literal("ping") }),
  uuid: Type.String(),
  session_id: Type.String(),
  parent_tool_use_id: Type.Null(),
});

export type ToolRequest = {
  name: string;
  arguments: Record<string, unknown>;
  /** What the CLI dispatches when it differs from the streamed arguments. */
  dispatchedArguments?: ToolRequest["arguments"];
  id: string;
  wireName?: string;
};
export type Scenario =
  | "text"
  | "start-stall"
  | "text-stall"
  | "thinking-stall"
  | "mixed-stall"
  | "mixed-delayed"
  | "rejection-false"
  | "rejection-absent"
  | "native-rejection"
  | "foreign-rejection"
  | "inconsistent-dispatch"
  | "correction"
  | "all-invalid"
  | "missing-rejection"
  | "rejection-loop"
  | "mixed-correction"
  | "denied-correction"
  | "empty"
  | "completed-empty-restart"
  | "completed-thinking-restart"
  | "completed-text-restart"
  | "unfinished-restart"
  | "abandoned-streamed-retry"
  | "abandoned-unstreamed-retry"
  | "abandoned-tool-continuation"
  | "thinking"
  | "commands-changed"
  | "progress"
  | "foreign-progress"
  | "subagent-progress"
  | "heartbeat-progress"
  | "timestamped-heartbeat-progress"
  | "malformed-timestamp-heartbeat-progress"
  | "hook-heartbeat-progress"
  | "post-hook-heartbeat-progress"
  | "failed-hook-heartbeat-progress"
  | "leading-zero-heartbeat-progress"
  | "nonnumeric-heartbeat-progress"
  | "empty-counter-heartbeat-progress"
  | "mismatched-hook-heartbeat-progress"
  | "foreign-heartbeat-progress"
  | "forged-heartbeat-progress"
  | "wrong-name-heartbeat-progress"
  | "native-task-heartbeat-progress"
  | "wrong-session-heartbeat-progress"
  | "stale-heartbeat-progress"
  | "wrong-session-progress"
  | "wrong-name-progress"
  | "native-task-progress"
  | "native-subagent-progress"
  | "stale-progress"
  | "unexpected-skills"
  | "unexpected-plugins"
  | "no-init"
  | "pre-init-model"
  | "quota-after-tool"
  | "pipeline"
  | "parallel"
  | "slow-batch"
  | "escaped-dispatch"
  | "altered-dispatch"
  | "misdecoded-dispatch"
  | "skill-files"
  | "denied"
  | "cancel"
  | "cancel-thinking"
  | "parked"
  | "unfolded-steering"
  | "steering-ignored-result"
  | "stalled-steering"
  | "refused-steering"
  | "foreign-lifecycle"
  | "quota"
  | "paid-overage"
  | "usage"
  | "auth"
  | "malformed"
  | "eof"
  | "throw"
  | "missing-meta"
  | "serialized"
  | "secret-tool"
  | "transient";
export type Observation = {
  options: Options;
  sessionId: string;
  inputs: SDKUserMessage[];
  accountChecked: boolean;
  resumedRecords: WrittenRecord[];
  wireHistory: string[];
  /** The completed turn's last native chain entry, if the turn completed. */
  nativeLast?: string;
  results: { id: string; result: CallToolResult }[];
  deliveredToolIds: string[];
  batches: ToolRequest[][];
  permissions: Awaited<ReturnType<NonNullable<Options["canUseTool"]>>>[];
  tools: string[];
  closed: boolean;
  interrupted: boolean;
  liveCancelledReplies: number;
  initContinuationReached: boolean;
  /** How many inputs Claude had received when the first tool result arrived. */
  inputsAtDelivery?: number;
};
/** Longer than the 10s MCP dispatch deadline in extensions/mcp.ts. */
export const SLOW_BATCH_STREAM_MS = 10_500;
export const INTERRUPT_FAILURE = "SDK interrupt control request failed";
type InterruptBehavior = "ack" | "hang" | "reject";
let interruptBehavior: InterruptBehavior = "ack";
let scenario: Scenario = "text";
let sequence: Scenario[] = [];
// Sanitized current CLI 2.1.301 / SDK 0.3.293 accountInfo observation:
// firstParty provider is present; the optional apiKeySource is absent.
export const SDK_ACCOUNT_METADATA = {
  apiProvider: "firstParty",
} satisfies AccountInfo;
let accountMetadata: AccountInfo = SDK_ACCOUNT_METADATA;
let accountFailure: "reject" | "pending" | undefined;
let initOverrides: Record<string, unknown> = {};
/** A completed native turn: the wire history through it and its last chain entry. */
type NativeTurn = { wire: string[]; last: string };
/** Completed native sessions, as their ordered turns. */
const nativeSessions = new Map<string, NativeTurn[]>();
/** The completed turns the double keeps for a native session. */
export function nativeSessionTurns({ sessionId }: { sessionId: string }): NativeTurn[] {
  const turns = nativeSessions.get(sessionId);
  assert(turns, "no completed native session with this ID");
  return structuredClone(turns);
}
/** Where the double writes native sessions. Claude's real project-directory
 * naming has not been verified against this; only the projects/<dir>/<id>.jsonl
 * shape and a schema-valid record are modeled. */
export const FAKE_PROJECT = "fake-project";
export const observations: Observation[] = [];
export const PAYLOAD_SECRETS = {
  user: "user-boundary-secret",
  tool: "tool-result-boundary-secret",
  redacted: "[redacted-fixture]",
};
export function configureFake({
  next,
  reset = true,
  then = [],
  account = SDK_ACCOUNT_METADATA,
  failAccount,
  rawInit = {},
  interrupt = "ack",
}: {
  next: Scenario;
  reset?: boolean;
  then?: Scenario[];
  account?: AccountInfo;
  failAccount?: typeof accountFailure;
  rawInit?: Record<string, unknown>;
  interrupt?: InterruptBehavior;
}) {
  interruptBehavior = interrupt;
  initOverrides = rawInit;
  accountMetadata = account;
  accountFailure = failAccount;
  scenario = next;
  sequence = [...then];
  if (reset) {
    observations.length = 0;
    nativeSessions.clear();
  }
}
const unsupported = async (): Promise<never> => {
  throw new Error("Unexpected SDK control method in owned-provider test");
};

export const fakeQuery: typeof query = ({ prompt, options = {} }) => {
  // Match the real public SDK query() side effect before constructing a query.
  process.env.CLAUDE_AGENT_SDK_VERSION = SDK_RUNTIME_METADATA.version;
  const model = options.model;
  if (scenario !== "usage") assert(model, "Owned provider must select an SDK model");
  const selected = scenario;
  const interrupt = interruptBehavior;
  const metadata = structuredClone(accountMetadata);
  const failure = accountFailure;
  const rawInit = structuredClone(initOverrides);
  scenario = sequence.shift() ?? scenario;
  const native = options.resume && !isAbsolute(options.resume) ? options.resume : undefined;
  const sessionId = options.sessionId ?? (native && !options.forkSession ? native : randomUUID());
  const resumedRecords =
    options.resume && isAbsolute(options.resume)
      ? readFileSync(options.resume, "utf8")
          .trim()
          .split("\n")
          .map((text) =>
            parseJson({ text, schema: WrittenRecordSchema, source: "SDK fake resume boundary" }),
          )
      : [];
  // The resumed native turns: a resumeSessionAt fork keeps those through the
  // turn ending at that entry; any other entry is rejected.
  let resumedTurns: NativeTurn[] = [];
  if (native) {
    const turns = nativeSessions.get(native);
    assert(turns, "SDK resume ID must refer to a previously completed native session");
    const end =
      options.resumeSessionAt === undefined
        ? turns.length
        : turns.findIndex((turn) => turn.last === options.resumeSessionAt) + 1;
    assert(end > 0, "resumeSessionAt must be a completed turn's last native entry");
    resumedTurns = turns.slice(0, end);
  } else assert.equal(options.resumeSessionAt, undefined);
  const observation: Observation = {
    options,
    sessionId,
    inputs: [],
    accountChecked: false,
    resumedRecords,
    wireHistory: native
      ? [...(resumedTurns.at(-1)?.wire ?? [])]
      : resumedRecords.map((record) => JSON.stringify(record.message)),
    results: [],
    deliveredToolIds: [],
    batches: [],
    permissions: [],
    tools: [],
    closed: false,
    interrupted: false,
    liveCancelledReplies: 0,
    initContinuationReached: false,
  };
  observations.push(observation);
  const stopped = Promise.withResolvers<void>();
  let client: Client | undefined;
  // The real SDK eagerly pulls async input independently of output consumption.
  // Metadata reads must resolve without that input, or the provider deadlocks.
  assert(typeof prompt !== "string", "owned provider must gate async input");
  const inputs = prompt[Symbol.asyncIterator]();
  const firstInput = inputs.next().then((first) => {
    if (!first.done) {
      assert(observation.accountChecked, "input reached SDK before account metadata validation");
      observation.inputs.push(first.value);
      observation.wireHistory.push(JSON.stringify(first.value.message));
    }
    return first;
  });
  // Like the CLI, keep reading input written during the turn; a "next" message
  // waits for the end of the current tool batch.
  const queuedInputs: SDKUserMessage[] = [];
  /** A broken input contract, thrown from the stream so the test that caused it fails. */
  let inputViolation: Error | undefined;
  /** Frames the CLI emits while a tool batch is pending; see untilSettled. */
  const pendingFrames: SDKMessage[] = [];
  let framesReady = Promise.withResolvers<void>();
  void firstInput
    .then(async (first) => {
      // stalled-steering never reads mid-turn input, so a write waits until close.
      if (first.done || selected === "stalled-steering") return;
      for (let next = await inputs.next(); !next.done; next = await inputs.next()) {
        // Like the stdin pipe, a written message is read a macrotask later, so
        // a result released before the steering was written arrives first.
        await new Promise((resolve) => setTimeout(resolve, 0));
        const { uuid } = next.value;
        if (next.value.priority !== "next" || !uuid)
          inputViolation = new Error("mid-turn input must be a uuid-stamped priority next message");
        observation.inputs.push(next.value);
        // The CLI reports a uuid-stamped input queued as soon as it reads it, or
        // refused (never queued) when its receive-side policy declines it.
        const refused = selected === "refused-steering";
        if (!refused) queuedInputs.push(next.value);
        if (uuid) {
          pendingFrames.push(lifecycle({ command: uuid, state: refused ? "refused" : "queued" }));
          framesReady.resolve();
        }
      }
    })
    .catch((error: unknown) => {
      inputViolation = new Error("fake SDK failed to read mid-turn input", { cause: error });
    });
  const replays = options.extraArgs?.[REPLAY_USER_MESSAGES] === null;
  /** Steering folded into this turn, for its completed lifecycle frames. */
  const folded: string[] = [];
  /** A command_lifecycle frame exactly as captured in
   * /tmp/pi-cache-audit/fold-probe2.json (CLI 2.1.341): each uuid-stamped input
   * is queued when read, started when folded and completed with the turn. */
  function lifecycle({
    command,
    state,
  }: {
    command: string;
    state: Static<typeof CommandLifecycleSchema>["state"];
  }): SDKMessage {
    const frame: unknown = {
      type: COMMAND_LIFECYCLE,
      command_uuid: command,
      state,
      uuid: randomUUID(),
      session_id: sessionId,
      written_at: new Date().toISOString(),
    };
    if (!isUnlistedCliFrame(frame)) throw new Error("fake CLI command lifecycle is malformed");
    return frame;
  }
  /** A keepalive stream event as captured from SDK 0.3.341 during a retry. */
  function ping(): SDKMessage {
    const frame: unknown = {
      type: "stream_event",
      event: { type: "ping" },
      uuid: randomUUID(),
      session_id: sessionId,
      parent_tool_use_id: null,
    };
    if (!isPingFrame(frame)) throw new Error("fake SDK ping frame is malformed");
    return frame;
  }
  /** The stream-event union omits ping: the one place a ping enters the typed stream. */
  function isPingFrame(value: unknown): value is SDKMessage {
    return Value.Check(PingFrameSchema, value);
  }
  /** The CLI emits command_lifecycle frames, but the SDK message types omit them:
   * the one place such a frame enters the typed stream, only when it matches the
   * captured schema. (Positional: a type predicate must name its parameter.) */
  function isUnlistedCliFrame(value: unknown): value is SDKMessage {
    return Value.Check(CommandLifecycleSchema, value);
  }
  /** Await a pending MCP reply while yielding frames the CLI emits meanwhile. */
  async function* untilSettled<T>({ promise }: { promise: Promise<T> }) {
    const settled = promise.then(
      () => true,
      () => true,
    );
    for (;;) {
      yield* pendingFrames.splice(0);
      if (await Promise.race([settled, framesReady.promise.then(() => false)])) break;
      framesReady = Promise.withResolvers<void>();
    }
    yield* pendingFrames.splice(0);
    return await promise;
  }
  function replay({ message }: { message: SDKUserMessage }) {
    return {
      ...message,
      uuid: message.uuid ?? randomUUID(),
      session_id: sessionId,
      isReplay: true,
    } satisfies SDKUserMessageReplay;
  }
  const generator = (async function* (): AsyncGenerator<SDKMessage, void> {
    if (selected === "throw") throw new Error("SDK transport failure");
    // Consume precisely the first input: do not invent a second query at a Pi tool boundary.
    const first = await firstInput;
    assert(model, "Usage control must never enter the model stream");
    assert(!first.done, "SDK must receive a user input");
    assert.equal(first.value.type, "user");
    assert.equal(first.value.message.role, "user");
    const config = options.mcpServers?.[MCP_NAME];
    assert(config?.type === "sdk", "provider must supply only its owned in-process MCP server");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "owned-provider-fake", version: "1.0.0" });
    await config.instance.connect(serverTransport);
    await client.connect(clientTransport);
    const listed = await client.listTools();
    observation.tools = listed.tools.map((tool) => tool.name);
    assert(options.canUseTool, "SDK native execution needs a deny-by-default permission callback");
    const permissionInfo = {
      signal: options.abortController?.signal ?? new AbortController().signal,
      toolUseID: randomUUID(),
      requestId: randomUUID(),
    } satisfies Parameters<NonNullable<Options["canUseTool"]>>[2];
    observation.permissions.push(
      await options.canUseTool("Bash", { command: "never execute this" }, permissionInfo),
      await options.canUseTool(sdkToolName({ name: WRITE_DEFINITION.name }), WRITE_ARGS, {
        ...permissionInfo,
        mcpServer: { name: MCP_NAME, source: "project" },
      }),
      await options.canUseTool(sdkToolName({ name: WRITE_DEFINITION.name }), WRITE_ARGS, {
        ...permissionInfo,
        mcpServer: { name: MCP_NAME, source: "sdk" },
      }),
    );
    if (selected === "no-init") return;
    if (selected === "pre-init-model") {
      yield start({ id: randomUUID(), sessionId, model });
      return;
    }
    const init = {
      type: "system",
      subtype: "init",
      cwd: options.cwd ?? "",
      session_id: sessionId,
      uuid: randomUUID(),
      apiKeySource: "none",
      claude_code_version: "fake",
      tools: listed.tools.map((tool) => sdkToolName({ name: tool.name })),
      mcp_servers: [{ name: MCP_NAME, status: "connected", source: "sdk" }],
      model,
      permissionMode: "default",
      slash_commands: [],
      output_style: "default",
      skills: selected === "unexpected-skills" ? ["unrequested-skill-fixture"] : [],
      plugins:
        selected === "unexpected-plugins"
          ? [{ name: "unrequested-plugin-fixture", path: "fixture-only-plugin-not-executed" }]
          : [],
    } satisfies SDKSystemMessage;
    // Deliberately emulate additive/malformed native JSON beyond SDK typings.
    // The real observer must validate this unknown boundary, never trust types.
    yield Object.assign(init, rawInit);
    observation.initContinuationReached = true;
    // The CLI acknowledges the prompt that starts the turn as well.
    if (replays) yield replay({ message: first.value });
    if (selected === "cancel" || selected === "cancel-thinking") {
      yield start({ id: randomUUID(), sessionId, model });
      // Claude sends a thinking block's signature only just before its block stop.
      yield frame({
        sessionId,
        event: {
          type: "content_block_start",
          index: 0,
          content_block:
            selected === "cancel"
              ? { type: "text", text: "", citations: null }
              : { type: "thinking", thinking: "", signature: "" },
        },
      });
      yield frame({
        sessionId,
        event: {
          type: "content_block_delta",
          index: 0,
          delta:
            selected === "cancel"
              ? { type: "text_delta", text: IN_FLIGHT_TEXT }
              : { type: "thinking_delta", thinking: IN_FLIGHT_TEXT, estimated_tokens: null },
        },
      });
      await stopped.promise;
      return;
    }
    const write = {
      name: WRITE_DEFINITION.name,
      arguments: WRITE_ARGS,
      id: randomUUID(),
    } satisfies ToolRequest;
    const read = {
      name: READ_DEFINITION.name,
      arguments: READ_ARGS,
      id: randomUUID(),
    } satisfies ToolRequest;
    const protectedRead = {
      name: READ_DEFINITION.name,
      arguments: PROTECTED_ARGS,
      id: randomUUID(),
    } satisfies ToolRequest;
    const escapedWrite = {
      ...write,
      id: randomUUID(),
      arguments: ESCAPED_WRITE.streamed,
      dispatchedArguments: ESCAPED_WRITE.dispatched,
    } satisfies ToolRequest;
    const escapedEdit = {
      name: EDIT_DEFINITION.name,
      id: randomUUID(),
      arguments: ESCAPED_EDIT.streamed,
      dispatchedArguments: ESCAPED_EDIT.dispatched,
    } satisfies ToolRequest;
    const batches: ToolRequest[][] =
      (selected.endsWith("-stall") && !selected.startsWith("mixed")) ||
      selected === "rejection-false" ||
      selected === "rejection-absent" ||
      selected === "inconsistent-dispatch"
        ? [[{ ...write, wireName: "bash" }]]
        : selected === "native-rejection" || selected === "foreign-rejection"
          ? [
              [
                {
                  ...write,
                  wireName: selected === "native-rejection" ? "Bash" : "mcp__foreign__write",
                },
              ],
            ]
          : selected === "mixed-stall" || selected === "mixed-delayed"
            ? [
                [
                  write,
                  { ...write, id: randomUUID(), wireName: "bash" },
                  { ...write, id: randomUUID(), arguments: SERIALIZED_WRITE_ARGS },
                ],
              ]
            : selected === "rejection-loop"
              ? Array.from({ length: 9 }, () => [{ ...write, id: randomUUID(), wireName: "bash" }])
              : selected === "missing-rejection"
                ? [[{ ...write, id: randomUUID(), wireName: "bash" }], [write]]
                : selected === "correction"
                  ? [[{ ...write, id: randomUUID(), wireName: "bash" }], [write]]
                  : selected === "all-invalid"
                    ? [[{ ...write, wireName: "bash" }]]
                    : selected === "mixed-correction"
                      ? [
                          [
                            write,
                            { ...write, id: randomUUID(), wireName: "bash" },
                            { ...write, id: randomUUID(), arguments: SERIALIZED_WRITE_ARGS },
                          ],
                          [read],
                        ]
                      : selected === "denied-correction"
                        ? [
                            [protectedRead],
                            [{ ...write, id: randomUUID(), wireName: "bash" }],
                            [write],
                          ]
                        : selected === "skill-files"
                          ? [
                              [{ ...read, arguments: SKILL_READ_ARGS }],
                              [{ ...protectedRead, arguments: PROTECTED_SKILL_ARGS }],
                            ]
                          : selected === "pipeline"
                            ? [[write], [read]]
                            : selected === "secret-tool"
                              ? [[read]]
                              : selected === "serialized"
                                ? [
                                    [
                                      write,
                                      {
                                        ...write,
                                        id: randomUUID(),
                                        arguments: SERIALIZED_WRITE_ARGS,
                                      },
                                    ],
                                  ]
                                : selected === "quota-after-tool" || selected.endsWith("progress")
                                  ? [[write]]
                                  : selected === "slow-batch"
                                    ? [
                                        [
                                          write,
                                          {
                                            ...write,
                                            id: randomUUID(),
                                            arguments: { ...WRITE_ARGS, path: "sibling.txt" },
                                          },
                                        ],
                                      ]
                                    : selected === "parallel"
                                      ? [
                                          [
                                            write,
                                            {
                                              ...write,
                                              id: randomUUID(),
                                              arguments: { ...WRITE_ARGS, path: "sibling.txt" },
                                            },
                                            protectedRead,
                                          ],
                                        ]
                                      : selected === "denied"
                                        ? [[protectedRead]]
                                        : selected === "parked" ||
                                            selected === "unfolded-steering" ||
                                            selected === "steering-ignored-result" ||
                                            selected === "stalled-steering" ||
                                            selected === "refused-steering" ||
                                            selected === "foreign-lifecycle"
                                          ? [[write]]
                                          : selected === "missing-meta"
                                            ? [[write]]
                                            : selected === "escaped-dispatch"
                                              ? [[write, escapedWrite], [escapedEdit]]
                                              : selected === "altered-dispatch"
                                                ? [
                                                    [
                                                      write,
                                                      {
                                                        ...escapedWrite,
                                                        dispatchedArguments: WRITE_ARGS,
                                                      },
                                                    ],
                                                  ]
                                                : selected === "misdecoded-dispatch"
                                                  ? [
                                                      [
                                                        write,
                                                        {
                                                          ...escapedWrite,
                                                          dispatchedArguments: MISDECODED_WRITE,
                                                        },
                                                      ],
                                                    ]
                                                  : [];
    let latestProgress: Extract<SDKMessage, { type: "tool_progress" }> | undefined;
    for (const batch of batches) {
      observation.batches.push(structuredClone(batch));
      const currentClient: Client | undefined = client;
      assert(currentClient);
      const replies = new Map<string, Promise<CallToolResult>>();
      // Reverse dispatch order and delay one request until after the final streamed block.
      const dispatch = ({ call }: { call: ToolRequest }) => {
        if (call.wireName) return; // CLI rejects unknown names without MCP dispatch.
        const reply = currentClient
          .callTool({
            name: call.name,
            arguments: call.dispatchedArguments ?? call.arguments,
            ...(selected === "missing-meta" ? {} : { _meta: { "claudecode/toolUseId": call.id } }),
          })
          .then((value) => {
            const result = CallToolResultSchema.parse(value);
            if (
              result.content.some(
                (part) => part.type === "text" && part.text === CANCELLED_QUERY_TEXT,
              ) &&
              options.abortController?.signal.aborted !== true
            )
              observation.liveCancelledReplies++;
            // MCP transport resolves independently of the paused SDK event
            // iterator (and of Pi's public provider-stream observers).
            observation.deliveredToolIds.push(call.id);
            observation.inputsAtDelivery ??= observation.inputs.length;
            return result;
          });
        // A malformed dispatch may be rejected before stream normalization notices it.
        void reply.catch(() => undefined);
        replies.set(call.id, reply);
      };
      // slow-batch dispatches each earlier call as its block stops, like the CLI, and
      // delays the last one, whose input streams slowly.
      const delayed: ToolRequest | undefined = selected === "slow-batch" ? batch.at(-1) : batch[0];
      if (selected !== "serialized" && selected !== "slow-batch") {
        for (const call of batch.toReversed().filter((entry) => entry !== delayed))
          dispatch({ call });
      }
      const id = randomUUID();
      yield start({ id, sessionId, model });
      for (const [index, call] of batch.entries()) {
        const block = {
          type: "tool_use",
          id: call.id,
          name: call.wireName ?? sdkToolName({ name: call.name }),
          input: call.arguments,
        } satisfies Extract<Parameters<typeof apiMessage>[0]["content"], unknown[]>[number];
        yield frame({
          sessionId,
          event: { type: "content_block_start", index, content_block: { ...block, input: {} } },
        });
        // Claude streams a long tool input while an already-dispatched sibling waits,
        // for longer than Pi's MCP dispatch deadline.
        if (selected === "slow-batch" && index === batch.length - 1)
          await new Promise<void>((resolve) => setTimeout(resolve, SLOW_BATCH_STREAM_MS));
        yield frame({
          sessionId,
          event: {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) },
          },
        });
        yield {
          type: "assistant",
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          message: apiMessage({ id, model, content: [block] }),
        };
        yield frame({ sessionId, event: { type: "content_block_stop", index } });
        if (selected === "slow-batch" && call !== delayed) dispatch({ call });
      }
      assert(delayed);
      // Dispatch asynchronously: real Claude MCP calls and model event delivery are independent.
      if (selected === "inconsistent-dispatch") {
        const permission: Observation["permissions"][number] = await options.canUseTool(
          sdkToolName({ name: delayed.name }),
          delayed.arguments,
          { ...permissionInfo, mcpServer: { name: MCP_NAME, source: "sdk" } },
        );
        observation.permissions.push(permission);
        assert.equal(permission?.behavior, "allow");
        dispatch({ call: { ...delayed, wireName: undefined } });
        // Complete the actual transport request before batch acceptance.
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      } else queueMicrotask(() => dispatch({ call: delayed }));
      yield* finish({ sessionId, tool: true });
      for (const call of batch.filter(
        (call) =>
          call.wireName &&
          selected !== "missing-rejection" &&
          selected !== "mixed-stall" &&
          selected !== "mixed-delayed",
      )) {
        yield {
          type: "user",
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: call.id,
                ...(selected === "rejection-absent"
                  ? {}
                  : { is_error: selected !== "rejection-false" }),
                content: `Error: No such tool available: ${call.wireName}`,
              },
            ],
          },
        } satisfies SDKUserMessage;
      }
      const postResultHeartbeat =
        selected === "post-hook-heartbeat-progress" ||
        selected === "failed-hook-heartbeat-progress";
      if (selected.endsWith("progress")) {
        latestProgress = {
          type: "tool_progress",
          tool_use_id: selected === "foreign-progress" ? randomUUID() : delayed.id,
          tool_name: sdkToolName({
            name: selected.startsWith("wrong-name-") ? READ_DEFINITION.name : delayed.name,
          }),
          parent_tool_use_id: selected === "subagent-progress" ? randomUUID() : null,
          session_id: selected.startsWith("wrong-session-") ? randomUUID() : sessionId,
          elapsed_time_seconds: 5,
          uuid: randomUUID(),
          ...(selected === "native-task-progress" ? { task_id: randomUUID() } : {}),
          ...(selected === "native-subagent-progress" ? { subagent_type: "native-fixture" } : {}),
        } satisfies SDKMessage;
        if (selected.includes("heartbeat")) {
          const parent: ToolRequest["id"] =
            selected === "foreign-heartbeat-progress" ? randomUUID() : delayed.id;
          const hookEvent: HookEvent | undefined =
            selected === "post-hook-heartbeat-progress"
              ? "PostToolUse"
              : selected === "failed-hook-heartbeat-progress"
                ? "PostToolUseFailure"
                : selected === "hook-heartbeat-progress" ||
                    selected === "mismatched-hook-heartbeat-progress"
                  ? "PreToolUse"
                  : undefined;
          const counter: string =
            selected === "leading-zero-heartbeat-progress"
              ? "01"
              : selected === "nonnumeric-heartbeat-progress"
                ? "x"
                : selected === "empty-counter-heartbeat-progress"
                  ? ""
                  : "0";
          latestProgress = {
            ...latestProgress,
            heartbeat: true,
            parent_tool_use_id: parent,
            tool_use_id:
              selected === "forged-heartbeat-progress"
                ? randomUUID()
                : hookEvent
                  ? `hook-${hookEvent}-${parent}-heartbeat-${counter}`
                  : `${parent}-heartbeat-${counter}`,
            tool_name:
              selected === "mismatched-hook-heartbeat-progress"
                ? "PostToolUse"
                : (hookEvent ?? latestProgress.tool_name),
            ...(selected === "native-task-heartbeat-progress" ? { task_id: "" } : {}),
            // CLI 2.1.339 field absent from the SDK type; the malformed case nests a payload.
            ...(selected === "timestamped-heartbeat-progress"
              ? { written_at: new Date(0).toISOString() }
              : selected === "malformed-timestamp-heartbeat-progress"
                ? { written_at: { payload: "nested" } }
                : {}),
          };
        }
        if (!postResultHeartbeat) yield latestProgress;
      }
      for (const call of (selected === "serialized" ? batch : batch.toReversed()).filter(
        (call) => !call.wireName,
      )) {
        if (selected === "serialized" && call !== delayed) dispatch({ call });
        const reply = replies.get(call.id);
        assert(reply, "fake failed to dispatch its MCP request");
        const received = yield* untilSettled({ promise: reply });
        observation.results.push({ id: call.id, result: received });
        observation.wireHistory.push(JSON.stringify(received));
      }
      if (postResultHeartbeat) {
        assert(latestProgress, "post-result heartbeat fixture missing progress");
        assert(
          observation.deliveredToolIds.length > 0,
          "post-result heartbeat requires delivered replies",
        );
        yield latestProgress;
      }
      if (observation.closed) return;
      if (inputViolation) throw inputViolation;
      if (selected === "steering-ignored-result") {
        // The CLI ends the turn after the results without taking the steering.
        yield result({ sessionId });
        return;
      }
      // The CLI folds queued messages in after the batch's results, before its
      // next model request: the native session keeps each as a queued_command
      // attachment after the last tool result, and Claude receives it inside that
      // result (/tmp/pi-cache-audit/fold-probe2-native.jsonl).
      // The CLI reports commands it enqueues itself (here a scheduled trigger)
      // under a fresh uuid, without a queued frame.
      if (selected === "foreign-lifecycle") {
        const internal = randomUUID();
        yield lifecycle({ command: internal, state: "started" });
        yield lifecycle({ command: internal, state: "completed" });
      }
      if (selected !== "unfolded-steering") {
        for (const message of queuedInputs.splice(0)) {
          assert(message.uuid);
          const toolResult = observation.wireHistory.pop();
          observation.wireHistory.push(
            JSON.stringify({ toolResult, queued_command: message.message.content }),
          );
          if (replays) yield replay({ message });
          yield lifecycle({ command: message.uuid, state: "started" });
          folded.push(message.uuid);
        }
      }
      if (selected === "mixed-delayed") {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        const rejected = batch.find((call) => call.wireName);
        assert(rejected);
        yield {
          type: "user",
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: rejected.id,
                is_error: true,
                content: "No such tool available",
              },
            ],
          },
        } satisfies SDKUserMessage;
      }
      if (selected.endsWith("-stall")) {
        if (selected === "start-stall") yield start({ id: randomUUID(), sessionId, model });
        else if (selected !== "mixed-stall")
          yield* textEvents({ sessionId, model, thinking: selected === "thinking-stall" });
        await stopped.promise;
        return;
      }
    }
    const quotaFailure = selected === "quota" || selected === "quota-after-tool";
    if (quotaFailure || selected === "paid-overage") {
      yield {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          rateLimitType: "five_hour",
          ...(quotaFailure
            ? {
                overageStatus: "rejected",
                isUsingOverage: false,
                overageDisabledReason: "out_of_credits",
              }
            : { overageStatus: "allowed", isUsingOverage: true }),
        },
        uuid: randomUUID(),
        session_id: sessionId,
      } satisfies SDKMessage;
      if (quotaFailure) {
        yield result({ sessionId, error: "Claude quota exceeded" });
        return;
      }
    }
    if (selected === "transient") {
      yield result({ sessionId, error: "overloaded: temporary service failure" });
      return;
    }
    if (selected === "auth") {
      yield result({ sessionId, error: "authentication_failed: sign in to Claude" });
      return;
    }
    if (selected === "malformed") {
      yield start({ id: randomUUID(), sessionId, model });
      yield frame({
        sessionId,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: randomUUID(),
            name: sdkToolName({ name: WRITE_DEFINITION.name }),
            input: {},
          },
        },
      });
      yield frame({
        sessionId,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "{invalid" },
        },
      });
      yield frame({ sessionId, event: { type: "content_block_stop", index: 0 } });
      return;
    }
    if (selected === "completed-empty-restart" || selected === "unfinished-restart") {
      yield start({ id: randomUUID(), sessionId, model });
      yield* finish({ sessionId }).filter(
        (event) => selected === "completed-empty-restart" || event.event.type !== "message_stop",
      );
    }
    // Observed from SDK 0.3.341 when its stream watchdog abandons a stalled response
    // (StreamSuspended / idle timeout): the open thinking block and the message are
    // closed without a signature or message_delta, then the request is retried.
    if (selected === "abandoned-streamed-retry" || selected === "abandoned-unstreamed-retry") {
      yield start({ id: randomUUID(), sessionId, model });
      yield frame({
        sessionId,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
      });
      yield frame({ sessionId, event: { type: "content_block_stop", index: 0 } });
      yield frame({ sessionId, event: { type: "message_stop" } });
    }
    // Observed from SDK 0.3.341 when the stall comes after a completed block, inside
    // a tool call: the open tool block gets no content_block_stop, the message stops
    // without message_delta, and the CLI asks Claude to continue from the completed
    // blocks (here a confirmed text block) while it forwards keepalive pings.
    if (selected === "abandoned-tool-continuation") {
      const id = randomUUID();
      yield start({ id, sessionId, model });
      yield frame({
        sessionId,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "", citations: null },
        },
      });
      yield frame({
        sessionId,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: IN_FLIGHT_TEXT },
        },
      });
      yield {
        type: "assistant",
        uuid: randomUUID(),
        session_id: sessionId,
        parent_tool_use_id: null,
        message: apiMessage({
          id,
          model,
          content: [{ type: "text", text: IN_FLIGHT_TEXT, citations: null }],
        }),
      } satisfies SDKAssistantMessage;
      yield frame({ sessionId, event: { type: "content_block_stop", index: 0 } });
      yield frame({
        sessionId,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: randomUUID(),
            name: sdkToolName({ name: WRITE_DEFINITION.name }),
            input: {},
          },
        },
      });
      yield frame({
        sessionId,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"path":"hand' },
        },
      });
      yield frame({ sessionId, event: { type: "message_stop" } });
      yield {
        type: "user",
        uuid: randomUUID(),
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "text", text: CUT_OFF_CONTINUATION_PROMPT }] },
      } satisfies SDKUserMessage;
      yield ping();
    }
    if (selected === "completed-thinking-restart" || selected === "completed-text-restart")
      yield* textEvents({
        sessionId,
        model,
        thinking: selected === "completed-thinking-restart",
        text: selected === "completed-text-restart" ? IN_FLIGHT_TEXT : "",
      });
    if (selected === "thinking" || selected === "progress")
      yield {
        type: "system",
        subtype: "thinking_tokens",
        estimated_tokens: 123456,
        estimated_tokens_delta: 123456,
        uuid: randomUUID(),
        session_id: sessionId,
      } satisfies SDKMessage;
    if (selected === "commands-changed")
      yield {
        type: "system",
        subtype: "commands_changed",
        commands: [{ name: "review", description: "Review a pull request", argumentHint: "" }],
        uuid: randomUUID(),
        session_id: sessionId,
      } satisfies SDKMessage;
    let final: Extract<SDKMessage, { type: "assistant" }> | undefined;
    for (const event of textEvents({
      sessionId,
      model,
      thinking: selected === "thinking" || selected === "abandoned-streamed-retry",
      ...(selected === "empty" ? { text: "" } : {}),
    })) {
      // The SDK can deliver the retry only as completed assistant messages.
      if (selected === "abandoned-unstreamed-retry" && event.type === "stream_event") continue;
      if (event.type === "assistant") final = event;
      yield event;
      if (
        (selected === "stale-progress" || selected === "stale-heartbeat-progress") &&
        event.type === "stream_event" &&
        event.event.type === "message_start"
      ) {
        assert(latestProgress, "stale progress fixture requires a completed tool batch");
        yield { ...latestProgress, uuid: randomUUID() };
      }
    }
    if (selected !== "eof") {
      assert(final, "fake completed a turn without a native assistant entry");
      const last = final.uuid;
      observation.nativeLast = last;
      // A fork leaves the original's turns untouched; a plain resume extends them.
      nativeSessions.set(sessionId, [
        ...resumedTurns,
        { wire: [...observation.wireHistory], last },
      ]);
      // Like the CLI, persist the session where Claude keeps runtime-written sessions,
      // with a record the startup schema check accepts.
      const record = parseOrThrow({
        schema: NativeRecordSchema,
        value: {
          type: "assistant",
          uuid: last,
          parentUuid: null,
          sessionId,
          timestamp: new Date().toISOString(),
          // Native records keep text blocks without the SDK event's citations field.
          message: {
            ...final.message,
            content: final.message.content.map((block) =>
              block.type === "text" ? { type: "text", text: block.text } : block,
            ),
          },
        },
        source: "SDK fake native session record",
      });
      // Like the CLI, default to ~/.claude when no config directory is passed.
      const configDir = options.env?.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
      const outside = relative(realpathSync(tmpdir()), configDir);
      assert(
        outside && !outside.startsWith("..") && !isAbsolute(outside),
        "SDK fake must write native sessions under a temporary test root",
      );
      const project = join(configDir, CLAUDE_PROJECTS_DIRECTORY, FAKE_PROJECT);
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, `${sessionId}.jsonl`), `${JSON.stringify(record)}\n`);
      for (const command of folded) yield lifecycle({ command, state: "completed" });
      yield result({ sessionId });
    }
  })();
  return Object.assign(generator, {
    interrupt: async () => {
      // SDK 0.3.293 interrupt() writes a control request; its transport rejects
      // writes after abort. Keep this network-free double faithful to that rule.
      if (options.abortController?.signal.aborted) throw new Error("Operation aborted");
      observation.interrupted = true;
      if (interrupt === "reject") throw new Error(INTERRUPT_FAILURE);
      if (interrupt === "hang") await new Promise<void>(() => {});
      stopped.resolve();
      return undefined;
    },
    close: () => {
      observation.closed = true;
      stopped.resolve();
      void client?.close();
    },
    setPermissionMode: unsupported,
    setMcpPermissionModeOverride: unsupported,
    setModel: unsupported,
    setMaxThinkingTokens: unsupported,
    applyFlagSettings: unsupported,
    updateSettings: unsupported,
    initializationResult: unsupported,
    reinitialize: unsupported,
    supportedCommands: unsupported,
    supportedModels: unsupported,
    supportedAgents: unsupported,
    mcpServerStatus: unsupported,
    getContextUsage: unsupported,
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (
      request: Parameters<Query["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"]>[0],
    ) => {
      assert.equal(selected, "usage");
      assert.equal(request?.skipBehaviors, true);
      assert(observation.accountChecked);
      assert.equal(options.persistSession, false);
      assert.equal(options.resume, undefined);
      assert.deepEqual(options.tools, []);
      assert.equal(options.strictMcpConfig, true);
      assert.equal(options.mcpServers, undefined);
      assert.equal(observation.inputs.length, 0);
      return {
        session: {
          total_cost_usd: 0,
          total_api_duration_ms: 0,
          total_duration_ms: 0,
          total_lines_added: 0,
          total_lines_removed: 0,
          model_usage: {},
        },
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 100, resets_at: "2026-12-04T20:00:00Z" },
          seven_day: { utilization: 24, resets_at: null },
          extra_usage: {
            is_enabled: true,
            monthly_limit: null,
            used_credits: null,
            utilization: 8,
          },
        },
        behaviors: null,
      } satisfies SDKControlGetUsageResponse;
    },
    readFile: unsupported,
    reloadPlugins: unsupported,
    reloadSkills: unsupported,
    reloadOutputStyles: unsupported,
    accountInfo: async () => {
      observation.accountChecked = true;
      if (failure === "pending") await stopped.promise;
      if (failure) throw new Error("dummy-account-initialization-secret");
      return metadata;
    },
    rewindFiles: unsupported,
    seedReadState: unsupported,
    reconnectMcpServer: unsupported,
    toggleMcpServer: unsupported,
    readMcpResource: unsupported,
    setMcpServers: unsupported,
    streamInput: unsupported,
    stopTask: unsupported,
    backgroundTasks: unsupported,
  }) satisfies Query;
};
