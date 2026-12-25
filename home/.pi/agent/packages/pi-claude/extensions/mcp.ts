import type { HookEvent, Options, SDKToolProgressMessage } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { Tool, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { parseJson, schemaMismatches, validateJsonObject } from "./validation.ts";
import { isDeepStrictEqual } from "node:util";

export const MCP_NAME = "pi";
export const CANCELLED_QUERY_TEXT = "Pi cancelled the Claude query";
export const MALFORMED_HEARTBEAT_ERROR = "pi-claude: malformed owned-tool heartbeat identity";
export function sdkToolName({ name }: { name: string }) {
  return `mcp__${MCP_NAME}__${name}`;
}
const ObjectSchema = Type.Object(
  {
    type: Type.Literal("object"),
    properties: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    required: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: true },
);
// CLI 2.1.332 emits these informational frames during guarded work/approval.
// Strict shape excludes native task/subagent and REPL payloads, even if empty.
const SDK_HEARTBEAT_FIELDS = {
  type: Type.Literal("tool_progress"),
  tool_use_id: Type.String(),
  tool_name: Type.String(),
  parent_tool_use_id: Type.String({ minLength: 1 }),
  elapsed_time_seconds: Type.Integer({ minimum: 0 }),
  heartbeat: Type.Literal(true),
  session_id: Type.String({ minLength: 1 }),
  uuid: Type.String({ minLength: 1 }),
} satisfies { [Key in keyof SDKToolProgressMessage]?: TSchema };
const HeartbeatSchema = Type.Object(
  {
    ...SDK_HEARTBEAT_FIELDS,
    // CLI 2.1.339 adds this field, which SDK 0.3.293 does not declare. Its value
    // type was not observable offline; accept only a bounded scalar timestamp.
    written_at: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Number()])),
  },
  { additionalProperties: false },
);
const TOOL_HOOK_EVENTS = new Set<string>([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
] satisfies readonly HookEvent[]);

type Pending = {
  name: string;
  arguments: ReturnType<typeof validateJsonObject>;
  resolve: (result: CallToolResult) => void;
};

const ESCAPED_CODE_UNIT = /\\u[0-9a-f]{4}/gi;
/** Arguments with literal `\uXXXX` text decoded in every string value. */
function decodeEscapedText({ value }: { value: unknown }): unknown {
  if (typeof value === "string")
    return value.replace(ESCAPED_CODE_UNIT, (escape) =>
      String.fromCharCode(Number.parseInt(escape.slice(2), 16)),
    );
  if (Array.isArray(value)) return value.map((item) => decodeEscapedText({ value: item }));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, decodeEscapedText({ value: item })]),
    );
  return value;
}
/** Whether a dispatch carries the streamed arguments. CLI 2.1.341 decodes some
 * literal `\uXXXX` text (such as U+00A0, but not U+2028) before dispatching,
 * so both sides are compared decoded. That deliberately accepts any escape on
 * either side rather than copy the CLI's list, which is safe because Pi runs,
 * and Guard checks, only the streamed arguments. */
function sameArguments({ streamed, dispatched }: { streamed: unknown; dispatched: unknown }) {
  return isDeepStrictEqual(
    decodeEscapedText({ value: streamed }),
    decodeEscapedText({ value: dispatched }),
  );
}
type Entry = { block: ToolCall; call?: Pending; result?: CallToolResult; dispatched: boolean };

/** Streamed batches and MCP dispatch are independent. In particular, a
 * mutating MCP client may await A's result before dispatching sibling B. */
