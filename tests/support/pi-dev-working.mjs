#!/usr/bin/env node
// Run one turn of an SDK Pi session with the real dev-session extension in the
// caller's tmux pane, holding the turn open: write STARTED once the model is
// asked, and answer only after RELEASE exists (see pi-dev-session.mjs for what
// the faux provider proves).
// Usage: node pi-dev-working.mjs STARTED RELEASE
import { existsSync, writeFileSync } from "node:fs";
import { fauxAssistantMessage, startDevSession } from "./pi-dev-session.mjs";

const [started, release] = process.argv.slice(2);
const held = async () => {
  writeFileSync(started, "");
  const deadline = Date.now() + 15_000;
  while (!existsSync(release)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${release}`);
    await new Promise((done) => setTimeout(done, 50));
  }
  return fauxAssistantMessage("ack");
};
const { session, errors } = await startDevSession({ replies: [held] });
await session.prompt("work");
if (errors.length) throw new Error(JSON.stringify(errors));
session.dispose();
