// Guard stand-in for ordering/mutation probes. Allows `write` only to
// PROBE_ALLOW_PATH and blocks every other write. Logs every observation to
// $PI_PROBE_LOG/events.jsonl.
//
// PROBE_A_MODE:
//   first       tool_call handler registered in the factory (today's Guard)
//   late        same handler, registered from session_start instead
//   reregister  factory handler, unsubscribed and re-registered on every
//               before_agent_start (tests whether that moves it last)
//   wrap        factory handler plus a re-registered `write` tool whose
//               execute() re-checks the final args (execution-time binding)
// PROBE_A_WRAP_AT=factory registers that `write` tool in the factory (as
// production pi-guard registers `bash`) instead of in session_start.
import fs from "node:fs";
import path from "node:path";
import { createWriteToolDefinition } from "@earendil-works/pi-coding-agent";

const log = (entry) =>
  fs.appendFileSync(
    path.join(process.env.PI_PROBE_LOG ?? "/dev/null", "events.jsonl"),
    JSON.stringify({ who: "A", t: Date.now(), ...entry }) + "\n",
  );

export default function (pi) {
  const mode = process.env.PROBE_A_MODE ?? "first";
  const allow = process.env.PROBE_ALLOW_PATH ?? "";
  const gate = (event) => {
    if (event.toolName !== "write") return undefined;
    const p = String(event.input.path);
    const decision = p === allow ? "allow" : "block";
    log({ phase: "tool_call", path: p, decision });
    return decision === "block"
      ? { block: true, reason: `standin blocks ${p}` }
      : undefined;
  };
  log({ phase: "factory", mode });
  if (mode === "late") {
    pi.on("session_start", () => {
      pi.on("tool_call", gate);
      log({ phase: "registered-late" });
    });
  } else {
    let off = pi.on("tool_call", gate);
    if (mode === "reregister")
      pi.on("before_agent_start", () => {
        off();
        off = pi.on("tool_call", gate);
        log({ phase: "re-registered" });
      });
  }
  if (mode === "wrap") {
    const wrapWrite = (cwd) => {
      const original = createWriteToolDefinition(cwd);
      pi.registerTool({
        ...original,
        description: `${original.description} [guard-standin-owned]`,
        async execute(id, params, signal, onUpdate, toolCtx) {
          const p = String(params.path);
          log({ phase: "execute", path: p, allowed: p === allow });
          if (p !== allow)
            throw new Error(`standin execute-time recheck refused ${p}`);
          return original.execute(id, params, signal, onUpdate, toolCtx);
        },
      });
      log({ phase: "wrapped-write" });
    };
    if (process.env.PROBE_A_WRAP_AT === "factory") wrapWrite(process.cwd());
    else pi.on("session_start", (_event, ctx) => wrapWrite(ctx.cwd));
  }
  pi.on("session_start", () => {
    log({
      phase: "inventory",
      tools: pi
        .getAllTools()
        .map((t) => ({ name: t.name, source: t.sourceInfo?.path })),
      commands: pi
        .getCommands()
        .map((c) => ({ name: c.name, source: c.sourceInfo?.path })),
    });
  });
}
