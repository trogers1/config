// An SDK Pi session running the real dev-session extension in the caller's
// tmux pane, the way a dev agent pane runs Pi. Pi's faux provider stands in
// for the LLM so no account, model or network is needed; it shows that a turn
// ran, nothing about what a real model does.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
// Match the extension typecheck's SDK, not an unrelated global Pi install.
const modules = join(root, "home/.pi/agent/packages/pi-guard-subagents/node_modules/@earendil-works");
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import(join(modules, "pi-coding-agent/dist/index.js"));
const faux = await import(join(modules, "pi-ai/dist/providers/faux.js"));
const { fauxProvider } = faux;
export const { fauxAssistantMessage } = faux;

/** Start and bind the session; extension errors collect in `errors`.
 * `replies` is a count of instant answers, or the faux provider's steps. */
export async function startDevSession({ replies }) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-dev-session-"));
  const agentDir = join(cwd, "agent");
  const provider = fauxProvider();
  provider.setResponses(Array.isArray(replies) ? replies : Array.from({ length: replies }, () => fauxAssistantMessage("ack")));
  const modelRuntime = await ModelRuntime.create({ agentDir });
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.setRuntimeApiKey(provider.provider.id, "unused");
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true,
    additionalExtensionPaths: [join(root, "home/.pi/agent/extensions/dev-session.ts")],
  });
  await resourceLoader.reload();
  const { session, extensionsResult } = await createAgentSession({
    cwd, agentDir, resourceLoader, settingsManager, modelRuntime, model: provider.getModel(),
    sessionManager: SessionManager.inMemory(cwd), tools: [],
  });
  if (extensionsResult.errors.length) throw new Error(JSON.stringify(extensionsResult.errors));
  const errors = [];
  await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error) });
  return { session, errors };
}
