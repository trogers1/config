import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, startDevSession } from "./pi-dev-session.mjs";

function current() {
  const [row] = JSON.parse(execFileSync(join(homedir(), "bin/dev"), ["status", "--json"], { encoding: "utf8" }));
  assert.equal(row.report.summary, "Keep this milestone");
  return row;
}

let healthDuringRetry;
const { session, errors } = await startDevSession({
  replies: [
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 overloaded" }),
    () => {
      healthDuringRetry = current().health;
      return fauxAssistantMessage("retried");
    },
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "private-error-canary" }),
    fauxAssistantMessage("ok"),
    fauxAssistantMessage([], { stopReason: "aborted" }),
    fauxAssistantMessage("ok again"),
  ],
});
try {
  assert.equal(current().health, null);
  await session.prompt("retry automatically");
  assert.equal(healthDuringRetry, null);
  assert.equal(current().health, null);
  await session.prompt("fail");
  assert.equal(current().health, "error");
  assert.ok(!JSON.stringify(current()).includes("private-error-canary"));
  await session.prompt("recover");
  assert.equal(current().health, null);
  await session.prompt("interrupt");
  assert.equal(current().health, "interrupted");
  await session.prompt("continue");
  assert.equal(current().health, null);
  assert.deepEqual(errors, []);
} finally {
  session.dispose();
}
