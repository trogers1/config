import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ImageContent,
  Message,
  TextContent,
  ThinkingContent,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import { CLAUDE_BRIDGE_PROVIDER } from "../../pi-guard-subagents/extensions/interactive/provider-extensions.ts";
import {
  checkLatestClaudeSession,
  reconstructSession,
  projectRecoveryHistory,
  UNKNOWN_TOOL_OUTCOME_TEXT,
  type ConversationMessage,
} from "../extensions/reconstruction/index.ts";
import {
  NativeRecordSchema,
  PiConversationSchema,
  RecoveryDiagnosticSchema,
  WrittenRecordSchema,
} from "../extensions/reconstruction/schema.ts";
import { parseOrThrow } from "../extensions/validation.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const model = "claude-sonnet-4-6";
const timestamp = Date.parse("2026-05-01T12:00:00.000Z");
const usage = {
  input: 12,
  output: 8,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 20,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies Usage;
const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" } satisfies ImageContent;
const user = {
  role: "user",
  content: "Inspect this sanitized example.",
  timestamp,
} satisfies ConversationMessage;
const assistant = {
  role: "assistant",
  api: "claude-code",
  provider: CLAUDE_BRIDGE_PROVIDER,
  model,
  content: [{ type: "text", text: "A complete sanitized answer." }],
  usage,
  stopReason: "stop",
  timestamp: timestamp + 1,
} satisfies Extract<Message, { role: "assistant" }>;

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-claude-reconstruction-")));
  roots.push(root);
  const cwd = join(root, "project");
  await mkdir(cwd, { mode: 0o700 });
  return { root, cwd, claudeConfigDir: join(root, "claude-config"), model };
}
async function readRecords({ filePath }: { filePath: string }) {
  return (await readFile(filePath, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line, index) => {
      const value: unknown = JSON.parse(line);
      return parseOrThrow({
        schema: WrittenRecordSchema,
        value,
        source: `test written line ${index + 1}`,
      });
    });
}
function validateMessages({ messages }: { messages: readonly ConversationMessage[] }) {
  const validated: readonly ConversationMessage[] = parseOrThrow({
    schema: PiConversationSchema,
    value: messages,
    source: "sanitized Pi fixture",
  });
  return validated;
}
async function nativeFixture({
  claudeConfigDir,
  marker = "PRIVATE_PROMPT_DO_NOT_LOG",
  mtime = timestamp,
}: {
  claudeConfigDir: string;
  marker?: string;
  mtime?: number;
}) {
  const sessionId = randomUUID();
  const firstUuid = randomUUID();
  const attachmentUuid = randomUUID();
  const records = [
    {
      type: "user",
      uuid: firstUuid,
      parentUuid: null,
      sessionId,
      timestamp: new Date(timestamp).toISOString(),
      cwd: "/sanitized/project",
      isSidechain: false,
      userType: "external",
      version: "2.1.83",
      gitBranch: "main",
      slug: "sanitized-session",
      message: { role: "user", content: marker },
    },
    {
      type: "attachment",
      uuid: attachmentUuid,
      parentUuid: firstUuid,
      sessionId,
      timestamp: new Date(timestamp + 1).toISOString(),
      cwd: "/sanitized/project",
      isSidechain: false,
      attachment: {
        type: "file",
        filename: "/sanitized/example.ts",
        content: {
          type: "text",
          file: { filePath: "/sanitized/example.ts", content: "export const example = 1;" },
        },
      },
    },
    {
      type: "assistant",
      uuid: randomUUID(),
      parentUuid: attachmentUuid,
      sessionId,
      timestamp: new Date(timestamp + 2).toISOString(),
      cwd: "/sanitized/project",
      isSidechain: false,
      requestId: "req_sanitized",
      version: "2.1.83",
      message: {
        id: "msg_sanitized",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "Sanitized result." }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: 12,
          output_tokens: 8,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          service_tier: "standard",
        },
      },
    },
    {
      type: "queue-operation",
      operation: "dequeue",
      sessionId,
      timestamp: new Date(timestamp + 3).toISOString(),
    },
  ];
  for (const record of records)
    parseOrThrow({ schema: NativeRecordSchema, value: record, source: "sanitized native fixture" });
  const directory = join(claudeConfigDir, "projects", "-sanitized-project");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filePath = join(directory, `${sessionId}.jsonl`);
  await writeFile(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, {
    mode: 0o600,
  });
  await utimes(filePath, new Date(mtime), new Date(mtime));
  return { filePath, records };
}

