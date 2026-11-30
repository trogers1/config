import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/**
 * The capabilities and limits every scripted test model declares; each
 * adds its own id and name. Shared by the in-process SDK model and the
 * provider fixture a real `pi` process loads, so this stays dependency-free.
 */
export const scriptedModelCapabilities = {
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 1024,
} satisfies Omit<
  Extract<ProviderModelConfig, { reasoning: boolean }>,
  "id" | "name"
>;

/** Zero usage for a scripted assistant message. */
export function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
