// Answers the project_trust event with "no" (PROBE_TRUST=no) or "yes", and
// logs it. Shows whether a Guard-owned extension can refuse project code.
import fs from "node:fs";
import path from "node:path";

export default function (pi) {
  pi.on("project_trust", (event, ctx) => {
    fs.appendFileSync(
      path.join(process.env.PI_PROBE_LOG ?? "/dev/null", "events.jsonl"),
      JSON.stringify({
        who: "trust-veto",
        phase: "project_trust",
        cwd: event.cwd,
        mode: ctx.mode,
      }) + "\n",
    );
    return { trusted: process.env.PROBE_TRUST === "yes" ? "yes" : "no" };
  });
}