describe("owned Claude session reconstruction", () => {
  it("publishes fresh private complete files with linked records and never alters existing sessions", async () => {
    const options = await setup();
    const existing = await nativeFixture(options);
    const original = await readFile(existing.filePath, "utf8");
    const messages = validateMessages({ messages: [user, assistant] });
    const first = await reconstructSession({ ...options, messages });
    const second = await reconstructSession({ ...options, messages });
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(first.filePath).toContain(first.sessionId);
    const records = await readRecords(first);
    expect(records).toHaveLength(messages.length);
    expect(records[0]?.parentUuid).toBeNull();
    expect(records[1]?.parentUuid).toBe(records[0]?.uuid);
    expect(records.every((record) => record.sessionId === first.sessionId)).toBe(true);
    expect((await stat(first.filePath)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(first.filePath))).mode & 0o777).toBe(0o700);
    expect((await readdir(dirname(first.filePath))).some((name) => name.endsWith(".tmp"))).toBe(
      false,
    );
    expect(await readFile(existing.filePath, "utf8")).toBe(original);
    await utimes(second.filePath, new Date(timestamp + 30_000), new Date(timestamp + 30_000));
    await utimes(first.filePath, new Date(timestamp + 20_000), new Date(timestamp + 20_000));
    expect(first.filePath).toBe(
      join(options.claudeConfigDir, "pi-claude", "reconstruction", `${first.sessionId}.jsonl`),
    );
    // Newer owned drafts must not hide the actual runtime session from drift checks.
    expect(await checkLatestClaudeSession(options)).toEqual({
      status: "matching",
      filePath: existing.filePath,
    });
  });

  it("preserves signed/redacted thinking, images, exact parallel tool pairing and MCP names", async () => {
    const options = await setup();
    const messages = validateMessages({
      messages: [
        { ...user, content: [{ type: "text", text: "Inspect image." }, image] },
        {
          ...assistant,
          stopReason: "toolUse",
          content: [
            {
              type: "thinking",
              thinking: "Reasoning preserved verbatim.",
              thinkingSignature: "sanitized-native-signature",
            },
            {
              type: "thinking",
              thinking: "",
              redacted: true,
              thinkingSignature: "sanitized-encrypted-data",
            },
            { type: "toolCall", id: "toolu_read_1", name: "read", arguments: { path: "one.ts" } },
            { type: "toolCall", id: "toolu_read_2", name: "read", arguments: { path: "two.png" } },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "toolu_read_2",
          toolName: "read",
          content: [image],
          isError: false,
          timestamp: timestamp + 2,
        },
        {
          role: "toolResult",
          toolCallId: "toolu_read_1",
          toolName: "read",
          content: [{ type: "text", text: "Permission denied." }],
          isError: true,
          timestamp: timestamp + 3,
        },
        assistant,
      ],
    });
    const result = await reconstructSession({
      ...options,
      messages,
      toolNameMap: new Map([["read", "mcp__pi__read"]]),
    });
    const records = await readRecords(result);
    const thinking = records[1];
    if (thinking?.type !== "assistant") throw new Error("fixture did not produce an assistant");
    expect(thinking.message.content).toEqual([
      {
        type: "thinking",
        thinking: "Reasoning preserved verbatim.",
        signature: "sanitized-native-signature",
      },
      { type: "redacted_thinking", data: "sanitized-encrypted-data" },
      { type: "tool_use", id: "toolu_read_1", name: "mcp__pi__read", input: { path: "one.ts" } },
      { type: "tool_use", id: "toolu_read_2", name: "mcp__pi__read", input: { path: "two.png" } },
    ]);
    expect(records[2]?.message.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "toolu_read_2",
        is_error: false,
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: image.mimeType, data: image.data },
          },
        ],
      },
    ]);
    expect(records[3]?.message.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "toolu_read_1",
        is_error: true,
        content: [{ type: "text", text: "Permission denied." }],
      },
    ]);
    for (const [index, record] of records.entries())
      expect(record.parentUuid).toBe(index ? records[index - 1]?.uuid : null);
    expect((await checkLatestClaudeSession(options)).status).toBe("unavailable");
  });

  it("preserves validated actual response models, including signed history with a resolved alias", async () => {
    const options = await setup();
    const messages = validateMessages({
      messages: [
        user,
        {
          ...assistant,
          model: "sonnet",
          responseModel: model,
          content: [
            {
              type: "thinking",
              thinking: "Resolved-model native reasoning.",
              thinkingSignature: "sanitized-native-signature",
            },
            { type: "text", text: "Resolved-model answer." },
          ],
        },
        { ...assistant, model: "sonnet", responseModel: "claude-opus-4-6" },
        assistant,
      ],
    });
    const result = await reconstructSession({ ...options, messages });
    const records = await readRecords(result);
    const assistantModels = records.flatMap((record) =>
      record.type === "assistant" ? [record.message.model] : [],
    );
    expect(assistantModels).toEqual([model, "claude-opus-4-6", assistant.model]);
    const mismatchedThinking = {
      ...assistant,
      responseModel: "claude-opus-4-6",
      content: [
        {
          type: "thinking",
          thinking: "Different actual model.",
          thinkingSignature: "sanitized-native-signature",
        },
      ],
    } satisfies ConversationMessage;
    await expect(
      reconstructSession({ ...options, messages: [user, mismatchedThinking] }),
    ).rejects.toThrow("unsupported thinking provenance");
  });

  it("explains unsupported thinking provenance with bounded, content-free reasons", async () => {
    const options = await setup();
    const foreign = {
      ...assistant,
      provider: "foreign-provider\u202e",
      model: "foreign-model",
      content: [
        {
          type: "thinking",
          thinking: "PRIVATE_FOREIGN_REASONING",
          thinkingSignature: "opaque",
        },
      ],
    } satisfies ConversationMessage;
    await expect(reconstructSession({ ...options, messages: [user, foreign] })).rejects.toThrow(
      'pi-claude: unsupported thinking provenance at history index 1: history provider "foreign-provider\\u202e" is not this bridge provider; history model "foreign-model" differs from target model "claude-sonnet-4-6". Only signed thinking produced by this provider for the same fully qualified Claude model can be replayed; it is never stripped, re-signed, or silently dropped',
    );
    const unsigned = {
      ...assistant,
      content: [{ type: "thinking", thinking: "PRIVATE_UNSIGNED_REASONING" }],
    } satisfies ConversationMessage;
    await expect(
      reconstructSession({ ...options, messages: [user, assistant, unsigned] }),
    ).rejects.toThrow(
      "pi-claude: unsupported thinking provenance at history index 2: thinking signature is missing",
    );
    const nonClaude = {
      ...assistant,
      content: [{ type: "thinking", thinking: "PRIVATE_REASONING", thinkingSignature: "opaque" }],
    } satisfies ConversationMessage;
    await expect(
      reconstructSession({ ...options, model: "gpt-5", messages: [user, nonClaude] }),
    ).rejects.toThrow(
      'target model "gpt-5" is not a Claude model; history model "claude-sonnet-4-6" differs from target model "gpt-5"',
    );
    let failure: unknown;
    try {
      await reconstructSession({ ...options, messages: [user, foreign] });
      throw new Error("expected reconstruction rejection");
    } catch (error) {
      failure = error;
    }
    expect(
      failure instanceof Error &&
        (failure.message.includes("PRIVATE_") || failure.message.includes("opaque")),
    ).toBe(false);
    await expect(stat(options.claudeConfigDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unpaired, interrupted, unsupported, foreign-thinking and lossy histories without publishing files", async () => {
    const options = await setup();
    const call = {
      ...assistant,
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id: "toolu_test", name: "read", arguments: { path: "example.ts" } },
      ],
    } satisfies ConversationMessage;
    const result = {
      role: "toolResult",
      toolCallId: "toolu_test",
      toolName: "read",
      content: [{ type: "text", text: "example" }],
      isError: false,
      timestamp,
    } satisfies ConversationMessage;
    const cases: (readonly ConversationMessage[])[] = [
      [],
      [user, call],
      [user, result],
      [user, call, user, result],
      [user, call, result, result],
      [user, call, { ...result, toolName: "write" }],
      [
        user,
        {
          ...call,
          content: [
            {
              type: "toolCall",
              id: "toolu_test",
              name: "read",
              arguments: { nonfinite: Number.NaN },
            },
          ],
        },
        result,
      ],
      [
        user,
        {
          ...call,
          content: [
            {
              type: "toolCall",
              id: "toolu_test",
              name: "read",
              arguments: {},
              thoughtSignature: "unsupported",
            },
          ],
        },
        result,
      ],
      [user, { ...assistant, content: [] }],
      [user, { ...assistant, responseModel: "" }],
      [user, { ...assistant, stopReason: "deferred" }],
      [user, { ...assistant, content: [{ type: "thinking", thinking: "unsigned" }] }],
      [
        user,
        {
          ...assistant,
          provider: "other",
          content: [{ type: "thinking", thinking: "foreign", thinkingSignature: "opaque" }],
        },
      ],
      [
        user,
        {
          ...assistant,
          model: "claude-opus-4-6",
          content: [{ type: "thinking", thinking: "model mismatch", thinkingSignature: "opaque" }],
        },
      ],
      [
        user,
        {
          ...assistant,
          content: [{ type: "text", text: "signed", textSignature: "foreign-signature" }],
        },
      ],
      [{ ...user, content: [{ ...image, data: "not base64" }] }],
      [{ ...user, content: [{ ...image, mimeType: "application/pdf" }] }],
    ];
    for (const messages of cases)
      await expect(reconstructSession({ ...options, messages })).rejects.toThrow("pi-claude:");
    const system = {
      role: "system",
      content: "System state belongs to the provider.",
      timestamp,
    } satisfies Message;
    // Deliberately cross the runtime boundary with a host-valid, conversion-invalid role.
    await expect(
      Reflect.apply(reconstructSession, undefined, [
        { ...options, messages: [system, user, assistant] },
      ]),
    ).rejects.toThrow("system messages must be handled by provider");
    await expect(stat(options.claudeConfigDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      reconstructSession({ ...options, messages: [user, call, result], toolNameMap: new Map() }),
    ).rejects.toThrow("missing SDK tool name mapping");
  });

  it("maps foreign Pi tool-call IDs consistently and collision-free while keeping Claude IDs", async () => {
    const options = await setup();
    const foreign = ["call_one|fc_one", "call_two|fc_two"];
    // A compatible history ID that squats on the first foreign ID's natural stand-in.
    const squatter = `pi_${createHash("sha256")
      .update(foreign[0] ?? "")
      .digest("hex")}`;
    const ids = [...foreign, squatter, "toolu_native"];
    const messages = validateMessages({
      messages: [
        user,
        {
          ...assistant,
          provider: "openai",
          api: "openai-responses",
          model: "gpt-5",
          stopReason: "toolUse",
          content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: { id } })),
        },
        ...ids.toReversed().map(
          (id) =>
            ({
              role: "toolResult",
              toolCallId: id,
              toolName: "read",
              isError: false,
              content: [{ type: "text", text: `result for ${id}` }],
              timestamp,
            }) satisfies ConversationMessage,
        ),
        assistant,
      ],
    });
    const snapshot = structuredClone(messages);
    const records = await readRecords(await reconstructSession({ ...options, messages }));
    expect(messages).toEqual(snapshot);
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
    const wire = new Map(uses.map((use) => [use.input.id, use.id]));
    expect(wire.get("toolu_native")).toBe("toolu_native");
    expect(wire.get(squatter)).toBe(squatter);
    expect(new Set(wire.values()).size).toBe(ids.length);
    for (const id of foreign) expect(wire.get(id)).toMatch(/^pi_[0-9a-f]{64}(_\d+)?$/);
    for (const result of results) expect(result.tool_use_id).not.toContain("|");
    expect(results.map((result) => [result.tool_use_id, result.content])).toEqual(
      ids.toReversed().map((id) => [wire.get(id), [{ type: "text", text: `result for ${id}` }]]),
    );
    const again = await readRecords(await reconstructSession({ ...options, messages }));
    expect(JSON.stringify(again.map((record) => record.message.content))).toBe(
      JSON.stringify(records.map((record) => record.message.content)),
    );
  });

  it("keeps strict pairing and bounds for foreign Pi tool-call IDs", async () => {
    const options = await setup();
    const id = "call_x|fc_y";
    const call = {
      ...assistant,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id, name: "read", arguments: {} }],
    } satisfies ConversationMessage;
    const result = {
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      isError: false,
      content: [],
      timestamp,
    } satisfies ConversationMessage;
    const cases: [readonly ConversationMessage[], string][] = [
      [[user, call, result, result], "wrong-name tool result"],
      [[user, call, { ...result, toolCallId: "call_x|fc_z" }], "wrong-name tool result"],
      [[user, call, { ...result, toolName: "write" }], "wrong-name tool result"],
      [[user, call, result, call, result], "duplicate tool use ID"],
      [[user, { ...call, content: [{ ...call.content[0], id: "call x" }] }], "schema mismatch"],
      [
        [user, { ...call, content: [{ ...call.content[0], id: "c".repeat(513) }] }],
        "schema mismatch",
      ],
      [[user, call, { ...result, toolName: "read|x" }], "schema mismatch"],
    ];
    for (const [messages, error] of cases) {
      expect(() => projectRecoveryHistory({ messages })).toThrow(error);
      await expect(reconstructSession({ ...options, messages })).rejects.toThrow(error);
    }
    await expect(stat(options.claudeConfigDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("recovers empty error/cancelled attempts explicitly and keeps the next successful turn usable", async () => {
    const options = await setup();
    const failed = {
      ...assistant,
      stopReason: "error",
      content: [],
      errorMessage: "PRIVATE_TRANSPORT_ERROR",
    } satisfies ConversationMessage;
    const cancelled = {
      ...assistant,
      stopReason: "aborted",
      content: [],
    } satisfies ConversationMessage;
    const messages = validateMessages({
      messages: [user, failed, cancelled, { ...user, content: "Try again." }, assistant],
    });
    await expect(reconstructSession({ ...options, messages })).rejects.toThrow(
      "requires explicit projectRecoveryHistory",
    );
    const recovered = projectRecoveryHistory({ messages });
    for (const diagnostic of recovered.diagnostics)
      parseOrThrow({
        schema: RecoveryDiagnosticSchema,
        value: diagnostic,
        source: "recovery test diagnostic",
      });
    expect(recovered.messages).toEqual([user, { ...user, content: "Try again." }, assistant]);
    expect(recovered.diagnostics).toEqual([
      {
        messageIndex: 1,
        stopReason: "error",
        action: "excluded-empty-attempt",
        excludedUnresolvedToolCalls: 0,
        retainedToolResults: 0,
        excludedIncompleteThinking: 0,
      },
      {
        messageIndex: 2,
        stopReason: "aborted",
        action: "excluded-empty-attempt",
        excludedUnresolvedToolCalls: 0,
        retainedToolResults: 0,
        excludedIncompleteThinking: 0,
      },
    ]);
    expect(JSON.stringify(recovered.diagnostics)).not.toContain("PRIVATE_");
    const result = await reconstructSession({ ...options, messages: recovered.messages });
    const records = await readRecords(result);
    expect(records.map((record) => record.message.content)).toEqual([
      user.content,
      "Try again.",
      assistant.content,
    ]);
  });

  it("preserves meaningful interrupted text and complete signed thinking without inventing a successful stop", async () => {
    const options = await setup();
    const partialError = {
      ...assistant,
      stopReason: "error",
      content: [{ type: "text", text: "Completed visible prefix before EOF." }],
    } satisfies ConversationMessage;
    const partialCancel = {
      ...assistant,
      stopReason: "aborted",
      content: [
        {
          type: "thinking",
          thinking: "Complete signed reasoning before cancellation.",
          thinkingSignature: "sanitized-native-signature",
        },
        { type: "text", text: "Completed visible prefix before cancellation." },
      ],
    } satisfies ConversationMessage;
    const messages = validateMessages({
      messages: [user, partialError, partialCancel, { ...user, content: "Continue." }, assistant],
    });
    const recovered = projectRecoveryHistory({ messages });
    expect(recovered.messages).toEqual(messages);
    expect(
      recovered.diagnostics.every(
        (diagnostic) => diagnostic.action === "preserved-interrupted-attempt",
      ),
    ).toBe(true);
    const records = await readRecords(
      await reconstructSession({ ...options, messages: recovered.messages }),
    );
    const errored = records[1];
    const cancelled = records[2];
    if (errored?.type !== "assistant" || cancelled?.type !== "assistant")
      throw new Error("missing interrupted assistant records");
    expect(errored.message.stop_reason).toBeNull();
    expect(errored.message.content).toEqual(partialError.content);
    expect(cancelled.message.stop_reason).toBeNull();
    expect(cancelled.message.content).toEqual([
      {
        type: "thinking",
        thinking: "Complete signed reasoning before cancellation.",
        signature: "sanitized-native-signature",
      },
      { type: "text", text: "Completed visible prefix before cancellation." },
    ]);
  });

  it("retains only recorded tool outcomes from an explicitly failed attempt and reports unresolved exclusions", async () => {
    const options = await setup();
    const interrupted = {
      ...assistant,
      stopReason: "aborted",
      content: [
        { type: "text", text: "I started inspecting the files." },
        {
          type: "toolCall",
          id: "toolu_completed",
          name: "read",
          arguments: { path: "completed.ts" },
        },
        { type: "toolCall", id: "toolu_unknown", name: "read", arguments: { path: "unknown.ts" } },
      ],
    } satisfies ConversationMessage;
    const completed = {
      role: "toolResult",
      toolCallId: "toolu_completed",
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: "Actual completed file contents." }],
      timestamp,
    } satisfies ConversationMessage;
    const recovered = projectRecoveryHistory({
      messages: validateMessages({ messages: [user, interrupted, completed, user, assistant] }),
    });
    expect(recovered.diagnostics).toEqual([
      {
        messageIndex: 1,
        stopReason: "aborted",
        action: "preserved-interrupted-attempt",
        excludedUnresolvedToolCalls: 1,
        retainedToolResults: 1,
        excludedIncompleteThinking: 0,
      },
    ]);
    const records = await readRecords(
      await reconstructSession({ ...options, messages: recovered.messages }),
    );
    expect(records).toHaveLength(5);
    expect(JSON.stringify(records)).not.toContain("toolu_unknown");
    expect(records[2]?.message.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "toolu_completed",
        is_error: false,
        content: completed.content,
      },
    ]);
    expect(recovered.messages[2]).toEqual(completed);
    const projectedResult = recovered.messages[2];
    if (projectedResult?.role !== "toolResult") throw new Error("missing projected tool result");
    projectedResult.content = [{ type: "text", text: "Outbound hook replacement." }];
    expect(completed.content).toEqual([{ type: "text", text: "Actual completed file contents." }]);
  });

  it("recovers cancellation after completed tool results but refuses gaps with no later prompt and malformed failed fragments", async () => {
    const options = await setup();
    const call = {
      ...assistant,
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: "toolu_cancelled",
          name: "read",
          arguments: { path: "example.ts" },
        },
      ],
    } satisfies ConversationMessage;
    const result = {
      role: "toolResult",
      toolCallId: "toolu_cancelled",
      toolName: "read",
      isError: true,
      content: [{ type: "text", text: "Actual tool cancellation result." }],
      timestamp,
    } satisfies ConversationMessage;
    const cancelled = {
      ...assistant,
      stopReason: "aborted",
      content: [],
    } satisfies ConversationMessage;
    const recovered = projectRecoveryHistory({
      messages: validateMessages({ messages: [user, call, result, cancelled, user, assistant] }),
    });
    expect(
      (await readRecords(await reconstructSession({ ...options, messages: recovered.messages })))
        .length,
    ).toBe(5);
    const interleavedTransportFailure = projectRecoveryHistory({
      messages: [user, call, cancelled, result, user, assistant],
    });
    expect(interleavedTransportFailure.messages).toEqual(recovered.messages);
    expect(
      (
        await readRecords(
          await reconstructSession({ ...options, messages: interleavedTransportFailure.messages }),
        )
      ).length,
    ).toBe(5);
    // A later user prompt shows the unanswered call ended; its outcome is unknown.
    // This gap used to be refused (see the unknown-outcome tests below).
    const gap = projectRecoveryHistory({ messages: [user, call, cancelled, user] });
    expect(gap.messages).toEqual([
      user,
      call,
      {
        role: "toolResult",
        toolCallId: "toolu_cancelled",
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: UNKNOWN_TOOL_OUTCOME_TEXT }],
        timestamp: call.timestamp,
      },
      user,
    ]);
    expect(gap.diagnostics.map(({ messageIndex, action }) => [messageIndex, action])).toEqual([
      [1, "recorded-unknown-tool-outcomes"],
      [2, "excluded-empty-attempt"],
    ]);
    // Without a later user prompt, nothing shows the unanswered call ended.
    expect(() => projectRecoveryHistory({ messages: [user, call, cancelled] })).toThrow(
      "conversation ends with incomplete tool results",
    );
    const failedCall = { ...call, stopReason: "error" } satisfies ConversationMessage;
    expect(() =>
      projectRecoveryHistory({ messages: [user, failedCall, { ...result, toolName: "write" }] }),
    ).toThrow("wrong-name tool result");
    expect(() => projectRecoveryHistory({ messages: [user, failedCall, result, result] })).toThrow(
      "duplicate",
    );
    expect(() =>
      projectRecoveryHistory({
        messages: [
          user,
          {
            ...failedCall,
            content: [
              {
                type: "toolCall",
                id: "toolu_bad",
                name: "read",
                arguments: { invalid: Number.NaN },
              },
            ],
          },
        ],
      }),
    ).toThrow("schema mismatch");
    expect(() =>
      projectRecoveryHistory({
        messages: [
          user,
          { ...failedCall, content: [{ type: "toolCall", id: "", name: "read", arguments: {} }] },
        ],
      }),
    ).toThrow("schema mismatch");
    expect(() =>
      Reflect.apply(projectRecoveryHistory, undefined, [
        {
          messages: [
            user,
            { ...failedCall, content: [{ type: "toolCall", id: "toolu_partial", name: "read" }] },
          ],
        },
      ]),
    ).toThrow("schema mismatch");
    // This provider's own interrupted fragments are covered by the incomplete-thinking test.
    const unsupported = projectRecoveryHistory({
      messages: [
        user,
        {
          ...assistant,
          provider: "foreign-provider",
          stopReason: "error",
          content: [{ type: "thinking", thinking: "Unsigned partial reasoning." }],
        },
      ],
    });
    await expect(
      reconstructSession({ ...options, messages: unsupported.messages }),
    ).rejects.toThrow("unsupported thinking");
  });

  describe("a tool turn whose results Pi never recorded before a later prompt", () => {
    const bash = ({ id }: { id: string }): ToolCall => ({
      type: "toolCall",
      id,
      name: "bash",
      arguments: { command: `printf ${id}` },
    });
    const turn = ({ calls }: { calls: ToolCall[] }) =>
      ({
        ...assistant,
        stopReason: "toolUse",
        content: [{ type: "text", text: "Running the commands." }, ...calls],
      }) satisfies ConversationMessage;
    const recorded = ({ id, name = "bash" }: { id: string; name?: string }) =>
      ({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        isError: false,
        content: [{ type: "text", text: `Actual output of ${id}.` }],
        timestamp: timestamp + 2,
      }) satisfies ConversationMessage;
    const unknown = ({ id, name = "bash" }: { id: string; name?: string }) => ({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      isError: true,
      content: [{ type: "text", text: UNKNOWN_TOOL_OUTCOME_TEXT }],
      timestamp: assistant.timestamp,
    });
    const later = { ...user, content: "Continue after the restart." } satisfies ConversationMessage;
    const failedRetry = {
      ...assistant,
      stopReason: "error",
      content: [],
      errorMessage: "pi-claude: conversation ends with incomplete tool results",
    } satisfies ConversationMessage;

    it("sends each unanswered parallel call to Claude as an error with unknown outcome, never as success", async () => {
      const options = await setup();
      const interrupted = turn({ calls: [bash({ id: "toolu_a" }), bash({ id: "toolu_b" })] });
      const messages = validateMessages({ messages: [user, interrupted, later, assistant] });
      const original = structuredClone(messages);
      const recovered = projectRecoveryHistory({ messages });
      expect(recovered.messages).toEqual([
        user,
        interrupted,
        unknown({ id: "toolu_a" }),
        unknown({ id: "toolu_b" }),
        later,
        assistant,
      ]);
      expect(UNKNOWN_TOOL_OUTCOME_TEXT).toContain("outcome is unknown");
      expect(recovered.diagnostics).toEqual([
        {
          messageIndex: 1,
          stopReason: "toolUse",
          action: "recorded-unknown-tool-outcomes",
          unknownOutcomeToolCalls: 2,
          retainedToolResults: 0,
        },
      ]);
      for (const diagnostic of recovered.diagnostics)
        parseOrThrow({
          schema: RecoveryDiagnosticSchema,
          value: diagnostic,
          source: "recovery test diagnostic",
        });
      expect(JSON.stringify(recovered.diagnostics)).not.toContain("printf");
      // Pi's history is untouched; only the outbound projection gains the results.
      expect(messages).toEqual(original);
      const records = await readRecords(
        await reconstructSession({ ...options, messages: recovered.messages }),
      );
      expect(records.map((record) => record.message.content)).toEqual([
        user.content,
        [
          { type: "text", text: "Running the commands." },
          { type: "tool_use", id: "toolu_a", name: "bash", input: { command: "printf toolu_a" } },
          { type: "tool_use", id: "toolu_b", name: "bash", input: { command: "printf toolu_b" } },
        ],
        ...["toolu_a", "toolu_b"].map((id) => [
          {
            type: "tool_result",
            tool_use_id: id,
            is_error: true,
            content: [{ type: "text", text: UNKNOWN_TOOL_OUTCOME_TEXT }],
          },
        ]),
        later.content,
        assistant.content,
      ]);
    });

    it("keeps recorded results verbatim and in order, adding unknown outcomes only for the missing calls", () => {
      const interrupted = turn({
        calls: [bash({ id: "toolu_a" }), bash({ id: "toolu_b" }), bash({ id: "toolu_c" })],
      });
      const completed = { ...recorded({ id: "toolu_c" }), isError: true };
      const messages = validateMessages({
        messages: [user, interrupted, completed, recorded({ id: "toolu_a" }), later],
      });
      const recovered = projectRecoveryHistory({ messages });
      expect(recovered.messages).toEqual([
        user,
        interrupted,
        completed,
        recorded({ id: "toolu_a" }),
        unknown({ id: "toolu_b" }),
        later,
      ]);
      expect(recovered.diagnostics).toEqual([
        {
          messageIndex: 1,
          stopReason: "toolUse",
          action: "recorded-unknown-tool-outcomes",
          unknownOutcomeToolCalls: 1,
          retainedToolResults: 2,
        },
      ]);
    });

    it("treats the pending prompt as the later prompt only when the caller says one follows", () => {
      const interrupted = turn({ calls: [{ ...bash({ id: "toolu_read" }), name: "read" }] });
      const messages = validateMessages({ messages: [user, interrupted] });
      expect(projectRecoveryHistory({ messages, pendingPrompt: true }).messages).toEqual([
        user,
        interrupted,
        unknown({ id: "toolu_read", name: "read" }),
      ]);
      for (const pendingPrompt of [false, undefined])
        expect(() => projectRecoveryHistory({ messages, pendingPrompt })).toThrow(
          "conversation ends with incomplete tool results",
        );
    });

    it("recovers past failed retries and later turns already in history, reporting each separately", () => {
      const interrupted = turn({ calls: [bash({ id: "toolu_a" })] });
      const cancelledRetry = {
        ...failedRetry,
        stopReason: "aborted",
      } satisfies ConversationMessage;
      const messages = validateMessages({
        messages: [user, interrupted, cancelledRetry, later, failedRetry, later, assistant],
      });
      const recovered = projectRecoveryHistory({ messages, pendingPrompt: true });
      expect(recovered.messages).toEqual([
        user,
        interrupted,
        unknown({ id: "toolu_a" }),
        later,
        later,
        assistant,
      ]);
      expect(
        recovered.diagnostics.map(({ messageIndex, action }) => [messageIndex, action]),
      ).toEqual([
        [1, "recorded-unknown-tool-outcomes"],
        [2, "excluded-empty-attempt"],
        [4, "excluded-empty-attempt"],
      ]);
      expect(JSON.stringify(recovered)).not.toContain(failedRetry.errorMessage);
    });

    it("still rejects invalid pairings, gaps without a later prompt, and the batch being delivered", () => {
      const interrupted = turn({ calls: [bash({ id: "toolu_a" }), bash({ id: "toolu_b" })] });
      const cases: [readonly ConversationMessage[], string][] = [
        [[user, interrupted, recorded({ id: "toolu_a", name: "read" }), later], "wrong-name"],
        [[user, interrupted, recorded({ id: "toolu_x" }), later], "wrong-name"],
        [
          [user, interrupted, recorded({ id: "toolu_a" }), recorded({ id: "toolu_a" }), later],
          "duplicate",
        ],
        [[user, interrupted, later, recorded({ id: "toolu_a" })], "unmatched"],
        [[user, interrupted, assistant, later], "incomplete tool results before next"],
        [[user, interrupted, later, interrupted, later], "duplicate tool use ID"],
      ];
      for (const [messages, error] of cases) {
        expect(() => projectRecoveryHistory({ messages, pendingPrompt: true })).toThrow(error);
      }
      expect(() =>
        projectRecoveryHistory({
          messages: [user, interrupted, recorded({ id: "toolu_a" })],
          pendingPrompt: false,
        }),
      ).toThrow("conversation ends with incomplete tool results");
      // Steering after a partial live batch is not a later prompt: the batch is in flight.
      expect(() =>
        projectRecoveryHistory({
          messages: [user, interrupted, recorded({ id: "toolu_a" }), later],
          liveToolTurn: 1,
        }),
      ).toThrow("incomplete tool results before next");
      expect(() =>
        projectRecoveryHistory({ messages: [user, interrupted, later], liveToolTurn: 0 }),
      ).toThrow("live tool turn is not a tool-use assistant message");
    });
  });

  it("excludes this provider's unsigned thinking from failed attempts, keeping signed thinking, text and successful turns", async () => {
    const options = await setup();
    const signed = {
      type: "thinking",
      thinking: "Complete signed reasoning.",
      thinkingSignature: "sanitized-native-signature",
    } satisfies ThinkingContent;
    const unsigned = {
      type: "thinking",
      thinking: "Interrupted reasoning.",
    } satisfies ThinkingContent;
    const emptyUnsigned = {
      type: "thinking",
      thinking: "",
      thinkingSignature: "",
    } satisfies ThinkingContent;
    const text = { type: "text", text: "Completed visible prefix." } satisfies TextContent;
    const onlyFragment = {
      ...assistant,
      stopReason: "aborted",
      content: [emptyUnsigned],
    } satisfies ConversationMessage;
    const mixed = {
      ...assistant,
      stopReason: "error",
      content: [signed, text, unsigned],
    } satisfies ConversationMessage;
    const successfulUnsigned = {
      ...assistant,
      content: [unsigned, text],
    } satisfies ConversationMessage;
    const recovered = projectRecoveryHistory({
      messages: validateMessages({
        messages: [user, onlyFragment, user, mixed, user, assistant],
      }),
    });
    expect(recovered.messages).toEqual([
      user,
      user,
      { ...mixed, content: [signed, text] },
      user,
      assistant,
    ]);
    expect(recovered.diagnostics).toEqual([
      {
        messageIndex: 1,
        stopReason: "aborted",
        action: "excluded-empty-attempt",
        excludedUnresolvedToolCalls: 0,
        retainedToolResults: 0,
        excludedIncompleteThinking: 1,
      },
      {
        messageIndex: 3,
        stopReason: "error",
        action: "preserved-interrupted-attempt",
        excludedUnresolvedToolCalls: 0,
        retainedToolResults: 0,
        excludedIncompleteThinking: 1,
      },
    ]);
    const records = await readRecords(
      await reconstructSession({ ...options, messages: recovered.messages }),
    );
    expect(JSON.stringify(records)).not.toContain(unsigned.thinking);
    // Successful turns are never projected: unsigned thinking there still fails loudly.
    const untouched = projectRecoveryHistory({
      messages: validateMessages({ messages: [user, successfulUnsigned] }),
    });
    expect(untouched.diagnostics).toEqual([]);
    await expect(reconstructSession({ ...options, messages: untouched.messages })).rejects.toThrow(
      "thinking signature is missing",
    );
    // A stream cannot interrupt a non-final or redacted block, so these shapes are
    // corrupted history: they are kept and must still fail reconstruction loudly.
    for (const content of [
      [unsigned, text],
      [{ ...emptyUnsigned, redacted: true }],
    ] satisfies Extract<ConversationMessage, { role: "assistant" }>["content"][]) {
      const impossible = projectRecoveryHistory({
        messages: validateMessages({
          messages: [user, { ...assistant, stopReason: "error", content }],
        }),
      });
      expect(impossible.diagnostics).toEqual([
        {
          messageIndex: 1,
          stopReason: "error",
          action: "preserved-interrupted-attempt",
          excludedUnresolvedToolCalls: 0,
          retainedToolResults: 0,
          excludedIncompleteThinking: 0,
        },
      ]);
      await expect(
        reconstructSession({ ...options, messages: impossible.messages }),
      ).rejects.toThrow("thinking signature is missing");
    }
  });

  it("canonicalizes cwd and supports long paths without guessing native project hashes; rejects wrong paths and symlink destinations", async () => {
    const options = await setup();
    const messages = validateMessages({ messages: [user, assistant] });
    const alias = join(options.root, "project-alias");
    await symlink(options.cwd, alias);
    const result = await reconstructSession({ ...options, cwd: alias, messages });
    const records = await readRecords(result);
    expect(records[0]?.cwd).toBe(await realpath(options.cwd));
    await expect(reconstructSession({ ...options, cwd: "relative", messages })).rejects.toThrow(
      "must be absolute",
    );
    await expect(
      reconstructSession({ ...options, cwd: join(options.root, "missing"), messages }),
    ).rejects.toThrow();
    const deep = join(options.cwd, "a".repeat(100), "b".repeat(100));
    await mkdir(deep, { recursive: true });
    const longPathSession = await reconstructSession({ ...options, cwd: deep, messages });
    expect((await readRecords(longPathSession))[0]?.cwd).toBe(await realpath(deep));
    expect(dirname(longPathSession.filePath)).toBe(dirname(result.filePath));
    const alternateRoot = join(options.root, "alternate-config");
    const target = join(options.root, "do-not-write");
    await mkdir(alternateRoot);
    await mkdir(target);
    await symlink(target, join(alternateRoot, "pi-claude"));
    await expect(
      reconstructSession({ ...options, claudeConfigDir: alternateRoot, messages }),
    ).rejects.toThrow("not a real directory");
    expect(await readdir(target)).toEqual([]);
  });
});

