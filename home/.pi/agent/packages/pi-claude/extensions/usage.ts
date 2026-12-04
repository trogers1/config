import { query, type SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Type } from "typebox";
import {
  effectiveSdkEnvironment,
  verifyCliAuthRoute,
  verifySdkAccountRoute,
} from "./auth-route.ts";
import { createClaudeExecutableResolver } from "./cli.ts";
import { isolatedSdkOptions } from "./sdk-options.ts";
import { boundedQuotedIdentity, parseOrThrow } from "./validation.ts";

type RateLimits = NonNullable<SDKControlGetUsageResponse["rate_limits"]>;
const labels = {
  five_hour: "Five-hour limit",
  seven_day: "Seven-day limit",
  seven_day_oauth_apps: "Seven-day OAuth apps",
  seven_day_opus: "Seven-day Opus",
  seven_day_sonnet: "Seven-day Sonnet",
} satisfies Partial<Record<keyof RateLimits, string>>;
const utilization = Type.Union([Type.Number({ minimum: 0, maximum: 100 }), Type.Null()]);
const windowFields = {
  utilization,
  resets_at: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
};
const window = Type.Optional(Type.Union([Type.Object(windowFields), Type.Null()]));
const UsageSchema = Type.Object({
  rate_limits_available: Type.Boolean(),
  rate_limits: Type.Union([
    Type.Object({
      ...Object.fromEntries(Object.keys(labels).map((key) => [key, window])),
      model_scoped: Type.Optional(
        Type.Array(Type.Object({ ...windowFields, display_name: Type.String() }), { maxItems: 50 }),
      ),
      extra_usage: Type.Optional(
        Type.Union([Type.Object({ is_enabled: Type.Boolean(), utilization }), Type.Null()]),
      ),
    }),
    Type.Null(),
  ]),
});

function formatUsage({ response }: { response: SDKControlGetUsageResponse }) {
  const usage = parseOrThrow({ schema: UsageSchema, value: response, source: "Claude SDK usage" });
  if (!usage.rate_limits_available || !usage.rate_limits)
    return "Claude subscription usage is unavailable for this login.";
  const limits = usage.rate_limits;
  const lines: string[] = [];
  function addWindow({
    label,
    meter,
  }: {
    label: string;
    meter: { utilization: number | null; resets_at: string | null };
  }) {
    const resets = meter.resets_at === null ? undefined : new Date(meter.resets_at);
    if (resets && !Number.isFinite(resets.getTime()))
      throw new Error("pi-claude: invalid Claude usage reset timestamp");
    lines.push(
      `${label}: ${meter.utilization === null ? "percentage unavailable" : `${meter.utilization}% used`}${resets ? ` (resets ${resets.toISOString()})` : ""}`,
    );
  }
  for (const [key, label] of Object.entries(labels)) {
    const value: unknown = Reflect.get(limits, key);
    if (value == null) continue;
    addWindow({
      label,
      meter: parseOrThrow({
        schema: Type.Object(windowFields),
        value,
        source: "Claude SDK usage window",
      }),
    });
  }
  for (const meter of limits.model_scoped ?? [])
    addWindow({
      label: `Seven-day ${boundedQuotedIdentity({ identity: meter.display_name })}`,
      meter,
    });
  if (limits.extra_usage) {
    const extra = limits.extra_usage;
    lines.push(
      `Extra usage: ${!extra.is_enabled ? "disabled" : extra.utilization === null ? "enabled (percentage unavailable)" : `${extra.utilization}% used`}`,
    );
  }
  return lines.length
    ? `Claude subscription usage\n${lines.join("\n")}`
    : "Claude did not report any subscription usage windows.";
}

export function registerClaudeUsage({ pi }: { pi: ExtensionAPI }) {
  const executables = createClaudeExecutableResolver();
  pi.registerCommand("claude-usage", {
    description: "Fetch Claude subscription usage percentages and reset times",
    async handler(_args, ctx) {
      if (!ctx.isProjectTrusted()) {
        ctx.ui.notify("pi-claude: /claude-usage requires a trusted Pi project", "warning");
        return;
      }
      const controller = new AbortController();
      const { signal } = controller;
      let sdk: ReturnType<typeof query> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("pi-claude: Claude usage request timed out"));
            controller.abort();
          }, 15_000);
        });
        async function fetchUsage() {
          const cwd = realpathSync(ctx.cwd);
          const env = effectiveSdkEnvironment({
            ambient: process.env,
            request: undefined,
            claudeConfigDir: resolve(
              cwd,
              process.env.CLAUDE_CONFIG_DIR ?? resolve(homedir(), ".claude"),
            ),
            maxTokens: undefined,
          });
          const executable = await executables.resolve({
            cwd,
            warn: ({ message }) => ctx.ui.notify(message, "warning"),
          });
          signal.throwIfAborted();
          await verifyCliAuthRoute({ executable: executable.path, cwd, env, signal });
          signal.throwIfAborted();
          // Keep the control transport open without ever yielding a user message.
          const closed = new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          async function* noPrompt(): AsyncGenerator<never> {
            await closed;
          }
          const control = query({
            prompt: noPrompt(),
            options: {
              ...isolatedSdkOptions({
                cwd,
                claudeExecutablePath: executable.path,
                env,
                controller,
              }),
              persistSession: false,
              canUseTool: async () => ({
                behavior: "deny",
                message: "Usage lookup does not run tools",
              }),
            },
          });
          sdk = control;
          const account = await control.accountInfo().catch(() => {
            throw new Error("pi-claude: Claude SDK account initialization failed for usage lookup");
          });
          signal.throwIfAborted();
          verifySdkAccountRoute({ account });
          const response = await control
            .usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
            .catch(() => {
              throw new Error(
                "pi-claude: Claude SDK usage lookup failed; check Claude's Usage settings",
              );
            });
          return formatUsage({ response });
        }
        ctx.ui.notify(await Promise.race([fetchUsage(), timeout]), "info");
      } catch (error) {
        ctx.ui.notify(
          error instanceof Error ? error.message : "pi-claude: Claude usage lookup failed",
          "warning",
        );
      } finally {
        clearTimeout(timer);
        controller.abort();
        sdk?.close();
      }
    },
  });
}
