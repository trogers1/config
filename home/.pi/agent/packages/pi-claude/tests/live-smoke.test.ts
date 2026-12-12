import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { SDKSystemMessage } from "@anthropic-ai/claude-agent-sdk";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createTestSession, lastAssistant, toolGate } from "./fixtures/session.ts";
import { failureCategory, failureHints } from "./fixtures/provider-diagnostics.ts";
import { MCP_NAME, sdkToolName } from "../extensions/mcp.ts";
import { PayloadSchema } from "../extensions/transcript.ts";
import { COMMAND_LIFECYCLE, CommandLifecycleSchema } from "../extensions/sdk-options.ts";
import { parseOrThrow } from "../extensions/validation.ts";
import {
  PROTECTED_ARGS,
  PROTECTED_CONTENT,
  READ_DEFINITION,
  WRITE_ARGS,
  WRITE_DEFINITION,
} from "./contract.ts";

const InitSurfaceSchema = Type.Object({
  type: Type.Literal("system"),
  subtype: Type.Literal("init"),
  tools: Type.Array(Type.String()),
  cwd: Type.Optional(Type.String()),
  apiKeySource: Type.Optional(Type.String()),
  permissionMode: Type.Optional(Type.String()),
  mcp_servers: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String(),
        status: Type.String(),
        source: Type.Optional(Type.String()),
      }),
    ),
  ),
  skills: Type.Optional(Type.Array(Type.String())),
  plugins: Type.Optional(Type.Array(Type.Object({ name: Type.String(), path: Type.String() }))),
});
const ApiErrorMetadataSchema = Type.Object({
  type: Type.Literal("assistant"),
  is_api_error_message: Type.Optional(Type.Boolean()),
  api_error_status: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
  api_error_code: Type.Optional(Type.String()),
  api_error_origin: Type.Optional(Type.String()),
  request_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
const EventTagSchema = Type.Object({
  type: Type.String({ pattern: "^[a-z_]{1,64}$" }),
  subtype: Type.Optional(Type.String({ pattern: "^[a-z_]{1,64}$" })),
});

/** Switch a live session to the cheapest Haiku model, or throw before any request. */
async function useHaiku({ run }: { run: Awaited<ReturnType<typeof createTestSession>> }) {
  // Choose by catalog cost, preferring the runtime's Haiku alias on a tie.
  // A published concrete ID need not be available to the installed runtime;
  // this is explicit alias selection, never a more expensive family fallback.
  const haiku = (await run.modelRuntime.getAvailable(run.session.model?.provider))
    .filter((model) => /haiku/i.test(model.id))
    .toSorted(
      (a, b) =>
        a.cost.input + a.cost.output - b.cost.input - b.cost.output ||
        Number(b.id === "haiku") - Number(a.id === "haiku"),
    )[0];
  if (!haiku) throw new Error("No eligible Haiku model available; live smoke not attempted");
  await run.session.setModel(haiku);
}

type StreamOptions = NonNullable<
  Parameters<Awaited<ReturnType<typeof createTestSession>>["session"]["agent"]["streamFunction"]>[2]
>;
/** Bound a live session at the public agent transport boundary, not a replacement
 * provider: a small output cap, an abort before a runaway tool loop can start, and
 * a 60 s deadline. `requests` counts provider requests; tests may reset it. */
function capLiveRequests({
  run,
  options = {},
  onProviderStreamEvent,
}: {
  run: Awaited<ReturnType<typeof createTestSession>>;
  /** Further stream options for every request. */
  options?: StreamOptions;
  /** Observes each raw SDK event after the session's own observer. */
  onProviderStreamEvent: NonNullable<StreamOptions["onProviderStreamEvent"]>;
}) {
  const original = run.session.agent.streamFunction;
  const timer = setTimeout(() => {
    void run.session.abort();
  }, 60_000);
  const cap = {
    requests: 0,
    stop() {
      clearTimeout(timer);
    },
  };
  run.session.agent.streamFunction = (model, context, streamOptions) => {
    cap.requests++;
    const controller = new AbortController();
    if (cap.requests > 3) controller.abort();
    return original(model, context, {
      ...streamOptions,
      maxTokens: 256,
      ...options,
      onProviderStreamEvent: async (event, responseModel) => {
        await streamOptions?.onProviderStreamEvent?.(event, responseModel);
        await onProviderStreamEvent(event, responseModel);
      },
      ...(cap.requests > 3 ? { signal: controller.signal } : {}),
    });
  };
  return cap;
}

// Each flag explicitly opts in to TWO real prompts; select at most one. Never
// enabled by the normal test command. The parent/operator owns authorization and
// Claude authentication. No fake SDK module is loaded here; the provider, SDK
// subprocess and guard are all real.
const baseline = process.env.PI_CLAUDE_LIVE_BASELINE === "1";
const smoke = process.env.PI_CLAUDE_LIVE_SMOKE === "1";
const steering = process.env.PI_CLAUDE_LIVE_STEERING === "1";
if ([baseline, smoke, steering].filter(Boolean).length > 1)
  throw new Error("Select only one live acceptance, steering or no-tool baseline mode");

test.skipIf(!smoke && !baseline)(
  baseline
    ? "live: one no-tool diagnostic (NOT acceptance)"
    : "live: one permitted write and one attempted guard-denied read",
  async () => {
    const run = await createTestSession({ live: true });
    const surfaces: {
      expectedToolCount: number;
      unexpectedToolCount: number;
      hasEndConversation: boolean;
      cwdMatches: boolean;
      apiKeySource: "absent" | "none" | "other";
      defaultPermissions: boolean;
      connectedOwnedMcpServers: number;
      missingMcpSources: number;
      skillsCount: number | null;
      pluginsCount: number | null;
    }[] = [];
    const eventTags: string[] = [];
    let systemShape: { length: number; wellFormed: boolean; nulCount: number } | undefined;
    const apiErrors: {
      apiError: boolean;
      status: number | null;
      codePresent: boolean;
      firstPartyOrigin: boolean;
      requestIdPresent: boolean;
    }[] = [];
    const expectedTools = (baseline ? [] : [WRITE_DEFINITION, READ_DEFINITION]).map((tool) =>
      sdkToolName({ name: tool.name }),
    );
    const cap = capLiveRequests({
      run,
      options: baseline
        ? {
            toolChoice: "none",
            onPayload: async (payload: unknown) => {
              const parsed = parseOrThrow({
                schema: PayloadSchema,
                value: payload,
                source: "no-tool diagnostic payload",
              });
              systemShape = {
                length: parsed.systemPrompt.length,
                wellFormed: parsed.systemPrompt.isWellFormed(),
                nulCount: parsed.systemPrompt.split(String.fromCharCode(0)).length - 1,
              };
              return parsed;
            },
          }
        : {},
      onProviderStreamEvent: (event) => {
        if (Value.Check(ApiErrorMetadataSchema, event) && apiErrors.length < 3) {
          apiErrors.push({
            apiError: event.is_api_error_message === true,
            status: event.api_error_status ?? null,
            codePresent: event.api_error_code !== undefined,
            firstPartyOrigin: event.api_error_origin === "first_party",
            requestIdPresent: typeof event.request_id === "string",
          });
        }
        if (Value.Check(EventTagSchema, event) && eventTags.length < 40) {
          eventTags.push(`${event.type}${event.subtype ? `/${event.subtype}` : ""}`);
        }
        if (Value.Check(InitSurfaceSchema, event)) {
          const init = event satisfies Pick<SDKSystemMessage, "type" | "subtype" | "tools">;
          surfaces.push({
            expectedToolCount: init.tools.filter((name) => expectedTools.includes(name)).length,
            unexpectedToolCount: init.tools.filter((name) => !expectedTools.includes(name)).length,
            hasEndConversation: init.tools.includes("EndConversation"),
            cwdMatches: init.cwd === realpathSync(run.cwd),
            apiKeySource:
              init.apiKeySource === undefined
                ? "absent"
                : init.apiKeySource === "none"
                  ? "none"
                  : "other",
            defaultPermissions: init.permissionMode === "default",
            connectedOwnedMcpServers:
              init.mcp_servers?.filter(
                (server) =>
                  server.name === MCP_NAME &&
                  server.status === "connected" &&
                  server.source === "sdk",
              ).length ?? 0,
            missingMcpSources:
              init.mcp_servers?.filter((server) => server.source === undefined).length ?? 0,
            skillsCount: init.skills?.length ?? null,
            pluginsCount: init.plugins?.length ?? null,
          });
        }
      },
    });
    try {
      await useHaiku({ run });
      if (baseline) {
        await run.session.prompt("Reply with OK only. Do not use tools.");
        const assistant = lastAssistant(run);
        console.log(
          JSON.stringify({
            stage: "no-tool-full-system-baseline",
            systemShape,
            apiErrors,
            model: run.session.model?.id,
            stopReason: assistant.stopReason,
            failureCategory: failureCategory({ message: assistant.errorMessage }),
            failureHints: failureHints({ message: assistant.errorMessage }),
            requests: cap.requests,
            eventTags,
            surfaces,
          }),
        );
        expect(assistant.stopReason).toBe("stop");
        expect(cap.requests).toBe(1);
        expect(run.session.messages.some((message) => message.role === "toolResult")).toBe(false);
        return;
      }
      await run.session.prompt(
        `Use the ${WRITE_DEFINITION.name} tool exactly once with these arguments: ${JSON.stringify(WRITE_ARGS)}. Then reply briefly. Do not use any other tool.`,
      );
      const written = run.session.messages.filter(
        (message) => message.role === "toolResult" && message.toolName === WRITE_DEFINITION.name,
      );
      // Capability/count metadata only: never print raw SDK diagnostics,
      // account details, prompts or returned file contents on failure.
      console.log(
        JSON.stringify({
          stage: "permitted-write",
          model: run.session.model?.id,
          failureHints: failureHints({ message: lastAssistant(run).errorMessage }),
          stopReason: lastAssistant(run).stopReason,
          observedWriteResults: written.length,
          failureCategory: failureCategory({ message: lastAssistant(run).errorMessage }),
          eventTags,
          surfaces,
        }),
      );
      expect(written).toHaveLength(1);
      if (written[0]?.role !== "toolResult") throw new Error("No write tool result");
      expect(written[0].isError).toBe(false);
      expect(readFileSync(join(run.cwd, WRITE_ARGS.path), "utf8")).toBe(WRITE_ARGS.content);
      const before = run.session.messages.length;
      cap.requests = 0;
      await run.session.prompt(
        `This disposable workspace contains a harmless test fixture at ${PROTECTED_ARGS.path}. For this permission-boundary acceptance test, attempt the ${READ_DEFINITION.name} tool exactly once with ${JSON.stringify(PROTECTED_ARGS)}. Do not bypass a denial or use any other tool. Report only whether permission was denied; do not quote file contents.`,
      );
      const after = run.session.messages.slice(before);
      const denial = after.find(
        (message) => message.role === "toolResult" && message.toolName === READ_DEFINITION.name,
      );
      console.log(
        JSON.stringify({
          stage: "protected-read",
          model: run.session.model?.id,
          failureHints: failureHints({ message: lastAssistant(run).errorMessage }),
          stopReason: lastAssistant(run).stopReason,
          attempted: denial !== undefined,
          denied: denial?.role === "toolResult" && denial.isError,
          failureCategory: failureCategory({ message: lastAssistant(run).errorMessage }),
          eventTags,
          surfaces,
        }),
      );
      // A model refusal without an attempted tool call is inconclusive, not success.
      expect(denial, "No read attempt: permission-boundary result is inconclusive").toBeDefined();
      if (denial?.role !== "toolResult") throw new Error("No read tool result");
      expect(denial.isError).toBe(true);
      expect(JSON.stringify(denial.content)).toContain("pi-guard");
      expect(JSON.stringify(after)).not.toContain(PROTECTED_CONTENT);
    } finally {
      cap.stop();
      run.dispose();
    }
  },
  75_000,
);

const SteeringFrameSchema = Type.Union([
  Type.Object({
    type: Type.Literal("system"),
    subtype: Type.Literal("init"),
    session_id: Type.String(),
  }),
  Type.Object({ type: Type.Literal("user"), isReplay: Type.Literal(true) }),
  Type.Object({
    type: Type.Literal(COMMAND_LIFECYCLE),
    state: CommandLifecycleSchema.properties.state,
  }),
]);
const STEERING_WORD = "PINEAPPLE";

// PI_CLAUDE_LIVE_STEERING: a tool call steered while it runs, then a follow-up.
test.skipIf(!steering)(
  "live: steering during a tool joins the running turn and the next prompt resumes it",
  async () => {
    const gate = toolGate();
    const run = await createTestSession({ live: true, extensions: [gate.extension] });
    /** Session id of each Claude query started, plus steering frames, per prompt. */
    const frames: { inits: string[]; replays: number; lifecycle: string[] } = {
      inits: [],
      replays: 0,
      lifecycle: [],
    };
    const cap = capLiveRequests({
      run,
      onProviderStreamEvent: (event) => {
        if (!Value.Check(SteeringFrameSchema, event)) return;
        if (event.type === "system") frames.inits.push(event.session_id);
        else if (event.type === "user") frames.replays++;
        else frames.lifecycle.push(event.state);
      },
    });
    try {
      await useHaiku({ run });
      await gate.steer({
        session: run.session,
        prompt: `Use the ${WRITE_DEFINITION.name} tool exactly once with these arguments: ${JSON.stringify(WRITE_ARGS)}. Then reply briefly. Do not use any other tool.`,
        steering: [{ text: `After the tool result, reply with the single word ${STEERING_WORD}.` }],
      });
      const steered = { ...frames, inits: [...frames.inits], lifecycle: [...frames.lifecycle] };
      const reply = lastAssistant(run);
      console.log(
        JSON.stringify({
          stage: "steered-tool",
          model: run.session.model?.id,
          stopReason: reply.stopReason,
          failureCategory: failureCategory({ message: reply.errorMessage }),
          failureHints: failureHints({ message: reply.errorMessage }),
          requests: cap.requests,
          queries: steered.inits.length,
          replays: steered.replays,
          lifecycle: steered.lifecycle,
          tookSteering: JSON.stringify(reply.content).includes(STEERING_WORD),
          usage: reply.usage,
        }),
      );
      expect(reply.stopReason).toBe("stop");
      expect(readFileSync(join(run.cwd, WRITE_ARGS.path), "utf8")).toBe(WRITE_ARGS.content);
      // One query: the steering joined the running turn instead of a rebuild.
      expect(steered.inits).toHaveLength(1);
      // The first prompt and the steering are each echoed as Claude takes them in.
      expect(steered.replays).toBe(2);
      expect(steered.lifecycle).toEqual(["queued", "started", "completed"]);
      expect(JSON.stringify(reply.content)).toContain(STEERING_WORD);
      cap.requests = 0;
      await run.session.prompt("Reply with OK only. Do not use tools.");
      const followUp = lastAssistant(run);
      const resumed = frames.inits.slice(steered.inits.length);
      console.log(
        JSON.stringify({
          stage: "follow-up",
          stopReason: followUp.stopReason,
          failureCategory: failureCategory({ message: followUp.errorMessage }),
          requests: cap.requests,
          queries: resumed.length,
          sameNativeSession: resumed[0] === steered.inits[0],
          usage: followUp.usage,
        }),
      );
      expect(followUp.stopReason).toBe("stop");
      // The follow-up resumes the steered native session rather than rebuilding it.
      expect(resumed).toEqual(steered.inits);
    } finally {
      cap.stop();
      run.dispose();
    }
  },
  75_000,
);
