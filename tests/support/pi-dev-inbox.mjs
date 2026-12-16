#!/usr/bin/env node
// Run the real dev-session extension in an SDK Pi session bound to the
// caller's tmux pane, and write the first delivered dev message once Pi has
// answered it (see pi-dev-session.mjs for what the faux provider proves).
// Usage: node pi-dev-inbox.mjs READY_FILE RESULT_FILE
import { writeFileSync } from "node:fs";
import { startDevSession } from "./pi-dev-session.mjs";

const [ready, result] = process.argv.slice(2);
const { session, errors } = await startDevSession({ replies: 1 });
writeFileSync(ready, "");
const deadline = Date.now() + 15_000;
for (;;) {
  if (errors.length) throw new Error(JSON.stringify(errors));
  const delivered = session.messages.find((message) => message.role === "custom" && message.customType === "dev-message");
  const answered = session.messages.some((message) => message.role === "assistant" && message.stopReason === "stop");
  if (delivered && answered) {
    writeFileSync(result, delivered.content);
    break;
  }
  if (Date.now() > deadline) throw new Error(`No answered dev message: ${JSON.stringify(session.messages)}`);
  await new Promise((done) => setTimeout(done, 100));
}
session.dispose();
