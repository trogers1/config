// Deterministic model for real `pi` process tests: no network, no
// credentials. Registers provider "scripted" with model "fixture". The
// scenario file named by PI_GUARD_TEST_SCENARIO is
// {"steps": [{"tool": "<name>", "args": {<string args>}} | {"text": "..."}]}; the step
// served is the number of assistant messages already in the request, and
// past the last step it answers "done". Each request's last message is
// appended to PI_GUARD_TEST_MODEL_LOG as one JSON line, so a test can read
// the tool result Pi sent back.
import fs from "node:fs";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseOrThrow } from "../../modules/policyHelpers";
import {
  emptyUsage,
  scriptedModelCapabilities,
} from "../support/scriptedModelShape";

export const scriptedScenarioSchema = Type.Object(
  {
    steps: Type.Array(
      Type.Union([
        Type.Object(
          {
            tool: Type.String(),
            args: Type.Record(Type.String(), Type.String()),
          },
          { additionalProperties: false },
        ),
        Type.Object({ text: Type.String() }, { additionalProperties: false }),
      ]),
    ),
  },
  { additionalProperties: false },
);

function loadSteps() {
  const file = process.env.PI_GUARD_TEST_SCENARIO;
  if (!file) throw new Error("PI_GUARD_TEST_SCENARIO is not set");
  return parseOrThrow({
    unverifiedData: JSON.parse(fs.readFileSync(file, "utf8")),
    schema: scriptedScenarioSchema,
    message: `Invalid scripted scenario ${file}`,
  }).steps;
}

export default function scriptedPiProvider(pi: ExtensionAPI): void {
  pi.registerProvider("scripted", {
    api: "openai-completions",
    apiKey: "local-fixture-not-a-real-key",
    baseUrl: "https://invalid.invalid",
    models: [
      {
        id: "fixture",
        name: "Scripted process-test model",
        ...scriptedModelCapabilities,
      },
    ],
    streamSimple(model, context) {
      const index = context.messages.filter(
        (message) => message.role === "assistant",
      ).length;
      const step = loadSteps()[index] ?? { text: "done" };
      const log = process.env.PI_GUARD_TEST_MODEL_LOG;
      if (log)
        fs.appendFileSync(
          log,
          `${JSON.stringify({ index, lastMessage: context.messages.at(-1) })}\n`,
        );
      const message: AssistantMessage = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        content:
          "tool" in step
            ? [
                {
                  type: "toolCall",
                  id: `scripted-${index}`,
                  name: step.tool,
                  arguments: step.args,
                },
              ]
            : [{ type: "text", text: step.text }],
        stopReason: "tool" in step ? "toolUse" : "stop",
        timestamp: Date.now(),
        usage: emptyUsage(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({
        type: "done",
        reason: "tool" in step ? "toolUse" : "stop",
        message,
      });
      stream.end();
      return stream;
    },
  });
}
