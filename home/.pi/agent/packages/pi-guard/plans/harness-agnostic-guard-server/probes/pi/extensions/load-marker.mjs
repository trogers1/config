// Records that this copy loaded (label = its file path) and, at session start,
// every tool/command with the extension path that registered it.
import fs from "node:fs";
import path from "node:path";

const log = (entry) =>
  fs.appendFileSync(
    path.join(process.env.PI_PROBE_LOG ?? "/dev/null", "events.jsonl"),
    JSON.stringify({ who: "load-marker", t: Date.now(), ...entry }) + "\n",
  );

export default function (pi) {
  log({ phase: "factory", file: import.meta.filename ?? __filename });
  pi.registerCommand(
    `marker-${path.basename(path.dirname(import.meta.filename ?? __filename))}`,
    {
      description: "load marker",
      handler: async () => {},
    },
  );
}
