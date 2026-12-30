import { describe, expect, it } from "vitest";
import { defaultLimits } from "../daemon/limits";
import { type Operation } from "../modules/core.lib";
import { maxOperationTextLength } from "../modules/protocol.lib";
import { nextMessage, request } from "./support/daemonClient";
import {
  connect,
  registeredAdapter,
  startApprovingDaemon as start,
} from "./support/devDaemon";
import { inputOfBytes, requestMessage } from "./support/protocolSamples";

// Pending ASKs can never make an approver's snapshot too large to send
// (D29), through the real daemon process, real sockets and the real session
// engine: this test process is the adapter and, later, the approver. Test
// doubles: none.

/** A tool no rule names, with an input as large as a request may carry. */
const largeAskedOperation = {
  kind: "customTool",
  toolName: "unruled_tool",
  input: inputOfBytes({ bytes: maxOperationTextLength }),
} as const satisfies Operation;

/**
 * A shell command of control characters only: each is escaped to six bytes
 * in the view's operation and again in its rendered message. Long enough
 * that, escaped, a session's count limit of them would not fit its share of
 * the frame; short enough that some do.
 */
const controlCharacterCommand = {
  kind: "shell",
  command: "\u0001".repeat(
    maxOperationTextLength / defaultLimits.pendingAsksPerSession,
  ),
} as const satisfies Operation;

/**
 * A session asks `operation` as many times as its count limit allows; an
 * approver connecting afterwards still gets a snapshot of every pending ASK,
 * and the ASKs that did not fit were refused `too_many_pending`.
 */
async function approverConnectsAfterLargeAsks({
  operation,
}: {
  readonly operation: Operation;
}) {
  const target = await start();
  const { adapter } = await registeredAdapter({ target });
  const answers: Awaited<ReturnType<typeof request>>[] = [];
  for (let index = 0; index < defaultLimits.pendingAsksPerSession; index++) {
    const sample = requestMessage({
      method: "call.request",
      requestId: index + 1,
    });
    answers.push(
      await request({
        client: adapter,
        role: "adapter",
        message: {
          ...sample,
          params: {
            callId: `c${index}`,
            operation,
            owner: "guard",
          },
        },
      }),
    );
  }
  const pendingCount = answers.filter(
    (answer) => answer.type === "response" && answer.ok,
  ).length;
  const refusedCount = answers.filter(
    (answer) =>
      answer.type === "response" &&
      !answer.ok &&
      answer.error.code === "too_many_pending",
  ).length;

  const approver = await connect({ target, role: "approver" });
  const snapshot = await nextMessage({ client: approver, role: "approver" });

  if (snapshot.type !== "event" || snapshot.event !== "approver.snapshot")
    throw new Error(`Not a snapshot: ${JSON.stringify(snapshot)}`);
  expect(snapshot.data.asks).toHaveLength(pendingCount);
  expect(pendingCount).toBeGreaterThan(0);
  expect(refusedCount).toBe(answers.length - pendingCount);
  expect(refusedCount).toBeGreaterThan(0);
}

describe("the approver snapshot's frame budget", () => {
  it("lets an approver connect after a session opened as many large ASKs as it could", async () => {
    await approverConnectsAfterLargeAsks({ operation: largeAskedOperation });
  });

  it("lets an approver connect after a session asked as many shell commands of control characters as it could", async () => {
    await approverConnectsAfterLargeAsks({
      operation: controlCharacterCommand,
    });
  });
});
