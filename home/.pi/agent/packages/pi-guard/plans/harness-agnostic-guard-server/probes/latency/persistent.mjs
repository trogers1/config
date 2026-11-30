// In-process adapter cost (Pi case): one persistent connection, N sequential
// request/response round trips.
import net from "node:net";
const [path, nStr] = process.argv.slice(2);
const n = Number(nStr);
const s = net.connect(path);
const t = [];
let buf = "",
  i = 0,
  start;
const send = () => {
  start = process.hrtime.bigint();
  s.write(
    JSON.stringify({
      id: i,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "true" },
    }) + "\n",
  );
};
s.on("connect", send);
s.on("data", (d) => {
  buf += d;
  while (buf.includes("\n")) {
    buf = buf.slice(buf.indexOf("\n") + 1);
    t.push(Number(process.hrtime.bigint() - start) / 1e6);
    if (++i < n) send();
    else {
      t.sort((a, b) => a - b);
      console.log(
        `n=${n} p50=${t[n >> 1].toFixed(3)}ms p95=${t[Math.floor(n * 0.95)].toFixed(3)}ms p99=${t[Math.floor(n * 0.99)].toFixed(3)}ms max=${t[n - 1].toFixed(3)}ms`,
      );
      process.exit(0);
    }
  }
});
