import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  AgentSessionRuntime,
  createAgentSessionFromServices,
  createAgentSessionServices,
  createCodemodeExtension,
  InteractiveMode,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import { expect, vi } from "vitest";
import guard from "../../extensions/guard";
import {
  createScriptedModel,
  toolResultFor,
  type ScriptedToolCall,
} from "./scriptedSdkSession";

/** One rendered dialog to wait for, and the keys that answer it. */
export type DialogAnswer = {
  readonly marker: string;
  readonly keys: readonly string[];
};

const pollMs = 50;
const focusSettleMs = 100;
const deadlineMs = 4500;

/**
 * A real InteractiveMode over a real SDK session with Guard and codemode.
 * Only the terminal and the model are fake: rendering, focus, keyboard
 * dispatch, Guard's custom components, and nested tools are real. No fake
 * ctx.ui is bound.
 */
export async function startInteractiveSdkSession({
  directory,
}: {
  /** Receives `workspace/` (the session cwd, created if missing) and `agent/`. */
  readonly directory: string;
}) {
  // InteractiveMode checks for updates and fetches at startup unless
  // offline. Callers restore it with vi.unstubAllEnvs().
  vi.stubEnv("PI_OFFLINE", "1");
  const cwd = path.join(directory, "workspace");
  const agentDir = path.join(directory, "agent");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  let input: ((data: string) => void) | undefined;
  let output = "";
  const terminal = {
    columns: 160,
    rows: 60,
    kittyProtocolActive: false,
    start(onInput) {
      input = onInput;
    },
    stop() {
      input = undefined;
    },
    async drainInput() {},
    write(data) {
      output += stripVTControlCharacters(data);
    },
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  } satisfies Terminal;
  const scripted = await createScriptedModel({ agentDir });
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    modelRuntime: scripted.modelRuntime,
    settingsManager: SettingsManager.inMemory({
      defaultTools: ["+codemode"],
      retry: { enabled: false },
      compaction: { enabled: false },
      quietStartup: true,
    }),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [guard, createCodemodeExtension({ mode: "on" })],
    },
  });
  const created = await createAgentSessionFromServices({
    services,
    model: scripted.model,
    sessionManager: SessionManager.inMemory(cwd),
  });
  expect(created.extensionsResult.errors).toEqual([]);
  const { session } = created;
  const runtime = new AgentSessionRuntime(session, services, () =>
    Promise.reject(new Error("Unexpected session replacement")),
  );
  const ui = new InteractiveMode(runtime, { terminal });
  await ui.init();
  output = "";
  const events: string[] = [];
  session.subscribe((event) => {
    if (event.type.startsWith("tool_execution"))
      events.push(JSON.stringify(event));
  });
  let stopped = false;

  /** Resolve once `marker` renders at or after `from`, with where it ends. */
  async function waitForRender({
    marker,
    from,
  }: {
    readonly marker: string;
    readonly from: number;
  }): Promise<number> {
    const deadline = Date.now() + deadlineMs;
    while (output.indexOf(marker, from) < 0) {
      if (Date.now() > deadline)
        throw new Error(
          `"${marker}" did not render; terminal tail: ${output.slice(-2000)}; events: ${events.join("\n")}`,
        );
      await delay(pollMs);
    }
    // Let the dialog finish rendering and take focus before typing into it.
    // (Output never goes quiet: the Working indicator keeps redrawing.)
    await delay(focusSettleMs);
    return output.length;
  }

  /**
   * Type keys; returns the output position before them. Pi renders
   * synchronously on input, so a dialog that the keys open appears after
   * that position, possibly before `type` returns.
   */
  function type({ keys }: { readonly keys: readonly string[] }): number {
    const before = output.length;
    for (const key of keys) input?.(key);
    return before;
  }

  /** Start one scripted tool call; the prompt runs until settled. */
  function startToolCall({ call }: { readonly call: ScriptedToolCall }) {
    const toolCallId = scripted.enqueue(call);
    const outputFrom = output.length;
    let settled = false;
    const prompt = session.prompt(`Run scripted ${toolCallId}.`).then(() => {
      settled = true;
    });
    return {
      toolCallId,
      outputFrom,
      get settled() {
        return settled;
      },
      /** Wait for the prompt to settle; fail with diagnostics on a hang. */
      async settle() {
        const outcome = await Promise.race([
          prompt.then(() => "settled"),
          delay(deadlineMs).then(() => "deadline"),
        ]);
        expect(
          outcome,
          `Prompt hung; terminal tail: ${output.slice(outputFrom).slice(-2000)}; events: ${events.join("\n")}`,
        ).toBe("settled");
        return {
          rendered: output.slice(outputFrom),
          ...toolResultFor({ messages: session.messages, toolCallId }),
        };
      },
    };
  }

  return {
    session,
    get output() {
      return output;
    },
    get events(): readonly string[] {
      return events;
    },
    waitForRender,
    type,
    startToolCall,
    assertDrained: () => scripted.assertDrained(),
    /**
     * Have the model make one tool call while answering each dialog in
     * order. Each answer waits for its own dialog to render after the
     * previous answer, so a keystroke never lands in a closed dialog.
     */
    async runToolCall({
      call,
      answers,
    }: {
      readonly call: ScriptedToolCall;
      readonly answers: readonly DialogAnswer[];
    }) {
      const running = startToolCall({ call });
      let from = running.outputFrom;
      for (const answer of answers) {
        await waitForRender({ marker: answer.marker, from });
        from = type({ keys: answer.keys });
      }
      const settled = await running.settle();
      scripted.assertDrained();
      return settled;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      ui.stop();
      // Invalidate contexts without awaiting an unbounded permission promise.
      runtime.session.dispose();
    },
  };
}
