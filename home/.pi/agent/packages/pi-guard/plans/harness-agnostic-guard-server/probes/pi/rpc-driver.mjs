#!/usr/bin/env node
// Minimal RPC client for Pi probes. Spawns `pi --mode rpc ...`, plays a
// script of commands, auto-answers extension UI dialogs per policy, and logs
// every stdout record to <log>/rpc.jsonl.
//
// Usage: node rpc-driver.mjs <script.json> <log_dir> -- <pi binary> [pi args...]
// script.json: [{"send": {...}, "settle"?: true} | {"wait": ms}]
//   "settle" waits for agent_settled (or a "handled"/failed response), up to 20 s.
// RPC_UI_POLICY: "first" (pick the first option / confirm true / input "probe"),
//   "cancel" (send cancelled), or "ignore" (never answer). Default "cancel".
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [scriptPath, logDir, sep, bin, ...args] = process.argv.slice(2);
if (sep !== "--")
  throw new Error("usage: rpc-driver.mjs <script> <log> -- <pi> [args]");
const script = JSON.parse(fs.readFileSync(scriptPath, "utf8"));
const policy = process.env.RPC_UI_POLICY ?? "cancel";
const out = fs.createWriteStream(path.join(logDir, "rpc.jsonl"));
const child = spawn(bin, args, {
  stdio: ["pipe", "pipe", fs.openSync(path.join(logDir, "stderr.txt"), "w")],
});
let exited = null;
child.on("exit", (code, signal) => {
  exited = { code, signal };
  out.write(JSON.stringify({ driver: "exit", code, signal }) + "\n");
  for (const w of [...waiters]) w.done();
});
let buffer = "";
const waiters = [];
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let i;
  while ((i = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, i).replace(/\r$/, "");
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    out.write(line + "\n");
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      rec.type === "extension_ui_request" &&
      ["select", "confirm", "input", "editor"].includes(rec.method)
    ) {
      if (policy === "first") {
        const reply =
          rec.method === "select"
            ? { value: rec.options?.[0] }
            : rec.method === "confirm"
              ? { confirmed: true }
              : { value: "probe" };
        send({ type: "extension_ui_response", id: rec.id, ...reply });
      } else if (policy === "cancel")
        send({ type: "extension_ui_response", id: rec.id, cancelled: true });
    }
    for (const w of [...waiters]) if (w.match(rec)) w.done();
  }
});
function send(obj) {
  if (exited) return;
  out.write(JSON.stringify({ driver_sent: obj }) + "\n");
  child.stdin.write(JSON.stringify(obj) + "\n");
}
const until = (match, ms) =>
  new Promise((resolve) => {
    const w = {
      match,
      done: () => (
        waiters.splice(waiters.indexOf(w), 1),
        clearTimeout(t),
        resolve(true)
      ),
    };
    const t = setTimeout(
      () => (
        waiters.splice(waiters.indexOf(w), 1),
        out.write('{"driver":"timeout"}\n'),
        resolve(false)
      ),
      ms,
    );
    waiters.push(w);
  });
for (const step of script) {
  if (step.send) {
    const settled = until(
      (r) =>
        r.type === "agent_settled" ||
        (r.type === "response" && r.data?.disposition === "handled") ||
        (r.type === "response" && r.success === false),
      20000,
    );
    send(step.send);
    if (step.settle) await settled;
  } else if (step.wait) await new Promise((r) => setTimeout(r, step.wait));
}
if (exited) out.end();
else {
  child.stdin.end();
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  child.on("exit", () => (clearTimeout(timer), out.end()));
}
