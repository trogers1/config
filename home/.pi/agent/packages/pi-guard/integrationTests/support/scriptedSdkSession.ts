import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  validateToolArguments,
  type AssistantMessage,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
  type ProviderConfig,
  type ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import {
  parseOrThrow,
  profileConfigFileSchema,
} from "../../modules/policyHelpers";
import { loadProfileConfig } from "../../modules/profileConfig";
import { emptyUsage, scriptedModelCapabilities } from "./scriptedModelShape";
import { piRuntimeInputs } from "../../modules/piRuntimeInputs";

export type ScriptedToolCall = Pick<ToolCall, "name" | "arguments">;

const providerId = "guard-scripted-fixture";
const scriptedModel = {
  id: "scripted",
  name: "Scripted Guard fixture",
  ...scriptedModelCapabilities,
} satisfies ProviderModelConfig;

/**
 * A disposable directory with a workspace and agent dir, and Guard pointed
 * at a schema-validated profile config inside it.
 */
export function createScriptedSdkWorkspace({
  config,
}: {
  /** The profile config, given the workspace path it may need to name. */
  readonly config: (paths: { readonly cwd: string }) => unknown;
}) {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(tmpdir(), "guard-sdk-")),
  );
  const cwd = path.join(directory, "workspace");
  const agentDir = path.join(directory, "agent");
  fs.mkdirSync(cwd);
  fs.mkdirSync(agentDir);
  const configPath = path.join(directory, "profiles.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      parseOrThrow({
        unverifiedData: config({ cwd }),
        schema: profileConfigFileSchema,
        message: "Invalid scripted SDK fixture",
      }),
    ),
  );
  // The file schema admits profiles the loader rejects after composition
  // (for example one without writePaths); Guard would then fail closed on
  // every call and a deny test would pass vacuously. Load it as Guard does.
  loadProfileConfig({ runtimeInputs: piRuntimeInputs({}), configPath });
  return {
    directory,
    cwd,
    agentDir,
    configPath,
    dispose: () => fs.rmSync(directory, { recursive: true, force: true }),
  };
}

/**
 * A model whose every request is scripted: `enqueue` one tool call, and the
 * next prompt's first request asks for it; the request after its tool result
 * ends the turn. Arguments
 * must already be in the form the declared tool validates, exactly as a real
 * model must send them.
 */
export async function createScriptedModel({
  agentDir,
}: {
  readonly agentDir: string;
}) {
  const pending: ScriptedToolCall[] = [];
  let toolCallSequence = 0;
  const provider = {
    api: "openai-completions",
    apiKey: "local-fixture-not-a-real-key",
    baseUrl: "https://invalid.invalid",
    models: [scriptedModel],
    streamSimple(model, context) {
      const message: AssistantMessage = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        content: [],
        stopReason: "stop",
        timestamp: Date.now(),
        usage: emptyUsage(),
      };
      // A request that follows a user prompt starts a turn: ask for the next
      // scripted call. One that follows its tool result ends the turn. An
      // aborted turn never gets that second request, so state cannot leak
      // into the next prompt.
      const startsTurn = context.messages.at(-1)?.role === "user";
      const next = startsTurn ? pending.shift() : undefined;
      if (startsTurn && !next)
        throw new Error("Unexpected model request without a scripted call");
      const reason = next ? "toolUse" : "stop";
      message.stopReason = reason;
      if (next) {
        const declaration = getCurrentTools(context.messages).find(
          (tool) => tool.name === next.name,
        );
        if (!declaration)
          throw new Error(`Scripted tool is not declared: ${next.name}`);
        const delivered: unknown = validateToolArguments(declaration, {
          type: "toolCall",
          id: "validation",
          ...next,
        });
        if (!isDeepStrictEqual(delivered, next.arguments))
          throw new Error(
            `Scripted ${next.name} arguments are not in validated form`,
          );
        message.content.push({
          type: "toolCall",
          id: `scripted-${++toolCallSequence}`,
          ...next,
        });
      } else {
        message.content.push({ type: "text", text: "Done." });
      }
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason, message });
      stream.end();
      return stream;
    },
  } satisfies ProviderConfig;

  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: path.join(agentDir, "models-store.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider(providerId, provider);
  const model = modelRuntime.getModel(providerId, scriptedModel.id);
  if (!model) throw new Error("Scripted model registration failed");
  return {
    modelRuntime,
    model,
    /** Script the next tool call; returns the id the model will give it. */
    enqueue: (call: ScriptedToolCall): string => {
      pending.push(call);
      return `scripted-${toolCallSequence + pending.length}`;
    },
    assertDrained: (): void => {
      if (pending.length > 0)
        throw new Error("A scripted tool call was not requested");
    },
  };
}

/** The tool result the session recorded for one tool call, with its text. */
export function toolResultFor({
  messages,
  toolCallId,
}: {
  readonly messages: readonly { readonly role: string }[];
  readonly toolCallId: string;
}): { result: ToolResultMessage; text: string } {
  const result = messages.find(
    (message): message is ToolResultMessage =>
      message.role === "toolResult" &&
      "toolCallId" in message &&
      message.toolCallId === toolCallId,
  );
  if (!result)
    throw new Error(`No tool result for scripted call ${toolCallId}`);
  const text = result.content
    .filter((content) => content.type === "text")
    .map((content) => content.text)
    .join("\n");
  return { result, text };
}

/**
 * A real SDK session (resource loader, extension runner, agent loop, built-in
 * tools) whose only fake is the model (see `createScriptedModel`).
 */
export async function createScriptedSdkSession({
  cwd,
  agentDir,
  extensionFactories,
  defaultTools,
}: {
  readonly cwd: string;
  readonly agentDir: string;
  readonly extensionFactories: ExtensionFactory[];
  readonly defaultTools?: string[];
}) {
  const { modelRuntime, model, enqueue, assertDrained } =
    await createScriptedModel({ agentDir });
  const settingsManager = SettingsManager.inMemory({
    ...(defaultTools ? { defaultTools } : {}),
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories,
  });
  await resourceLoader.reload();
  const created = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(cwd),
  });
  const { session } = created;
  const extensionErrors: unknown[] = [];
  await session.bindExtensions({
    mode: "json",
    onError: (error) => extensionErrors.push(error),
  });

  return {
    session,
    loadErrors: created.extensionsResult.errors,
    extensionErrors,
    /** Have the model call one tool; return that call's real tool result. */
    async runToolCall(call: ScriptedToolCall): Promise<{
      result: ToolResultMessage;
      text: string;
    }> {
      const toolCallId = enqueue(call);
      await session.prompt(`Run scripted ${call.name} call ${toolCallId}.`);
      assertDrained();
      return toolResultFor({ messages: session.messages, toolCallId });
    },
    dispose: () => session.dispose(),
  };
}
