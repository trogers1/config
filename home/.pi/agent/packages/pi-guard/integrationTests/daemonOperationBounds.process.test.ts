import { describe, expect, it } from "vitest";
import { type Operation } from "../modules/core.lib";
import {
  maxOperationTextLength,
  maxSoftwareFieldLength,
  type RequestMessage,
} from "../modules/protocol.lib";
import { request } from "./support/daemonClient";
import {
  registeredAdapter,
  startApprovingDaemon as start,
} from "./support/devDaemon";
import { inputOfBytes, requestMessage } from "./support/protocolSamples";

// A requested operation is bounded in every field an adapter controls, so
// a session cannot make the daemon decide, render and hold an unbounded
// operation; through the real daemon process and real sockets. Test
// doubles: none.

/** Text one character past what a requested operation may carry. */
const overlongText = "x".repeat(maxOperationTextLength + 1);

function callRequest({
  operation,
  callId = "c1",
}: {
  readonly operation: Operation;
  readonly callId?: string;
}): RequestMessage<"call.request"> {
  return {
    ...requestMessage({ method: "call.request", requestId: 1 }),
    params: { callId, operation, owner: "guard" },
  };
}

const refused = {
  type: "error",
  error: { code: "invalid_message" },
} as const;

describe("a requested operation's bounds", () => {
  it.each<{ readonly field: string; readonly operation: Operation }>([
    {
      field: "path",
      operation: { kind: "path", context: "read", path: overlongText },
    },
    { field: "search path", operation: { kind: "search", path: overlongText } },
    { field: "url", operation: { kind: "networkFetch", url: overlongText } },
    {
      field: "toolName",
      operation: { kind: "customTool", toolName: overlongText, input: {} },
    },
    {
      field: "argv item",
      operation: { kind: "childLaunch", harness: "pi", argv: [overlongText] },
    },
    {
      field: "component name",
      operation: {
        kind: "componentLoad",
        component: "extension",
        name: overlongText,
        contentHash: "h",
      },
    },
    {
      field: "custom tool input",
      operation: {
        kind: "customTool",
        toolName: "unruled_tool",
        input: inputOfBytes({ bytes: maxOperationTextLength + 1 }),
      },
    },
    {
      field: "launch argv as a whole",
      operation: {
        kind: "childLaunch",
        harness: "pi",
        argv: [
          "x".repeat(maxOperationTextLength / 2),
          "x".repeat(maxOperationTextLength / 2),
        ],
      },
    },
  ])(
    "refuses a call.request whose $field is too long",
    async ({ operation }) => {
      const { adapter: client } = await registeredAdapter({
        target: await start(),
      });
      client.send({ message: callRequest({ operation }) });

      expect(await client.nextFrame()).toMatchObject(refused);
    },
  );

  it("refuses a call.request whose callId is too long", async () => {
    const { adapter: client } = await registeredAdapter({
      target: await start(),
    });
    client.send({
      message: callRequest({
        operation: { kind: "path", context: "read", path: "/tmp/x" },
        callId: "c".repeat(maxSoftwareFieldLength + 1),
      }),
    });

    expect(await client.nextFrame()).toMatchObject(refused);
  });

  it("refuses a session.explain whose custom tool input is too large", async () => {
    const { adapter: client } = await registeredAdapter({
      target: await start(),
    });
    client.send({
      message: {
        ...requestMessage({ method: "session.explain", requestId: 1 }),
        params: {
          operation: {
            kind: "customTool",
            toolName: "unruled_tool",
            input: inputOfBytes({ bytes: maxOperationTextLength + 1 }),
          },
        },
      },
    });

    expect(await client.nextFrame()).toMatchObject(refused);
  });

  it("decides a custom tool call whose input is as large as a request may carry", async () => {
    const { adapter: client } = await registeredAdapter({
      target: await start(),
    });
    const message = callRequest({
      operation: {
        kind: "customTool",
        toolName: "unruled_tool",
        input: inputOfBytes({ bytes: maxOperationTextLength }),
      },
    });

    expect(await request({ client, role: "adapter", message })).toMatchObject({
      type: "response",
      ok: true,
    });
  });

  it("leaves call.begin's operation unbounded, so it is compared, not refused", async () => {
    const { adapter: client } = await registeredAdapter({
      target: await start(),
    });
    const message: RequestMessage<"call.begin"> = {
      ...requestMessage({ method: "call.begin", requestId: 1 }),
      params: {
        callId: "never-requested",
        operation: {
          kind: "customTool",
          toolName: "unruled_tool",
          input: inputOfBytes({ bytes: maxOperationTextLength + 1 }),
        },
      },
    };

    expect(await request({ client, role: "adapter", message })).toMatchObject({
      ok: false,
      error: { code: "unknown_call" },
    });
  });
});
