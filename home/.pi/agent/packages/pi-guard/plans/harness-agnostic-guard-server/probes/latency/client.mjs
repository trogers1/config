// Node hook-shim equivalent of client.c.
import net from "node:net";
const deny = () => {
  process.stdout.write(
    '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"guard unavailable"}}\n',
  );
  process.exit(0);
};
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const s = net.connect(process.argv[2]);
  s.on("error", deny);
  s.on("connect", () => s.write(input.replace(/\n/g, "") + "\n"));
  let out = "";
  s.on("data", (d) => {
    out += d;
    if (out.includes("\n")) {
      process.stdout.write(out);
      process.exit(0);
    }
  });
});
