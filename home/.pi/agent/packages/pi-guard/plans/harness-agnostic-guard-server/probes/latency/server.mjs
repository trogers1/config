// Minimal stand-in daemon: newline-delimited JSON over a Unix socket. For
// each request it parses the payload, does a trivial decision, and replies
// with a Claude-style deny. Measures transport + spawn, not policy cost.
import net from "node:net";
import fs from "node:fs";
const path = process.argv[2];
try {
  fs.unlinkSync(path);
} catch {}
net
  .createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const req = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        sock.write(
          JSON.stringify({
            id: req.id ?? null,
            decision: "deny",
            reason: "probe",
          }) + "\n",
        );
      }
    });
    sock.on("error", () => {});
  })
  .listen(path, () => console.log("listening"));
