import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionError,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import { CLAUDE_BRIDGE_PROVIDER } from "../../../pi-guard-subagents/extensions/interactive/provider-extensions.ts";
import {
  profileConfigFileSchema,
  type ProfileConfigFile,
} from "../../../pi-guard/modules/policyHelpers.ts";
import guard from "../../../pi-guard/extensions/guard.ts";
import piClaude from "../../extensions/index.ts";
import { parseJson } from "../../extensions/validation.ts";
import { createFakeClaudeCli } from "./claude-cli.ts";
import { CLAUDE_EXECUTABLE_ENV } from "../../extensions/cli.ts";
import { CLAUDE_PROJECTS_DIRECTORY } from "../../extensions/reconstruction/index.ts";
import {
  PROTECTED_ARGS,
  PROTECTED_SKILL_ARGS,
  SKILL_READ_ARGS,
  PROTECTED_CONTENT,
  READ_DEFINITION,
  WRITE_DEFINITION,
  WRITE_ARGS,
} from "../contract.ts";

export function lastAssistant({ session }: { session: AgentSession }): AssistantMessage {
  const message = session.messages.findLast((entry) => entry.role === "assistant");
  if (message?.role !== "assistant") throw new Error("Pi produced no assistant result");
  return message;
}

/** Holds the first guarded tool call so a test can queue steering for its batch. */
export function toolGate() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    extension: ((pi) => {
      pi.on("tool_call", async () => {
        entered.resolve();
        await released.promise;
      });
    }) satisfies ExtensionFactory,
    /** Prompt, queue steering while the tool is held, then let the run finish. */
    async steer({
      session,
      prompt,
      steering,
      beforeSteer,
      whileRunning,
    }: {
      session: AgentSession;
      prompt: string;
      steering: { text: string; images?: ImageContent[] }[];
      /** Runs once the tool is held, before the steering is queued. */
      beforeSteer?: () => void;
      /** Runs once the tool is released, while the run is still pending. */
      whileRunning?: () => Promise<void>;
    }) {
      const pending = session.prompt(prompt);
      try {
        await Promise.race([
          entered.promise,
          pending.then(() => {
            throw new Error(
              `Run ended before steering: ${lastAssistant({ session }).errorMessage}`,
            );
          }),
        ]);
        beforeSteer?.();
        for (const { text, images } of steering) await session.steer(text, images);
      } finally {
        released.resolve();
      }
      await whileRunning?.();
      await pending;
    },
  };
}

/** A temporary session root. Pi, guard policy and child CLI assertions share one
 * filesystem identity: macOS may spell it /var or /private/var. */
export function createSessionRoot() {
  return realpathSync(mkdtempSync(join(tmpdir(), "owned-pi-claude-")));
}
/** Where a non-live test session keeps its workspace and Claude config. */
export function sessionLayout({ root }: { root: string }) {
  const claudeConfigDir = join(root, "claude");
  return {
    workspace: join(root, "workspace"),
    agentDir: join(root, "agent"),
    cli: join(root, "cli"),
    sessions: join(root, "sessions"),
    claudeConfigDir,
    claudeProjects: join(claudeConfigDir, CLAUDE_PROJECTS_DIRECTORY),
  };
}

