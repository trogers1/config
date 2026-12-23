import {
  query,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Value } from "typebox/value";
import {
  collapseSystemMessages,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createOutput, type Output } from "./stream.ts";
import { createRendezvous, MCP_NAME, sdkToolName } from "./mcp.ts";
import {
  buildSdkOptions,
  COMMAND_LIFECYCLE,
  CommandLifecycleSchema,
  UndeliveredCommandStateSchema,
} from "./sdk-options.ts";
import { nativeSystemPrompt, PROMPT_MODE } from "./prompt.ts";
import { componentMismatchReason } from "./components.ts";
import {
  effectiveSdkEnvironment,
  verifyCliAuthRoute,
  verifySdkAccountRoute,
} from "./auth-route.ts";
import { CLAUDE_EXECUTABLE_ENV, createClaudeExecutableResolver } from "./cli.ts";
import {
  currentUser,
  deliveryResults,
  DeliverySchema,
  deliverySteering,
  effectiveHistory,
  fingerprint,
  FingerprintSchema,
  historyIdentity,
  HistorySchema,
  PayloadSchema,
  prepareHistory,
  steeringContent,
  steeringMessages,
  type Steering,
  userContent,
  type WireState,
} from "./transcript.ts";
import { boundedQuotedIdentity, parseJson, parseOrThrow } from "./validation.ts";
import {
  nativeSessionExists,
  reconstructSession,
  type ConversationMessage,
} from "./reconstruction/index.ts";
import { UuidSchema, type RecoveryDiagnostic } from "./reconstruction/schema.ts";
import { CLAUDE_BRIDGE_PROVIDER } from "../../pi-guard-subagents/extensions/interactive/provider-extensions.ts";

export const STEERING_NOT_TAKEN =
  "pi-claude: Claude continued without the steering sent during its tool batch";
export const ABANDONED_RESPONSE_NOT_STREAMED =
  "pi-claude: Claude abandoned a stalled response and did not stream its retry or continuation";

/** Steering not taken, with what Claude CLI reported for each message. */
function steeringNotTaken({ pending }: { pending: Generation["pendingSteering"] }): Error {
  const states = [...pending.values()];
  const reported = UndeliveredCommandStateSchema.anyOf
    .map(({ const: state }) => ({ state, count: states.filter((s) => s === state).length }))
    .filter(({ count }) => count > 0)
    .map(({ state, count }) => `${count} ${state}`);
  const silent = states.filter((state) => state === undefined).length;
  const causes = [
    ...(reported.length ? [`Claude CLI reported ${reported.join(", ")}`] : []),
    ...(silent ? [`${silent} never taken into the turn`] : []),
  ];
  return new Error(
    `${STEERING_NOT_TAKEN}: ${states.length} message(s) not delivered (${causes.join("; ")}). They remain in Pi history; send another prompt to rebuild the conversation with them.`,
  );
}
const unexpectedSurface =
  "pi-claude: SDK advertised an unexpected native tool, plugin, skill or MCP surface";

export type SessionBinding = {
  cwd: string;
  trusted: boolean;
  warn: ({ message }: { message: string }) => void;
};
/** A completed native session that can continue the same Pi history. Pi saves
 * it as a custom session entry so a later process can resume it too. */
export const CHECKPOINT_ENTRY = "pi-claude-checkpoint-v1";
export const CHECKPOINT_SOURCE = "saved pi-claude checkpoint";
/** The saved checkpoint entries among Pi session entries, oldest first. */
export function checkpointEntries({ entries }: { entries: SessionEntry[] }): CustomEntry[] {
  return entries.filter(
    (entry): entry is CustomEntry =>
      entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY,
  );
}
export const CheckpointSchema = Type.Object(
  {
    sdkId: UuidSchema,
    // The native session's last entry for this turn: a restored checkpoint forks
    // here, never continuing or modifying the original native session.
    nativeUuid: UuidSchema,
    responseModel: Type.String({ minLength: 1 }),
    authoritative: FingerprintSchema,
    identity: FingerprintSchema,
    wire: FingerprintSchema,
    // Fingerprints, like the history: Pi saves this in every turn's session entry.
    systemPrompt: FingerprintSchema,
  },
  { additionalProperties: false },
);
export type Checkpoint = Static<typeof CheckpointSchema>;
type HeldCheckpoint = Checkpoint & {
  /** Restored from a Pi session entry rather than completed by this process. */
  restored: boolean;
};
type Generation = {
  output: Output | undefined;
  sdk: Query | undefined;
  baseline: Message[];
  wire: ConversationMessage[];
  sourceSystem: string;
  systemPrompt: string;
  identity: string;
  parked: boolean;
  awaitingDispatch: boolean;
  /** Steering sent to the running query that Claude has not yet taken into its
   * turn, with the undelivered state Claude CLI reported for it, if any. */
  pendingSteering: Map<string, Static<typeof UndeliveredCommandStateSchema> | undefined>;
  /** Every steering uuid sent to the running query. */
  sentSteering: Set<string>;
  /** Queue steering into the running query; resolves once it is written. */
  steer: (options: { prompts: Steering }) => Promise<void>;
  closed: boolean;
  error: Error | undefined;
  detach: () => void;
  close: (options?: { interrupt?: boolean }) => Promise<void>;
  rendezvous: ReturnType<typeof createRendezvous>;
  request: SimpleStreamOptions;
  startupTimer: ReturnType<typeof setTimeout> | undefined;
  correctionTimer: ReturnType<typeof setTimeout> | undefined;
  dispatchComplete: () => void;
};

