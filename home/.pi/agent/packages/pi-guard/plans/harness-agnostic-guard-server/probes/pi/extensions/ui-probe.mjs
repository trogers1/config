// Records what ctx.ui does in the current mode. On every `bash` tool_call it
// logs ctx.mode/hasUI, then calls custom(), select(), confirm(), and input()
// (each raced against a 5 s timer) and logs the outcomes. It always blocks the
// call, so nothing executes.
import fs from "node:fs";
import path from "node:path";

const log = (entry) =>
  fs.appendFileSync(
    path.join(process.env.PI_PROBE_LOG ?? "/dev/null", "events.jsonl"),
    JSON.stringify({ who: "ui-probe", t: Date.now(), ...entry }) + "\n",
  );

async function outcome(name, run) {
  const started = Date.now();
  try {
    const value = await Promise.race([
      run(),
      new Promise((resolve) =>
        setTimeout(() => resolve("__probe_timeout_5s__"), 5000),
      ),
    ]);
    log({
      phase: name,
      result: value === undefined ? "undefined" : value,
      ms: Date.now() - started,
    });
  } catch (error) {
    log({ phase: name, threw: String(error), ms: Date.now() - started });
  }
}

export default function (pi) {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash") return undefined;
    log({ phase: "context", mode: ctx.mode, hasUI: ctx.hasUI });
    await outcome("custom", () =>
      ctx.ui.custom(() => ({ render: () => ["probe"], invalidate() {} })),
    );
    await outcome("select", () =>
      ctx.ui.select("probe select", ["Allow once", "No"]),
    );
    await outcome("confirm", () => ctx.ui.confirm("probe confirm", "allow?"));
    await outcome("input", () => ctx.ui.input("probe input", "reason"));
    return { block: true, reason: "ui-probe always blocks" };
  });
}
