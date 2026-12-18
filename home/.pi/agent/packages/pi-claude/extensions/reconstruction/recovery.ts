import type { ToolCall } from "@earendil-works/pi-ai";
import { CLAUDE_BRIDGE_PROVIDER } from "../../../pi-guard-subagents/extensions/interactive/provider-extensions.ts";
import { parseOrThrow, validateJsonObject } from "../validation.ts";
import { assertToolPairing } from "./pairing.ts";
import {
  PiConversationSchema,
  RecoveryDiagnosticSchema,
  type ConversationMessage,
  type RecoveryDiagnostic,
} from "./schema.ts";

/** The only text of an outbound-only result for a call with no result in this
 * history. It claims no cause, success or failure: the outcome is unknown. */
export const UNKNOWN_TOOL_OUTCOME_TEXT =
  "pi-claude: This conversation contains no result for this tool call (for example, Pi stopped while it was running). Its outcome is unknown: it may or may not have run, may still be running, and its side effects may or may not have happened. This is not the tool's output. Do not assume it succeeded or failed; check the current state before relying on it or running it again.";

/** Where each projected message came from: a history index, or an outbound-only
 * unknown-outcome result for a call of the preceding tool turn. */
export type ProjectionOrigin =
  { kind: "history"; index: number } | { kind: "unknown-outcome"; toolCallId: string };

/** Explicit, content-preserving projection of interrupted history.
 * Caller surfaces diagnostics before using the projected outbound history.
 * No outcome is invented: missing outcomes are reported, and are either excluded
 * with their failed attempt or sent as explicitly unknown, never as a real result.
 */