/** All state belongs to this extension instance. Live queries, a current wire
 * prefix and one verified native checkpoint are bounded by the owning session. */
export function createSessionProvider({
  bindings,
  summarySessions,
  sourceModels,
}: {
  bindings: Map<string, SessionBinding>;
  summarySessions: WeakMap<AbortSignal, string>;
  sourceModels: ReadonlyMap<string, Model<"anthropic-messages">>;
}) {
  const generations = new Map<string, Generation>();
  const checkpoints = new Map<string, HeldCheckpoint>();
  /** Completed checkpoints not yet saved to their Pi session. */
  const unsaved = new Map<string, Checkpoint>();
  const wires = new Map<string, WireState>();
  const preparing = new Set<string>();
  const executables = createClaudeExecutableResolver();

  async function close({ id }: { id: string }) {
    const generation = generations.get(id);
    if (!generation) return;
    generations.delete(id);
    await generation.close();
  }
  async function forget({ id }: { id: string }) {
    checkpoints.delete(id);
    unsaved.delete(id);
    wires.delete(id);
    preparing.delete(id);
    await close({ id });
  }
  function rememberWire({ key, generation }: { key: string; generation: Generation }) {
    wires.set(key, {
      source: structuredClone(generation.baseline.filter((message) => message.role !== "system")),
      wire: structuredClone(generation.wire),
      sourceSystem: generation.sourceSystem,
      systemPrompt: generation.systemPrompt,
    });
  }

  function stream({
    model,
    context,
    options = {},
  }: {
    model: Model<string>;
    context: TranscriptContext;
    options?: SimpleStreamOptions;
  }) {
    const tools = options.toolChoice === "none" ? [] : getCurrentTools(context.messages);
    const output = createOutput({ model, tools });
    const id = (options.signal && summarySessions.get(options.signal)) ?? options.sessionId;
    const binding = id ? bindings.get(id) : undefined;
    const summary = !!(options.signal && summarySessions.has(options.signal));
    const key = summary ? `${id}:summary` : id;
    const sourceSystem = getCurrentSystemPrompt(context.messages);
    const source = collapseSystemMessages(context).messages.filter(
      (message) => message.role !== "system",
    );
    let owned: Generation | undefined;
    let reserved = false;

    async function run() {
      if (!binding?.trusted || !key)
        throw new Error(
          "pi-claude: Claude delegation requires actual Pi project trust and a bound session",
        );
      if (options.signal?.aborted)
        throw new Error("pi-claude: request aborted before Claude startup");
      if (preparing.has(key))
        throw new Error("pi-claude: concurrent request while Claude request setup is pending");
      preparing.add(key);
      reserved = true;
      const sourceModel = sourceModels.get(model.id);
      if (!sourceModel)
        throw new Error(`pi-claude: no reviewed catalog capabilities for ${model.id}`);
      if (options.env && Object.hasOwn(options.env, CLAUDE_EXECUTABLE_ENV))
        throw new Error(
          `pi-claude: ${CLAUDE_EXECUTABLE_ENV} may only be set in Pi's user-owned process environment, not request/project configuration`,
        );
      const claudeConfigDir = resolve(
        binding.cwd,
        process.env.CLAUDE_CONFIG_DIR ?? resolve(homedir(), ".claude"),
      );
      const env = effectiveSdkEnvironment({
        ambient: process.env,
        request: options.env,
        claudeConfigDir,
        maxTokens: options.maxTokens,
      });
      const executable = await executables.resolve({ cwd: binding.cwd, warn: binding.warn });
      if (options.signal?.aborted)
        throw new Error("pi-claude: request aborted during Claude executable preflight");
      const identity = fingerprint({
        value: {
          cwd: binding.cwd,
          model,
          promptMode: PROMPT_MODE,
          system: sourceSystem,
          tools,
          executable,
          reasoning: options.reasoning,
          thinkingBudgets: options.thinkingBudgets,
          maxTokens: options.maxTokens,
          // Per-request env and where native sessions live; the ambient process
          // environment is excluded so a new process can reuse a checkpoint.
          requestEnv: options.env,
          claudeConfigDir,
        },
      });
      let existing = generations.get(key);
      if (existing?.error) {
        const error = existing.error;
        await close({ id: key });
        existing = undefined;
        if (source.at(-1)?.role !== "user") throw error;
      }
      if (existing && !existing.parked)
        throw new Error("pi-claude: concurrent request for an active Claude session");
      const state = wires.get(key);
      const defaultSystem =
        state?.sourceSystem === sourceSystem ? state.systemPrompt : sourceSystem;
      let history: ConversationMessage[];
      let content: Static<typeof PayloadSchema>["content"];
      let systemPrompt: string;
      let wire: ConversationMessage[];
      const last = source.at(-1);

      const extension = existing ? context.messages.slice(existing.baseline.length) : [];
      const results = extension.filter(
        (message): message is ToolResultMessage => message.role === "toolResult",
      );
      // Pi appends steering queued during the tool batch after the batch's results.
      const queuedAfter = extension.slice(results.length);
      const steering = steeringMessages({ messages: queuedAfter });
      const parkedPrefixMatches =
        existing &&
        results.length > 0 &&
        existing.identity === identity &&
        historyIdentity({ messages: context.messages.slice(0, existing.baseline.length) }) ===
          historyIdentity({ messages: existing.baseline }) &&
        extension.slice(0, results.length).every((message) => message.role === "toolResult") &&
        steering.length === queuedAfter.length;
      if (existing && parkedPrefixMatches) {
        owned = existing;
        existing.parked = false; // reserve before awaiting an inspection hook
        const added = [...results, ...steering];
        const prepared = prepareHistory({
          templates: [...existing.wire, ...added],
          pendingPrompt: false,
          // The parked batch these results answer is the wire's last message.
          liveToolTurn: existing.wire.length - 1,
        });
        const prefixLength = prepared.messages.length - added.length;
        const priorHistory = prepared.messages.slice(0, prefixLength);
        reportRecovery({ binding, diagnostics: prepared.diagnostics });
        const envelope = parseOrThrow({
          schema: DeliverySchema,
          source: "Pi tool-result delivery",
          value: {
            kind: "tool-results",
            systemPrompt: defaultSystem,
            history: structuredClone(priorHistory),
            results: results.map((result) => ({
              toolCallId: result.toolCallId,
              toolName: result.toolName,
              isError: result.isError,
              content: structuredClone(result.content),
            })),
            steering: steering.map((message) => steeringContent({ message })),
          },
        });
        const replacement = await options.onPayload?.(envelope, model);
        const payload = parseJson({
          text: JSON.stringify(replacement ?? envelope),
          schema: DeliverySchema,
          source: "complete tool-delivery payload",
        });
        const delivered = deliveryResults({ templates: results, results: payload.results });
        const steered = deliverySteering({ templates: steering, steering: payload.steering });
        const complete = parseOrThrow({
          schema: HistorySchema,
          value: [...payload.history, ...delivered, ...steered],
          source: "complete Pi tool delivery",
        });
        const { outbound, aligned } = prepared.apply({ history: complete });
        const transformed = outbound.slice(0, prefixLength);
        wire = aligned;
        systemPrompt = payload.systemPrompt;
        // A rebuild sends the last steering message as its prompt, like any user turn.
        const prompt = payload.steering.at(-1);
        history = prompt ? outbound.slice(0, -1) : outbound;
        content = prompt ?? [
          {
            type: "text",
            text: "Continue after the completed Pi tool results in the restored conversation.",
          },
        ];
        // Rewriting already-sent history requires a reset, not pretending that
        // replacing only the new MCP results changes the SDK's earlier context.
        if (
          !existing.closed &&
          systemPrompt === existing.systemPrompt &&
          historyIdentity({ messages: transformed }) === historyIdentity({ messages: priorHistory })
        ) {
          existing.output = output;
          existing.request = options;
          existing.baseline = [...context.messages];
          existing.wire = wire;
          existing.awaitingDispatch = true;
          existing.detach();
          existing.detach = attachAbort({ key, generation: existing, signal: options.signal });
          rememberWire({ key, generation: existing });
          // Validate the results before any steering reaches Claude's queue.
          const delivery = existing.rendezvous.prepareDelivery({ results: delivered });
          // Like a message typed mid-turn in Claude Code: queued before the results
          // are delivered, Claude CLI folds it in before its next model request.
          await existing.steer({ prompts: payload.steering });
          delivery.commit();
          return;
        }
        await close({ id: key });
      } else {
        // Reserve initial/rebuild setup as well: two overlapping requests must
        // not both inspect a stale checkpoint and start competing SDK queries.
        if (existing) {
          owned = existing;
          existing.parked = false;
        }
        const effective = effectiveHistory({ source, state });
        const templates = last?.role === "user" ? effective.slice(0, -1) : effective;
        const effectiveCurrent = effective.at(-1);
        const prepared = prepareHistory({ templates, pendingPrompt: last?.role === "user" });
        reportRecovery({ binding, diagnostics: prepared.diagnostics });
        const current =
          effectiveCurrent?.role === "user"
            ? userContent({ message: effectiveCurrent })
            : "Continue after the completed Pi tool results in the restored conversation.";
        const envelope = parseOrThrow({
          schema: PayloadSchema,
          source: "complete Pi request",
          value: {
            systemPrompt: defaultSystem,
            history: structuredClone(prepared.messages),
            content: typeof current === "string" ? [{ type: "text", text: current }] : current,
          },
        });
        const replacement = await options.onPayload?.(envelope, model);
        const payload = parseJson({
          text: JSON.stringify(replacement ?? envelope),
          schema: PayloadSchema,
          source: "complete request payload",
        });
        const { outbound, aligned } = prepared.apply({ history: payload.history });
        history = outbound;
        content = payload.content;
        systemPrompt = payload.systemPrompt;
        wire =
          last?.role === "user" ? [...aligned, currentUser({ source: last, content })] : aligned;
        if (existing) await close({ id: key });
      }
      if (options.signal?.aborted)
        throw new Error("pi-claude: request cancelled before Claude startup");
      const checkpoint = summary ? undefined : checkpoints.get(key);
      // Taken before any await: a new/uncertain query, or a failed check, must
      // not leave a reusable old checkpoint behind.
      checkpoints.delete(key);
      const authoritativePrefix = last?.role === "user" ? context.messages.slice(0, -1) : undefined;
      const reusable =
        checkpoint &&
        authoritativePrefix &&
        checkpoint.identity === identity &&
        checkpoint.systemPrompt === fingerprint({ value: systemPrompt }) &&
        checkpoint.authoritative === historyIdentity({ messages: authoritativePrefix }) &&
        checkpoint.wire === historyIdentity({ messages: history }) &&
        // Claude may have deleted an old native session since it was saved.
        (!checkpoint.restored ||
          (await nativeSessionExists({ claudeConfigDir, sessionId: checkpoint.sdkId })));
      // A restored checkpoint is forked at its saved entry, never continued.
      const forkCheckpoint = !!reusable && checkpoint.restored;
      const actualModel = reusable
        ? checkpoint.responseModel
        : [...history]
            .reverse()
            .find(
              (message): message is Extract<ConversationMessage, { role: "assistant" }> =>
                message.role === "assistant" &&
                message.provider === CLAUDE_BRIDGE_PROVIDER &&
                message.model === model.id &&
                !!message.responseModel,
            )?.responseModel;
      const sdkModel = actualModel ?? (history.length ? sourceModel.id : model.id);
      const sdkSourceModel = sourceModels.get(sdkModel);
      if (!sdkSourceModel)
        throw new Error(
          `pi-claude: no reviewed catalog capabilities for resolved native model ${sdkModel}`,
        );
      const controller = new AbortController();
      let releaseInput: (() => void) | undefined;
      const inputClosed = new Promise<void>((resolve) => {
        releaseInput = resolve;
      });
      const inputReady = Promise.withResolvers<void>();
      const queued: { message: SDKUserMessage; written: PromiseWithResolvers<void> }[] = [];
      let wake = Promise.withResolvers<void>();
      const rendezvous = createRendezvous({
        tools,
        fail: ({ error }) => failGeneration({ key, generation, error }),
        onComplete: () => generation.dispatchComplete(),
      });
      const generation: Generation = {
        output,
        sdk: undefined,
        baseline: [...context.messages],
        wire,
        sourceSystem,
        systemPrompt,
        identity,
        parked: false,
        awaitingDispatch: false,
        pendingSteering: new Map(),
        sentSteering: new Set(),
        async steer({ prompts }) {
          if (!prompts.length) return;
          const writes = prompts.map((prompt) => {
            const uuid = randomUUID();
            generation.pendingSteering.set(uuid, undefined);
            generation.sentSteering.add(uuid);
            const written = Promise.withResolvers<void>();
            queued.push({
              message: {
                type: "user",
                uuid,
                priority: "next",
                message: { role: "user", content: prompt },
                parent_tool_use_id: null,
                client_composed: true,
              },
              written,
            });
            return written.promise;
          });
          wake.resolve();
          await Promise.race([Promise.all(writes), inputClosed]);
          if (generation.closed)
            throw new Error("pi-claude: Claude query closed before steering was sent");
        },
        closed: false,
        error: undefined,
        detach: () => {},
        request: options,
        startupTimer: undefined,
        correctionTimer: undefined,
        dispatchComplete: () => {},
        rendezvous,
        async close({ interrupt = true } = {}) {
          if (generation.closed) return;
          generation.closed = true;
          generation.detach();
          clearTimeout(generation.startupTimer);
          clearTimeout(generation.correctionTimer);
          releaseInput?.();
          inputReady.resolve(); // unblock the iterable, but closed queries never yield
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const sdk = generation.sdk;
            // interrupt() writes to the transport. Bound that attempt before
            // aborting, then settle MCP calls only once writes are disabled.
            if (sdk && interrupt)
              await Promise.race([
                sdk.interrupt(),
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, 500);
                }),
              ]);
          } finally {
            clearTimeout(timer);
            controller.abort();
            try {
              await rendezvous.close();
            } finally {
              generation.sdk?.close();
            }
          }
        },
      };
      owned = generation;
      generations.set(key, generation);
      generation.detach = attachAbort({ key, generation, signal: options.signal });
      rememberWire({ key, generation });
      await verifyCliAuthRoute({
        executable: executable.path,
        cwd: binding.cwd,
        env,
        signal: controller.signal,
      });
      if (generation.closed)
        throw new Error("pi-claude: request cancelled during Claude auth-status preflight");
      const historicalNames = new Set(
        history.flatMap((message) =>
          message.role === "assistant"
            ? message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : []))
            : [],
        ),
      );
      const toolNameMap = new Map(
        [...historicalNames].map((name) => [name, sdkToolName({ name })]),
      );
      const reconstructed =
        !reusable && history.length
          ? await reconstructSession({
              messages: history,
              cwd: binding.cwd,
              model: sdkModel,
              claudeConfigDir,
              toolNameMap,
            })
          : undefined;
      if (generation.closed)
        throw new Error("pi-claude: request cancelled during history reconstruction");
      async function* input() {
        await inputReady.promise;
        if (generation.closed) return;
        yield {
          type: "user",
          message: { role: "user", content },
          parent_tool_use_id: null,
          client_composed: true,
        } satisfies SDKUserMessage;
        // The SDK writes each message before pulling the next one.
        while (!generation.closed) {
          const next = queued.shift();
          if (!next) {
            await Promise.race([wake.promise, inputClosed]);
            wake = Promise.withResolvers<void>();
            continue;
          }
          yield next.message;
          next.written.resolve();
        }
      }
      const sdkOptions = buildSdkOptions({
        cwd: binding.cwd,
        claudeExecutablePath: executable.path,
        env,
        model,
        sourceModel: sdkSourceModel,
        sdkModel,
        systemPrompt: await nativeSystemPrompt({
          messages: context.messages,
          sourceSystem,
          systemPrompt,
          tools,
        }),
        tools,
        rendezvous,
        controller,
        request: options,
        resume: reusable ? checkpoint.sdkId : reconstructed?.filePath,
        resumeSessionAt: forkCheckpoint ? checkpoint.nativeUuid : undefined,
        forkSession: !!reconstructed || forkCheckpoint,
      });
      generation.sdk = query({ prompt: input(), options: sdkOptions });
      if (generation.closed) {
        generation.sdk.close();
        throw new Error("pi-claude: request cancelled during Claude query startup");
      }
      generation.startupTimer = setTimeout(
        () =>
          failGeneration({
            key,
            generation,
            error: new Error("pi-claude: timed out waiting for Claude SDK initialization"),
          }),
        15_000,
      );
      let account: Awaited<ReturnType<Query["accountInfo"]>>;
      try {
        account = await Promise.race([
          generation.sdk.accountInfo(),
          inputClosed.then(() => {
            throw new Error("Claude initialization closed");
          }),
        ]);
      } catch {
        throw new Error("pi-claude: Claude SDK account initialization failed or was cancelled");
      }
      verifySdkAccountRoute({ account });
      if (generation.closed)
        throw new Error("pi-claude: request cancelled before Claude auth-route validation");
      inputReady.resolve();
      void consume({
        key,
        generation,
        binding,
        model,
        cwd: binding.cwd,
        forkSourceId: reconstructed?.sessionId ?? (forkCheckpoint ? checkpoint.sdkId : undefined),
        resumeId: reusable && !forkCheckpoint ? checkpoint.sdkId : undefined,
        summary,
      }).catch((error: unknown) => {
        failGeneration({
          key,
          generation,
          error: error instanceof Error ? error : new Error("pi-claude: SDK consumer failed"),
        });
      });
    }

    async function consume({
      key,
      generation,
      binding,
      model,
      cwd,
      forkSourceId,
      resumeId,
      summary,
    }: {
      key: string;
      generation: Generation;
      binding: SessionBinding;
      model: Model<string>;
      cwd: string;
      forkSourceId?: string;
      resumeId?: string;
      summary: boolean;
    }) {
      const sdk = generation.sdk;
      if (!sdk) throw new Error("pi-claude: SDK query was not initialized");
      let initialized = false;
      const rejected = new Map<string, string>();
      let rejectionCount = 0;
      let needsCorrection = false;
      let guardedWork = false;
      function correctionDeadline() {
        if (generation.closed || guardedWork || (!needsCorrection && !rejected.size)) {
          clearTimeout(generation.correctionTimer);
          generation.correctionTimer = undefined;
        } else if (!generation.correctionTimer) {
          generation.correctionTimer = setTimeout(
            () =>
              failGeneration({
                key,
                generation,
                error: new Error(
                  "pi-claude: timed out waiting for Claude tool-name correction or rejection evidence",
                ),
              }),
            10_000,
          );
        }
      }
      generation.dispatchComplete = () => {
        guardedWork = false;
        correctionDeadline();
      };
      let sdkId: string | undefined;
      let nativeUuid: string | undefined;
      let responseModel: string | undefined;
      for await (const event of sdk) {
        if (generation.closed) return;
        await generation.request.onProviderStreamEvent?.(event, model);
        if (event.type === "system" && event.subtype === "init") {
          if (
            initialized ||
            event.apiKeySource !== "none" ||
            event.cwd !== cwd ||
            !event.session_id ||
            event.session_id === forkSourceId ||
            (resumeId && event.session_id !== resumeId)
          )
            throw new Error(
              "pi-claude: invalid SDK session initialization, resume or fork identity",
            );
          const expected = tools.map((tool) => sdkToolName({ name: tool.name })).sort();
          const componentReason = componentMismatchReason({ value: event });
          if (
            fingerprint({ value: [...event.tools].sort() }) !== fingerprint({ value: expected }) ||
            event.mcp_servers.some(
              (server) =>
                server.name !== MCP_NAME ||
                server.status !== "connected" ||
                server.source !== "sdk",
            ) ||
            event.mcp_servers.length !== 1 ||
            event.permissionMode !== "default" ||
            componentReason !== undefined
          )
            throw new Error(
              componentReason === undefined
                ? unexpectedSurface
                : `${unexpectedSurface}: ${componentReason}`,
            );
          clearTimeout(generation.startupTimer);
          initialized = true;
          sdkId = event.session_id;
          responseModel = event.model;
          continue;
        }
        if (event.type === "auth_status") {
          if (event.error) throw new Error("pi-claude: Claude authentication failed");
          continue;
        }
        if (event.type === "result" && event.subtype !== "success")
          throw sdkFailure({ message: event.errors.join("; "), kind: event.subtype });
        if (!initialized)
          throw new Error("pi-claude: SDK emitted content before session initialization");
        if ("session_id" in event && event.session_id !== sdkId)
          throw new Error("pi-claude: SDK changed session identity");
        // Absent from the SDK message types. Steering is sent only after init, so a
        // lifecycle frame before init stays rejected as unexpected content.
        const kind: string = event.type;
        if (kind === COMMAND_LIFECYCLE) {
          const frame = parseOrThrow({
            schema: CommandLifecycleSchema,
            value: event,
            source: "Claude CLI command lifecycle",
          });
          // The CLI also reports commands it enqueues itself (scheduled triggers,
          // resume continuations) under fresh uuids, and documents ignoring them.
          if (!generation.sentSteering.has(frame.command_uuid)) continue;
          // Steering the CLI refused, discarded or cancelled never joined a turn
          // that completes, even if its replay already arrived: keep it pending so
          // the turn fails as STEERING_NOT_TAKEN and the next prompt rebuilds with it.
          if (Value.Check(UndeliveredCommandStateSchema, frame.state))
            generation.pendingSteering.set(frame.command_uuid, frame.state);
          continue; // Otherwise informational; the replay acknowledges the steering.
        }
        if (event.type === "tool_progress") {
          if (
            event.task_id !== undefined ||
            event.subagent_type !== undefined ||
            event.subagent_retry !== undefined
          )
            throw new Error("pi-claude: native task/subagent tool progress is not permitted");
          generation.rendezvous.assertProgress({ event });
          continue; // Ownership-validated informational metadata, never a Pi action.
        }
        if ("parent_tool_use_id" in event && event.parent_tool_use_id !== null) {
          // A parent marker is a rejection signal, not proof that the user
          // requested a subagent. Preserve the gate and report only event kind
          // and marker shape so newer runtime metadata can be investigated.
          const kind = boundedQuotedIdentity({ identity: event.type });
          const subtype =
            "subtype" in event && typeof event.subtype === "string"
              ? boundedQuotedIdentity({ identity: event.subtype })
              : "<absent>";
          const marker = typeof event.parent_tool_use_id;
          throw new Error(
            `pi-claude: native Claude subagent events are not permitted: rejected non-top-level SDK event type=${kind}, subtype=${subtype}, parent marker=${marker}. This may be native subagent activity or incompatible runtime metadata; report this event classification before changing the isolation policy. Parent IDs and event content are omitted.`,
          );
        }
        if (event.type === "stream_event") {
          const active = generation.output;
          if (!active)
            throw new Error("pi-claude: SDK continued before Pi supplied its guarded tool results");
          if (event.event.type === "message_start") {
            if (rejected.size)
              throw new Error("pi-claude: Claude continued without rejecting unadvertised tools");
            if (generation.awaitingDispatch) {
              generation.rendezvous.assertComplete();
              if (generation.pendingSteering.size)
                throw steeringNotTaken({ pending: generation.pendingSteering });
              generation.awaitingDispatch = false;
            }
            generation.rendezvous.beginAssistantMessage();
          }
          active.event({ event: event.event });
          if (active.message.responseModel) responseModel = active.message.responseModel;
          if (event.event.type === "message_stop") {
            generation.rendezvous.endAssistantMessage();
            for (const [id, name] of active.rejected) {
              rejected.set(id, name);
              needsCorrection = true;
              if (++rejectionCount > 8)
                throw new Error("pi-claude: too many unadvertised tool attempts");
            }
            correctionDeadline();
            active.rejected.clear();
          }
          if (active.stopped && active.reason === "toolUse" && active.batch().length) {
            const batch = active.batch();
            // A mixed response may await legitimate Pi execution or user approval;
            // never apply the CLI-correction deadline to guarded tool work.
            guardedWork = true;
            needsCorrection = false;
            correctionDeadline();
            generation.rendezvous.expect({ batch });
            if (generation.closed) return;
            active.message.stopReason = "toolUse";
            const completed = structuredClone(active.message);
            generation.baseline = [...generation.baseline, completed];
            generation.wire = [...generation.wire, completed];
            rememberWire({ key, generation });
            generation.parked = true;
            generation.output = undefined;
            active.finish({ reason: "toolUse" });
          }
        } else if (event.type === "user") {
          // Claude CLI echoes each input message as it takes it into a turn.
          if ("isReplay" in event && event.isReplay === true) {
            generation.pendingSteering.delete(event.uuid);
            continue;
          }
          if (Array.isArray(event.message.content)) {
            for (const block of event.message.content) {
              if (block.type !== "tool_result" || !rejected.has(block.tool_use_id)) continue;
              if (block.is_error !== true)
                throw new Error("pi-claude: unadvertised tool was not rejected by Claude CLI");
              rejected.delete(block.tool_use_id);
              correctionDeadline();
            }
          }
        } else if (event.type === "assistant") {
          nativeUuid = event.uuid;
          if (event.error) {
            const detail = event.message.content
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .join("\n");
            throw sdkFailure({ message: detail, kind: event.error });
          }
          generation.output?.confirm({ content: event.message.content });
        } else if (event.type === "result") {
          if (event.is_error)
            throw new Error(`pi-claude: Claude returned an error: ${event.result}`);
          generation.rendezvous.assertComplete();
          // Never checkpoint a native session that lacks steering Pi history has.
          if (generation.pendingSteering.size)
            throw steeringNotTaken({ pending: generation.pendingSteering });
          if (rejected.size || needsCorrection)
            throw new Error(
              "pi-claude: unadvertised tool attempts ended without a corrected Pi call",
            );
          const active = generation.output;
          if (!active || generation.parked || !sdkId || !nativeUuid || !responseModel)
            throw new Error(
              "pi-claude: SDK completed with unresolved Pi tools or missing session metadata",
            );
          // The SDK can deliver the retry or continuation of an abandoned stream
          // only as completed assistant messages, which Pi does not read as content.
          if (active.abandoned) throw new Error(ABANDONED_RESPONSE_NOT_STREAMED);
          active.message.stopReason = active.reason;
          const completed = structuredClone(active.message);
          generation.baseline = [...generation.baseline, completed];
          generation.wire = [...generation.wire, completed];
          await generation.close({ interrupt: false });
          rememberWire({ key, generation });
          // Native rejection exchanges are intentionally not executable Pi history.
          // Rebuild from normalized guarded history instead of resuming a divergent prefix.
          if (!summary && !rejectionCount) {
            const checkpoint = {
              sdkId,
              nativeUuid,
              responseModel,
              authoritative: historyIdentity({ messages: generation.baseline }),
              identity: generation.identity,
              wire: historyIdentity({
                messages: prepareHistory({ templates: generation.wire, pendingPrompt: false })
                  .messages,
              }),
              systemPrompt: fingerprint({ value: generation.systemPrompt }),
            } satisfies Checkpoint;
            checkpoints.set(key, { ...checkpoint, restored: false });
            unsaved.set(key, checkpoint);
          }
          generations.delete(key);
          active.finish({ reason: active.reason });
          return;
        } else handleNotification({ event, binding });
      }
      if (!generation.closed)
        throw new Error("pi-claude: SDK stream ended without a terminal result");
    }

    void run()
      .catch(async (error: unknown) => {
        const failure = error instanceof Error ? error : new Error("pi-claude: request failed");
        output.fail({ error: failure, aborted: !!options.signal?.aborted });
        if (key && owned && generations.get(key) === owned) {
          checkpoints.delete(key);
          try {
            await close({ id: key });
          } catch (cleanupError) {
            output.fail({ error: cleanupError instanceof Error ? cleanupError : failure });
          }
        }
      })
      .finally(() => {
        if (reserved && key) preparing.delete(key);
      });
    return output.stream;
  }

  function attachAbort({
    key,
    generation,
    signal,
  }: {
    key: string;
    generation: Generation;
    signal?: AbortSignal;
  }) {
    const abort = () =>
      failGeneration({
        key,
        generation,
        error: new Error("pi-claude: request aborted"),
        aborted: true,
      });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    return () => signal?.removeEventListener("abort", abort);
  }
  function failGeneration({
    key,
    generation,
    error,
    aborted = false,
  }: {
    key: string;
    generation: Generation;
    error: Error;
    aborted?: boolean;
  }) {
    checkpoints.delete(key);
    generation.error = error;
    generation.output?.fail({ error, aborted });
    void generation.close().catch(() => {
      generation.error = new Error(`${error.message}; Claude SDK cleanup also failed`);
    });
  }
  /** The checkpoint completed since the last call, for saving to the Pi session. */
  function takeUnsaved({ id }: { id: string }): Checkpoint | undefined {
    const checkpoint = unsaved.get(id);
    unsaved.delete(id);
    return checkpoint;
  }
  /** A checkpoint saved by an earlier process; it is re-validated before any reuse. */
  function restore({ id, checkpoint }: { id: string; checkpoint: Checkpoint }) {
    // Pi closes a session (forget) before any reload, switch or fork, so a held
    // checkpoint here means that lifecycle assumption broke.
    if (checkpoints.has(id))
      throw new Error("pi-claude: a checkpoint is already held for this Pi session");
    checkpoints.set(id, { ...checkpoint, restored: true });
  }
  return { stream, close, forget, takeUnsaved, restore };
}