export function createRendezvous({
  tools,
  fail,
  onComplete,
}: {
  tools: Tool[];
  fail: ({ error }: { error: Error }) => void;
  onComplete: () => void;
}) {
  const server = new McpServer(
    { name: MCP_NAME, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const definitions = tools.map((tool) => {
    const inputSchema = parseJson({
      text: JSON.stringify(tool.parameters),
      schema: ObjectSchema,
      source: `${tool.name} input schema`,
    });
    for (const key of ["anyOf", "oneOf", "allOf"])
      if (key in inputSchema)
        throw new Error(`pi-claude: ${tool.name} has unsupported root ${key}`);
    return { name: tool.name, description: tool.description, inputSchema };
  });
  const early = new Map<string, Pending>();
  // Ownership outlives result-promise release: an already-received progress
  // event may still be awaiting Pi's observer while tool results are delivered.
  // Retain names/IDs for only this batch, until the next assistant message.
  const progressOwnership = new Map<string, string>();
  let batch: Map<string, Entry> | undefined;
  // Claude dispatches a tool as soon as its block streams, while later siblings
  // may still be streaming; the batch is known only once the message stops.
  let streaming = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function deadline() {
    clearTimeout(timer);
    timer = setTimeout(
      () => fail({ error: new Error("pi-claude: timed out matching Claude MCP tool dispatch") }),
      10_000,
    );
  }
  function match({ entry, call }: { entry: Entry; call: Pending }) {
    if (
      entry.dispatched ||
      entry.block.name !== call.name ||
      !sameArguments({ streamed: entry.block.arguments, dispatched: call.arguments })
    )
      throw new Error("pi-claude: SDK MCP dispatch does not match the streamed tool batch");
    entry.dispatched = true;
    entry.call = call;
  }
  function release() {
    if (!batch) return;
    for (const entry of batch.values()) {
      if (entry.call && entry.result) {
        entry.call.resolve(entry.result);
        entry.call = undefined;
      }
    }
    if ([...batch.values()].every((entry) => entry.dispatched && entry.result && !entry.call)) {
      clearTimeout(timer);
      batch = undefined;
      onComplete();
    }
  }
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: definitions }));
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      if (closed) throw new Error("pi-claude: MCP query is closed");
      const { name } = request.params;
      if (!tools.some((tool) => tool.name === name))
        throw new Error(`pi-claude: unexpected MCP tool ${name}`);
      const id = request.params._meta?.["claudecode/toolUseId"];
      if (typeof id !== "string" || !id || early.has(id))
        throw new Error("pi-claude: missing or duplicate Claude MCP tool-use ID");
      const args = validateJsonObject({
        value: request.params.arguments,
        source: "MCP tool arguments",
      });
      return await new Promise<CallToolResult>((resolve) => {
        const call = { name, arguments: args, resolve };
        if (batch) {
          const entry = batch.get(id);
          if (!entry) throw new Error("pi-claude: SDK dispatched an unexpected tool-use ID");
          match({ entry, call });
          release();
        } else {
          early.set(id, call);
          if (!streaming) deadline();
        }
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("pi-claude: MCP dispatch failed");
      fail({ error: failure });
      throw failure;
    }
  });
  return {
    config: { type: "sdk", name: MCP_NAME, instance: server } satisfies NonNullable<
      Options["mcpServers"]
    >[string],
    expect({ batch: blocks }: { batch: ToolCall[] }) {
      if (closed || batch || progressOwnership.size)
        throw new Error("pi-claude: overlapping MCP tool batches");
      if (!blocks.length || new Set(blocks.map((block) => block.id)).size !== blocks.length)
        throw new Error("pi-claude: empty batch or duplicate SDK tool-use IDs");
      const next = new Map<string, Entry>(
        blocks.map((block) => [block.id, { block, dispatched: false }]),
      );
      for (const [id, call] of early) {
        const entry = next.get(id);
        if (!entry)
          throw new Error("pi-claude: SDK MCP dispatch does not match the streamed tool batch");
        match({ entry, call });
      }
      early.clear();
      clearTimeout(timer);
      batch = next;
      for (const block of blocks) progressOwnership.set(block.id, block.name);
      // Do not wait for handlers: Pi guards execute the complete model batch.
      // No deadline runs while legitimate tool execution/approval is pending.
    },
    /** Validate a complete result batch; `commit` then releases it to Claude. */
    prepareDelivery({ results }: { results: ToolResultMessage[] }) {
      if (closed || !batch || results.length !== batch.size)
        throw new Error("pi-claude: incomplete Pi tool-result batch");
      const ids = new Set<string>();
      const deliveries = results.map((result) => {
        const entry = batch?.get(result.toolCallId);
        if (
          !entry ||
          entry.result ||
          entry.block.name !== result.toolName ||
          ids.has(result.toolCallId)
        )
          throw new Error("pi-claude: unexpected Pi tool result");
        ids.add(result.toolCallId);
        const content = result.content.map((block) =>
          block.type === "text"
            ? ({ type: "text", text: block.text } satisfies CallToolResult["content"][number])
            : ({
                type: "image",
                data: block.data,
                mimeType: block.mimeType,
              } satisfies CallToolResult["content"][number]),
        );
        return { entry, result: { content, isError: result.isError } satisfies CallToolResult };
      });
      return {
        commit() {
          if (closed)
            throw new Error("pi-claude: Claude query closed before tool results were delivered");
          for (const delivery of deliveries) delivery.entry.result = delivery.result;
          deadline();
          release();
        },
      };
    },
    assertProgress({ event }: { event: SDKToolProgressMessage }) {
      let id = event.tool_use_id;
      let hook = false;
      if (event.parent_tool_use_id !== null) {
        if (!Value.Check(HeartbeatSchema, event)) {
          // Field names and failed rules identify a changed CLI heartbeat shape.
          throw new Error(
            `pi-claude: parent-marked tool progress is not an approved heartbeat (schema mismatch: ${schemaMismatches({ schema: HeartbeatSchema, value: event })}). Values are omitted.`,
          );
        }
        id = event.parent_tool_use_id;
        hook = TOOL_HOOK_EVENTS.has(event.tool_name);
        const prefix = hook ? `hook-${event.tool_name}-${id}-heartbeat-` : `${id}-heartbeat-`;
        if (
          !event.tool_use_id.startsWith(prefix) ||
          !/^(0|[1-9][0-9]*)$/.test(event.tool_use_id.slice(prefix.length))
        )
          throw new Error(MALFORMED_HEARTBEAT_ERROR);
      }
      const pendingName = progressOwnership.get(id) ?? early.get(id)?.name;
      if (!pendingName || (!hook && event.tool_name !== sdkToolName({ name: pendingName })))
        throw new Error("pi-claude: SDK tool progress does not belong to a pending Pi tool");
    },
    beginAssistantMessage() {
      progressOwnership.clear();
      streaming = true;
    },
    /** The streamed batch is complete: early dispatch must now be matched within the deadline. */
    endAssistantMessage() {
      streaming = false;
      if (early.size) deadline();
    },
    assertComplete() {
      if (batch || early.size)
        throw new Error("pi-claude: SDK continued with unresolved MCP dispatch");
    },
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      const cancelled = {
        content: [{ type: "text", text: CANCELLED_QUERY_TEXT }],
        isError: true,
      } satisfies CallToolResult;
      for (const call of early.values()) call.resolve(cancelled);
      for (const entry of batch?.values() ?? []) entry.call?.resolve(cancelled);
      early.clear();
      progressOwnership.clear();
      batch = undefined;
      await server.close();
    },
  };
}
