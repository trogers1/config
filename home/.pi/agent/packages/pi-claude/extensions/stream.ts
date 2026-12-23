import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  createAssistantMessageEventStream,
  calculateCost,
  type AssistantMessage,
  type Model,
  type Tool,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { parseArguments, validateJsonObject } from "./validation.ts";
import { sdkToolName } from "./mcp.ts";

export function createOutput({ model, tools }: { model: Model<string>; tools: Tool[] }) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    stopReason: "pending",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  // `confirmed`: the SDK emitted its completed assistant message for this block.
  // `rejectedId`: the tool ID of an unadvertised tool block (index -1).
  type BlockState = {
    index: number;
    json: string;
    ended: boolean;
    confirmed: boolean;
    sdkType: string;
    rejectedId?: string;
  };
  const indexes = new Map<number, BlockState>();
  const rejected = new Map<string, string>();
  let priorUsage = structuredClone(message.usage);
  let started = false;
  let apiStarted = false;
  let stopped = false;
  // A real API response always sends message_delta before message_stop. When the
  // SDK abandons a stalled stream (system sleep, idle timeout, connection reset)
  // it ends the message without one: open text and thinking blocks get a
  // synthetic content_block_stop, an open tool block gets none. It then retries
  // the request, or asks Claude to continue from the blocks that survived. Its
  // native transcript keeps only the blocks it confirmed with an assistant
  // message, so Pi keeps only those and drops the rest (an unsigned thinking
  // block or partial tool call would otherwise poison every later replay).
  let delivered = false;
  let abandoned = false;
  let latest: BlockState | undefined;
  let terminal = false;
  let stopReason: "stop" | "length" | "toolUse" = "stop";

  function start() {
    if (started) return;
    started = true;
    stream.push({ type: "start", partial: message });
  }
  function price() {
    const usage = message.usage;
    usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    calculateCost(model, usage);
  }
  /** Discard an abandoned response's blocks that the SDK never confirmed. */
  function abandon() {
    abandoned = true;
    const states = [...indexes.values()];
    if (states.some((state) => state.confirmed && state.sdkType === "tool_use"))
      throw new Error("pi-claude: Claude abandoned a response after completing a tool call");
    const dropped = new Set(
      states.filter((state) => !state.confirmed && state.index !== -1).map((state) => state.index),
    );
    for (const state of states)
      if (!state.confirmed && state.rejectedId) rejected.delete(state.rejectedId);
    message.content = message.content.filter((_, index) => !dropped.has(index));
  }
  function event({ event }: { event: SDKPartialAssistantMessage["event"] }) {
    if (terminal) throw new Error("pi-claude: received SDK content after Pi stream completion");
    start();
    // A keepalive the SDK forwards while it waits on a retried request; it is
    // absent from the typed stream-event union.
    const kind: string = event.type;
    if (kind === "ping") return;
    switch (event.type) {
      case "message_start": {
        if (apiStarted && !stopped)
          throw new Error("pi-claude: SDK restarted an unfinished assistant response");
        if (event.message.content.length)
          throw new Error("pi-claude: SDK message_start unexpectedly included completed content");
        // A native turn can contain multiple completed assistant responses before
        // its SDK result (including empty/thinking-only continuations). Keep all
        // blocks and usage; only a fully stopped response may start a successor.
        if (apiStarted) priorUsage = structuredClone(message.usage);
        indexes.clear();
        stopped = false;
        delivered = false;
        abandoned = false;
        latest = undefined;
        apiStarted = true;
        message.rawStopReason = undefined;
        message.responseId = event.message.id;
        message.responseModel = event.message.model;
        message.usage.input = priorUsage.input + event.message.usage.input_tokens;
        message.usage.output = priorUsage.output + event.message.usage.output_tokens;
        message.usage.cacheRead =
          priorUsage.cacheRead + (event.message.usage.cache_read_input_tokens ?? 0);
        message.usage.cacheWrite =
          priorUsage.cacheWrite + (event.message.usage.cache_creation_input_tokens ?? 0);
        const hour = event.message.usage.cache_creation?.ephemeral_1h_input_tokens;
        if (hour !== undefined || priorUsage.cacheWrite1h !== undefined)
          message.usage.cacheWrite1h = (priorUsage.cacheWrite1h ?? 0) + (hour ?? 0);
        price();
        break;
      }
      case "content_block_start": {
        if (!apiStarted || stopped || indexes.has(event.index))
          throw new Error("pi-claude: invalid SDK block start");
        const block = event.content_block;
        const index = message.content.length;
        latest = { index, json: "", ended: false, confirmed: false, sdkType: block.type };
        indexes.set(event.index, latest);
        switch (block.type) {
          case "text":
            message.content.push({ type: "text", text: "" });
            stream.push({ type: "text_start", contentIndex: index, partial: message });
            if (block.text)
              throw new Error("pi-claude: SDK text block unexpectedly started with content");
            break;
          case "thinking":
            message.content.push({
              type: "thinking",
              thinking: "",
              thinkingSignature: block.signature,
            });
            stream.push({ type: "thinking_start", contentIndex: index, partial: message });
            if (block.thinking)
              throw new Error("pi-claude: SDK thinking block unexpectedly started with content");
            break;
          case "redacted_thinking":
            message.content.push({
              type: "thinking",
              thinking: "",
              thinkingSignature: block.data,
              redacted: true,
            });
            stream.push({ type: "thinking_start", contentIndex: index, partial: message });
            break;
          case "tool_use": {
            if (
              Object.keys(
                validateJsonObject({ value: block.input, source: "SDK tool block start" }),
              ).length
            )
              throw new Error("pi-claude: SDK tool block unexpectedly started with arguments");
            const tool = tools.find((entry) => sdkToolName({ name: entry.name }) === block.name);
            if (!tool) {
              if (rejected.has(block.id)) throw new Error("pi-claude: duplicate rejected tool ID");
              rejected.set(block.id, block.name);
              latest.index = -1;
              latest.rejectedId = block.id;
              break;
            }
            message.content.push({
              type: "toolCall",
              id: block.id,
              name: tool.name,
              arguments: {},
            });
            stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
            break;
          }
          default:
            throw new Error(`pi-claude: unsupported SDK content block ${block.type}`);
        }
        break;
      }
      case "content_block_delta": {
        const state = indexes.get(event.index);
        if (!state || state.ended) throw new Error("pi-claude: SDK delta without an open block");
        const delta = event.delta;
        if (state.index === -1) {
          if (delta.type !== "input_json_delta")
            throw new Error("pi-claude: invalid rejected tool delta");
          state.json += delta.partial_json;
          break;
        }
        const block = message.content[state.index];
        if (delta.type === "text_delta" && block.type === "text") {
          block.text += delta.text;
          stream.push({
            type: "text_delta",
            contentIndex: state.index,
            delta: delta.text,
            partial: message,
          });
        } else if (delta.type === "thinking_delta" && block.type === "thinking") {
          block.thinking += delta.thinking;
          stream.push({
            type: "thinking_delta",
            contentIndex: state.index,
            delta: delta.thinking,
            partial: message,
          });
        } else if (delta.type === "signature_delta" && block.type === "thinking") {
          block.thinkingSignature = (block.thinkingSignature ?? "") + delta.signature;
        } else if (delta.type === "input_json_delta" && block.type === "toolCall") {
          state.json += delta.partial_json;
          stream.push({
            type: "toolcall_delta",
            contentIndex: state.index,
            delta: delta.partial_json,
            partial: message,
          });
        } else throw new Error(`pi-claude: unsupported or mismatched SDK delta ${delta.type}`);
        break;
      }
      case "content_block_stop": {
        const state = indexes.get(event.index);
        if (!state || state.ended)
          throw new Error("pi-claude: SDK stopped an unknown or completed block");
        state.ended = true;
        if (state.index === -1) {
          parseArguments({ text: state.json || "{}" });
          break;
        }
        const block = message.content[state.index];
        if (block.type === "text")
          stream.push({
            type: "text_end",
            contentIndex: state.index,
            content: block.text,
            partial: message,
          });
        else if (block.type === "thinking")
          stream.push({
            type: "thinking_end",
            contentIndex: state.index,
            content: block.thinking,
            partial: message,
          });
        else {
          block.arguments = parseArguments({ text: state.json || "{}" });
          stream.push({
            type: "toolcall_end",
            contentIndex: state.index,
            toolCall: block,
            partial: message,
          });
        }
        break;
      }
      case "message_delta": {
        delivered = true;
        message.usage.output = priorUsage.output + event.usage.output_tokens;
        if (event.usage.input_tokens !== undefined && event.usage.input_tokens !== null)
          message.usage.input = priorUsage.input + event.usage.input_tokens;
        if (
          event.usage.cache_read_input_tokens !== undefined &&
          event.usage.cache_read_input_tokens !== null
        )
          message.usage.cacheRead = priorUsage.cacheRead + event.usage.cache_read_input_tokens;
        if (
          event.usage.cache_creation_input_tokens !== undefined &&
          event.usage.cache_creation_input_tokens !== null
        )
          message.usage.cacheWrite =
            priorUsage.cacheWrite + event.usage.cache_creation_input_tokens;
        price();
        const reason = event.delta.stop_reason;
        if (reason === "tool_use") stopReason = "toolUse";
        else if (reason === "max_tokens" || reason === "model_context_window_exceeded")
          stopReason = "length";
        else if (
          reason === "end_turn" ||
          reason === "stop_sequence" ||
          reason === "refusal" ||
          reason === null
        )
          stopReason = "stop";
        else throw new Error(`pi-claude: unexpected SDK stop reason ${reason}`);
        message.rawStopReason = reason ?? undefined;
        break;
      }
      case "message_stop":
        if (!apiStarted || stopped) throw new Error("pi-claude: incomplete SDK assistant response");
        if (!delivered) abandon();
        else if ([...indexes.values()].some((block) => !block.ended))
          throw new Error("pi-claude: incomplete SDK assistant response");
        stopped = true;
        break;
      default:
        throw new Error("pi-claude: unsupported SDK stream event");
    }
  }
  return {
    stream,
    message,
    rejected,
    event,
    get terminal() {
      return terminal;
    },
    get stopped() {
      return stopped;
    },
    /** The SDK abandoned the latest response; its unconfirmed blocks were discarded. */
    get abandoned() {
      return abandoned;
    },
    /**
     * Record the SDK's completed assistant message for the block streaming now.
     * The SDK emits one per completed block, before its content_block_stop.
     * Anything else confirms nothing, so an abandoned response would drop it.
     */
    confirm({ content }: { content: SDKAssistantMessage["message"]["content"] }) {
      const [block] = content;
      if (stopped || content.length !== 1 || !latest || latest.ended || !block) return;
      if (block.type !== latest.sdkType)
        throw new Error("pi-claude: SDK confirmed a different block than the one streaming");
      latest.confirmed = true;
    },
    get reason() {
      return stopReason;
    },
    batch(): ToolCall[] {
      return message.content.filter((block): block is ToolCall => block.type === "toolCall");
    },
    finish({ reason }: { reason: "stop" | "length" | "toolUse" }) {
      if (terminal) throw new Error("pi-claude: duplicate terminal stream event");
      start();
      if (!stopped) throw new Error("pi-claude: SDK result preceded assistant message completion");
      terminal = true;
      price();
      message.stopReason = reason;
      stream.push({ type: "done", reason, message });
      stream.end();
    },
    fail({ error, aborted = false }: { error: Error; aborted?: boolean }) {
      if (terminal) return;
      terminal = true;
      message.stopReason = aborted ? "aborted" : "error";
      message.errorMessage = error.message;
      stream.push({ type: "error", reason: message.stopReason, error: message });
      stream.end();
    },
  };
}
export type Output = ReturnType<typeof createOutput>;