function reportRecovery({
  binding,
  diagnostics,
}: {
  binding: SessionBinding;
  diagnostics: RecoveryDiagnostic[];
}) {
  for (const diagnostic of diagnostics) {
    const counts =
      diagnostic.action === "recorded-unknown-tool-outcomes"
        ? `tool calls without a result in this history, sent to Claude with unknown outcome: ${diagnostic.unknownOutcomeToolCalls}; retained tool results: ${diagnostic.retainedToolResults}`
        : `excluded unresolved tools: ${diagnostic.excludedUnresolvedToolCalls}; retained tool results: ${diagnostic.retainedToolResults}; excluded incomplete thinking: ${diagnostic.excludedIncompleteThinking}`;
    binding.warn({
      message: `pi-claude: recovery ${diagnostic.action} at history index ${diagnostic.messageIndex} (${diagnostic.stopReason}); ${counts}`,
    });
  }
}

function sdkFailure({ message, kind }: { message: string; kind: string }) {
  const overflow = /^(?:Error: )?(?:prompt is too long|context_length_exceeded)(?:\b|:)/i.test(
    message,
  );
  return new Error(
    `pi-claude: ${overflow ? "context_length_exceeded" : `Claude ${kind}`}${message ? `: ${message}` : ""}`,
  );
}
function handleNotification({ event, binding }: { event: SDKMessage; binding: SessionBinding }) {
  if (event.type === "user") return;
  if (event.type === "rate_limit_event") {
    const { status, rateLimitType, overageStatus, isUsingOverage, overageDisabledReason } =
      event.rate_limit_info;
    // Subscription limits and paid overage are reported separately. Only Claude
    // knows whether the request can proceed; this notification is not terminal.
    if (
      status === "allowed" &&
      isUsingOverage !== true &&
      overageStatus !== "allowed_warning" &&
      overageStatus !== "rejected"
    )
      return;
    const fields = Object.entries({
      status,
      rateLimitType,
      overageStatus,
      isUsingOverage,
      overageDisabledReason,
    }).flatMap(([name, value]) =>
      typeof value === "string"
        ? [`${name}=${boundedQuotedIdentity({ identity: value })}`]
        : typeof value === "boolean"
          ? [`${name}=${value}`]
          : [],
    );
    binding.warn({ message: `pi-claude: Claude rate limit notice (${fields.join(", ")})` });
    return;
  }
  // Progress estimates are not assistant content or authoritative billed usage.
  // The native slash-command inventory is unused: Pi owns commands and skills.
  if (
    event.type === "system" &&
    (event.subtype === "status" ||
      event.subtype === "api_retry" ||
      event.subtype === "thinking_tokens" ||
      event.subtype === "commands_changed")
  )
    return;
  throw new Error(
    `pi-claude: unsupported SDK event ${event.type}${"subtype" in event ? `/${event.subtype}` : ""}`,
  );
}