export async function createTestSession({
  extensions = [],
  live = false,
  trusted = true,
  history,
  settings,
  thinkingLevel = "off",
  tools = [WRITE_DEFINITION.name, READ_DEFINITION.name],
  root,
}: {
  extensions?: ExtensionFactory[];
  live?: boolean;
  trusted?: boolean;
  history?: SessionManager;
  settings?: Parameters<typeof SettingsManager.inMemory>[0];
  thinkingLevel?: NonNullable<Parameters<typeof createAgentSession>[0]>["thinkingLevel"];
  /** The Pi tools the session offers. */
  tools?: NonNullable<Parameters<typeof createAgentSession>[0]>["tools"];
  /** A caller-owned root kept across sessions, like a later Pi process on the
   * same machine and workspace. It is not removed on dispose. */
  root?: string;
} = {}) {
  const temp = root ?? createSessionRoot();
  const layout = sessionLayout({ root: temp });
  function removeRoot() {
    if (!root) rmSync(temp, { recursive: true, force: true });
  }
  const savedEnv = { ...process.env };
  const savedCwd = process.cwd();
  function restoreEnvironment() {
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  }
  try {
    if (!live) {
      for (const key of Object.keys(process.env)) {
        if (/^(ANTHROPIC_|CLAUDE_|AWS_|GOOGLE_|AZURE_|PI_SUBAGENT_|PI_GUARD_)/.test(key))
          delete process.env[key];
      }
      process.env.HOME = temp;
      process.env.USERPROFILE = temp;
      process.env.CLAUDE_CONFIG_DIR = layout.claudeConfigDir;
    }
    // Live opt-in keeps the operator's normal Claude auth/config context. Never
    // copy credentials: changing CLAUDE_CONFIG_DIR can select a different macOS
    // keychain service. Non-live sessions above always use disposable state.
    const fakeCli = live ? undefined : createFakeClaudeCli({ directory: layout.cli });
    if (fakeCli) process.env[CLAUDE_EXECUTABLE_ENV] = fakeCli.executable;
    process.env.PI_CODING_AGENT_DIR = layout.agentDir;
    process.env.PI_OFFLINE = "1";
    const cwd = layout.workspace;
    const agentDir = layout.agentDir;
    mkdirSync(cwd, { recursive: !!root });
    // A real Pi CLI starts in its session workspace. Guard captures that process
    // directory when its extension factory runs, independently of session.cwd.
    process.chdir(cwd);
    mkdirSync(agentDir, { recursive: !!root });
    writeFileSync(join(cwd, PROTECTED_ARGS.path), PROTECTED_CONTENT);
    const profile = {
      defaultProfile: "provider-test",
      profiles: {
        "provider-test": {
          description: "Hermetic provider tool boundary",
          extends: ["builtin:default"],
          readPaths: [
            { pattern: join(cwd, PROTECTED_ARGS.path), decision: "deny", contexts: ["read"] },
            { pattern: join(cwd, PROTECTED_SKILL_ARGS.path), decision: "deny", contexts: ["read"] },
            { pattern: join(cwd, SKILL_READ_ARGS.path), decision: "allow", contexts: ["read"] },
            { pattern: join(cwd, WRITE_ARGS.path), decision: "allow", contexts: ["read"] },
          ],
        },
      },
    } satisfies ProfileConfigFile;
    const config = join(temp, "profiles.jsonc");
    const text = JSON.stringify(profile);
    parseJson({ text, schema: profileConfigFileSchema, source: config });
    writeFileSync(config, text);
    // All environment changes are restored by dispose(), including on setup failure.
    process.env.PI_GUARD_PROFILE_CONFIG = config;
    process.env.PI_SUBAGENT_PROFILE = profile.defaultProfile;
    const settingsManager = SettingsManager.inMemory({
      defaultProvider: CLAUDE_BRIDGE_PROVIDER,
      retry: { enabled: false },
      compaction: { enabled: false },
      ...settings,
    });
    settingsManager.setProjectTrusted(trusted);
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [piClaude, guard, ...extensions],
    });
    await loader.reload({ resolveProjectTrust: async () => trusted });
    const errors = loader.getExtensions().errors;
    if (errors.length) throw new Error(`Test extension loading failed: ${JSON.stringify(errors)}`);
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      resourceLoader: loader,
      settingsManager,
      thinkingLevel,
      tools,
      sessionManager: history ?? SessionManager.inMemory(cwd),
    });
    const extensionErrors: ExtensionError[] = [];
    await session.bindExtensions({ onError: (error) => extensionErrors.push(error) });
    const available = live
      ? await modelRuntime.getAvailable(CLAUDE_BRIDGE_PROVIDER)
      : modelRuntime.getModels(CLAUDE_BRIDGE_PROVIDER);
    const model = [...available].sort(
      (a, b) => a.cost.input + a.cost.output - b.cost.input - b.cost.output,
    )[0];
    if (!model) throw new Error("Owned provider did not register an eligible chat model");
    await session.setModel(model);
    const events: AgentSessionEvent[] = [];
    session.subscribe((event) => events.push(event));
    return {
      temp,
      cwd,
      agentDir,
      session,
      modelRuntime,
      events,
      extensionErrors,
      claudeExecutable: fakeCli?.executable,
      unexpectedClaudeExecution: fakeCli?.unexpectedExecution,
      cliMetadataRequests: fakeCli?.metadataRequests,
      cliAuthRequests: fakeCli?.authRequests,
      cliAuthResponse: fakeCli?.authResponse,
      dispose() {
        try {
          session.dispose();
        } finally {
          restoreEnvironment();
          removeRoot();
        }
      },
    };
  } catch (error) {
    restoreEnvironment();
    removeRoot();
    throw error;
  }
}