describe("startup Claude session schema diagnostic", () => {
  it("checks latest session by file metadata, never prompts, and leaves native attachments unchanged", async () => {
    const options = await setup();
    const older = await nativeFixture({ ...options, mtime: timestamp });
    const latest = await nativeFixture({ ...options, mtime: timestamp + 10_000 });
    const before = await readFile(latest.filePath, "utf8");
    const draft = await reconstructSession({
      ...options,
      messages: validateMessages({ messages: [user, assistant] }),
    });
    await utimes(draft.filePath, new Date(timestamp + 30_000), new Date(timestamp + 30_000));
    expect(await checkLatestClaudeSession(options)).toEqual({
      status: "matching",
      filePath: latest.filePath,
    });
    expect(await readFile(latest.filePath, "utf8")).toBe(before);
    // A valid fixture is mutated at the boundary to simulate future Claude drift.
    const changed = [
      ...latest.records,
      { type: "future-record", privatePrompt: "DO_NOT_LEAK_FUTURE_CONTENT" },
    ];
    await writeFile(
      latest.filePath,
      `${changed.map((record) => JSON.stringify(record)).join("\n")}\n`,
    );
    const drift = await checkLatestClaudeSession(options);
    expect(drift.status).toBe("warning");
    if (drift.status !== "warning") throw new Error("expected drift warning");
    expect(drift.warning).toContain("line 5, record future-record: schema mismatch");
    expect(drift.warning).not.toContain("DO_NOT_LEAK");
    expect(drift.warning).not.toContain("PRIVATE_PROMPT");
    expect(drift.warning).not.toContain(options.root);
    expect(await readFile(older.filePath, "utf8")).toContain("PRIVATE_PROMPT_DO_NOT_LOG");
  });

  it("returns unavailable rather than verified without a latest session and does not follow file symlinks", async () => {
    const options = await setup();
    expect((await checkLatestClaudeSession(options)).status).toBe("unavailable");
    const project = join(options.claudeConfigDir, "projects", "-sanitized-project");
    await mkdir(project, { recursive: true });
    const outside = join(options.root, "outside.jsonl");
    await writeFile(outside, "PRIVATE_OUTSIDE_DATA");
    await symlink(outside, join(project, `${randomUUID()}.jsonl`));
    expect((await checkLatestClaudeSession(options)).status).toBe("unavailable");
    expect(await readFile(outside, "utf8")).toBe("PRIVATE_OUTSIDE_DATA");
  });

  it("warns content-free on malformed JSON, oversized sessions and mismatched IDs", async () => {
    const options = await setup();
    const fixture = await nativeFixture(options);
    await writeFile(fixture.filePath, '{"type":"user","content":"PRIVATE_UNFINISHED_PROMPT');
    const malformed = await checkLatestClaudeSession(options);
    expect(malformed.status).toBe("warning");
    expect(JSON.stringify(malformed)).not.toContain("PRIVATE_");
    expect(JSON.stringify(malformed)).toContain("line 1");
    await writeFile(fixture.filePath, "PRIVATE_".repeat(1_100_000));
    expect(JSON.stringify(await checkLatestClaudeSession(options))).toContain(
      "bounded schema-check limit; not verified",
    );
    await writeFile(
      fixture.filePath,
      `${fixture.records.map((record) => JSON.stringify({ ...record, sessionId: randomUUID() })).join("\n")}\n`,
    );
    expect(JSON.stringify(await checkLatestClaudeSession(options))).toContain(
      "session ID mismatch",
    );
  });
});