export function projectRecoveryHistory({
  messages,
  pendingPrompt = false,
  liveToolTurn,
}: {
  messages: readonly ConversationMessage[];
  /** A Pi user prompt follows `messages` in this request. Like a later user
   * message in `messages`, it shows that an unanswered tool turn before it ended. */
  pendingPrompt?: boolean;
  /** Index of the tool turn whose results Pi is delivering in this request. Its
   * batch is still in flight, so it is never treated as interrupted. */
  liveToolTurn?: number;
}): {
  messages: ConversationMessage[];
  diagnostics: RecoveryDiagnostic[];
  origins: ProjectionOrigin[];
} {
  parseOrThrow({ schema: PiConversationSchema, value: messages, source: "recovery conversation" });
  if (liveToolTurn !== undefined) {
    const live = messages[liveToolTurn];
    if (live?.role !== "assistant" || live.stopReason !== "toolUse")
      throw new Error("pi-claude: live tool turn is not a tool-use assistant message");
  }
  const projected: { message: ConversationMessage; index: number }[] = [];
  const diagnostics: RecoveryDiagnostic[] = [];
  const seenToolIds = new Set<string>();
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role !== "assistant") {
      projected.push({ message, index: messageIndex });
      continue;
    }
    const tools = new Map<string, ToolCall>();
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      if (seenToolIds.has(block.id))
        throw new Error("pi-claude: duplicate tool use ID during recovery");
      seenToolIds.add(block.id);
      validateJsonObject({ value: block.arguments, source: "recovery tool arguments" });
      if (block.thoughtSignature !== undefined || block.namespace !== undefined)
        throw new Error("pi-claude: unsupported signed or namespaced recovery tool call");
      tools.set(block.id, block);
    }
    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      projected.push({ message, index: messageIndex });
      continue;
    }
    const completed = new Set<string>();
    for (let cursor = messageIndex + 1; tools.size > 0 && cursor < messages.length; cursor++) {
      const result = messages[cursor];
      if (
        result?.role === "assistant" &&
        (result.stopReason === "error" || result.stopReason === "aborted") &&
        !result.content.length
      )
        continue;
      if (result?.role !== "toolResult") break;
      const tool = tools.get(result.toolCallId);
      if (!tool || tool.name !== result.toolName || completed.has(result.toolCallId)) {
        throw new Error(
          "pi-claude: unmatched, duplicate, or wrong-name tool result during recovery",
        );
      }
      completed.add(result.toolCallId);
    }
    // Claude sends a thinking signature just before that block stops, and the next
    // block starts only after the stop. So an interrupted, unsigned fragment can only
    // be this provider's last, non-redacted block (redacted data arrives at start).
    // This relies on Claude's stream ordering; stream.ts does not enforce it.
    // Any other unsigned thinking is kept and still fails reconstruction loudly.
    const incompleteThinking = ({
      block,
      index,
    }: {
      block: (typeof message.content)[number];
      index: number;
    }) =>
      message.provider === CLAUDE_BRIDGE_PROVIDER &&
      index === message.content.length - 1 &&
      block.type === "thinking" &&
      !block.redacted &&
      !block.thinkingSignature;
    const content = message.content.filter(
      (block, index) =>
        !incompleteThinking({ block, index }) &&
        (block.type !== "toolCall" || completed.has(block.id)),
    );
    const diagnostic = parseOrThrow({
      schema: RecoveryDiagnosticSchema,
      value: {
        messageIndex,
        stopReason: message.stopReason,
        action: content.length ? "preserved-interrupted-attempt" : "excluded-empty-attempt",
        excludedUnresolvedToolCalls: tools.size - completed.size,
        retainedToolResults: completed.size,
        excludedIncompleteThinking: message.content.filter((block, index) =>
          incompleteThinking({ block, index }),
        ).length,
      },
      source: "recovery diagnostic",
    });
    diagnostics.push(diagnostic);
    if (content.length) projected.push({ message: { ...message, content }, index: messageIndex });
  }
  // Unknown-outcome results, keyed by the projected position they precede: the
  // end of their turn's recorded result run.
  const unknownOutcomes = new Map<number, { turn: ConversationMessage; calls: ToolCall[] }>();
  for (const [position, { message, index }] of projected.entries()) {
    if (message.role !== "assistant" || message.stopReason !== "toolUse" || index === liveToolTurn)
      continue;
    // Pi records a result for every call it finishes, aborts, blocks or skips, so a
    // call unanswered when a user prompt follows was usually cut off by Pi stopping.
    // A branch jump or a context edit that drops a result looks the same, so the
    // outcome is only ever called unknown. Anything else that breaks the result run
    // (a wrong, duplicate or extra result, or a later assistant turn) is left for
    // the ordinary pairing check below to reject.
    const calls = message.content.filter((block) => block.type === "toolCall");
    const answered = new Set<string>();
    let next = position + 1;
    let valid = true;
    for (; next < projected.length; next++) {
      const result = projected[next]?.message;
      if (result?.role !== "toolResult") break;
      const call = calls.find((block) => block.id === result.toolCallId);
      if (call?.name !== result.toolName || answered.has(result.toolCallId)) {
        valid = false;
        break;
      }
      answered.add(result.toolCallId);
    }
    const unanswered = calls.filter((block) => !answered.has(block.id));
    const following = projected[next]?.message;
    const promptFollows = following ? following.role === "user" : pendingPrompt;
    if (!valid || !unanswered.length || !promptFollows) continue;
    unknownOutcomes.set(next, { turn: message, calls: unanswered });
    diagnostics.push(
      parseOrThrow({
        schema: RecoveryDiagnosticSchema,
        value: {
          messageIndex: index,
          stopReason: message.stopReason,
          action: "recorded-unknown-tool-outcomes",
          unknownOutcomeToolCalls: unanswered.length,
          retainedToolResults: answered.size,
        },
        source: "recovery diagnostic",
      }),
    );
  }
  const outbound: ConversationMessage[] = [];
  const origins: ProjectionOrigin[] = [];
  const pushUnknownOutcomes = ({ position }: { position: number }) => {
    const unknown = unknownOutcomes.get(position);
    if (!unknown) return;
    for (const call of unknown.calls) {
      outbound.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        isError: true,
        content: [{ type: "text", text: UNKNOWN_TOOL_OUTCOME_TEXT }],
        timestamp: unknown.turn.timestamp,
      });
      origins.push({ kind: "unknown-outcome", toolCallId: call.id });
    }
  };
  for (const [position, { message, index }] of projected.entries()) {
    pushUnknownOutcomes({ position });
    outbound.push(message);
    origins.push({ kind: "history", index });
  }
  pushUnknownOutcomes({ position: projected.length });
  assertToolPairing({ messages: outbound });
  diagnostics.sort((a, b) => a.messageIndex - b.messageIndex);
  // Payload hooks may mutate this outbound projection; never hand them Pi's objects.
  return { messages: structuredClone(outbound), diagnostics, origins };
}
