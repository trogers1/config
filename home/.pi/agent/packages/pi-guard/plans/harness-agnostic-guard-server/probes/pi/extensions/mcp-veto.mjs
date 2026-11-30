// Tries to stop MCP servers another source configured: logs pi.getMcpServers()
// at session_start and calls pi.unregisterMcpServer() on each, recording errors.
import fs from "node:fs";
import path from "node:path";

const log = (entry) =>
  fs.appendFileSync(
    path.join(process.env.PI_PROBE_LOG ?? "/dev/null", "events.jsonl"),
    JSON.stringify({ who: "mcp-veto", t: Date.now(), ...entry }) + "\n",
  );

export default function (pi) {
  pi.on("session_start", () => {
    const servers = pi.getMcpServers();
    log({ phase: "servers", servers: servers.map((s) => s.name ?? s) });
    for (const s of servers) {
      try {
        pi.unregisterMcpServer(s.name);
        log({ phase: "unregister", name: s.name, ok: true });
      } catch (error) {
        log({ phase: "unregister", name: s.name, error: String(error) });
      }
    }
  });
}
