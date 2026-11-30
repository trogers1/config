// Deterministic model for Pi probes: no network, no credentials.
//
// Registers provider "probe" with model "scripted". The scenario file named by
// PI_PROBE_SCENARIO is {"steps": [{"tool": "<name>", "args": {...}} | {"text": "..."}]}.
// The step served is the number of assistant messages already in the request,
// so the provider is stateless across reloads and resumes. Past the last step
// it answers "done". Every request is appended to $PI_PROBE_LOG/model.jsonl.
import fs from "node:fs";
import path from "node:path";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
} from "@earendil-works/pi-ai";

function loadSteps() {
  const file = process.env.PI_PROBE_SCENARIO;
  if (!file) return [];
  return JSON.parse(fs.readFileSync(file, "utf8")).steps;
}

export default function (pi) {
  pi.registerProvider("probe", {
    api: "openai-completions",
    apiKey: "local-probe-not-a-key",
    baseUrl: "https://invalid.invalid",
    models: [
      {
        id: "scripted",
        name: "Scripted probe model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 1024,
      },
    ],
    streamSimple(model, context) {
      const steps = loadSteps();
      const index = context.messages.filter(
        (m) => m.role === "assistant",
      ).length;
      const step = steps[index] ?? { text: "done" };
      const log = process.env.PI_PROBE_LOG;
      if (log)
        fs.appendFileSync(
          path.join(log, "model.jsonl"),
          JSON.stringify({
            t: Date.now(),
            index,
            step,
            tools: getCurrentTools(context.messages).map((t) => t.name),
            lastMessage: context.messages.at(-1),
          }) + "\n",
        );
      const stream = createAssistantMessageEventStream();
      const message = {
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
      stream.push({ type: "start", partial: message });
      if ("tool" in step) {
        const call = {
          type: "toolCall",
          id: `probe-${index}`,
          name: step.tool,
          arguments: step.args,
        };
        stream.push({
          type: "toolcall_start",
          contentIndex: 0,
          partial: message,
        });
        message.content.push(call);
        stream.push({
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: call,
          partial: message,
        });
        message.stopReason = "toolUse";
      } else {
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        message.content.push({ type: "text", text: step.text });
        stream.push({
          type: "text_end",
          contentIndex: 0,
          content: step.text,
          partial: message,
        });
        message.stopReason = "stop";
      }
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
