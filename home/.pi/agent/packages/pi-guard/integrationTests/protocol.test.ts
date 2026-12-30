import { describe, expect, it } from "vitest";
import {
  FrameDecoder,
  ProtocolError,
  commonResponseErrorCodes,
  connectionErrorCodes,
  connectionErrorFrame,
  encodeFrame,
  eventNames,
  frameHeaderBytes,
  maxFrameBytes,
  maxRuleEditsPerSave,
  maxSoftwareFieldLength,
  maxStartupCwdLength,
  methodNames,
  parseHandshakeReply,
  parseHello,
  parseMessage,
  protocolEvents,
  protocolMethods,
  protocolSockets,
  protocolVersion,
  type ErrorFrame,
  type EventMessage,
  type Hello,
  type MethodName,
  type ProtocolErrorCode,
  type ProtocolRole,
  type ProtocolSocket,
  type WireMessage,
} from "../modules/protocol.lib";
import {
  epoch,
  errorFrame,
  eventMessage,
  execTicket,
  failureMessage,
  hello,
  invalidExecSpecs,
  methodSamples,
  protocolRoles,
  protocolSocketNames,
  requestMessage,
  sampleMessages,
  sessionView,
  successMessage,
  welcome,
} from "./support/protocolSamples";

// D25: the daemon wire protocol, exercised through its public module API.
// Frames are encoded and decoded as a socket carries them, then parsed as
// the daemon parses requests or a client parses handshake replies,
// responses and events.

/** Encode messages as one byte stream, as a socket carries them. */
function frameStream({
  messages,
}: {
  readonly messages: readonly WireMessage[];
}): Buffer {
  return Buffer.concat(messages.map((message) => encodeFrame({ message })));
}

/** Feed a byte stream to a decoder in chunks, then end it. */
function decodeStream({
  stream,
  chunkBytes,
}: {
  readonly stream: Uint8Array;
  readonly chunkBytes: number;
}): unknown[] {
  const decoder = new FrameDecoder();
  const values: unknown[] = [];
  for (let offset = 0; offset < stream.length; offset += chunkBytes) {
    const chunk = stream.subarray(offset, offset + chunkBytes);
    values.push(...decoder.push({ chunk }));
  }
  decoder.end();
  return values;
}

const wholeStream = Number.MAX_SAFE_INTEGER;

/** Carry one message through one frame. */
function transmit({ message }: { readonly message: WireMessage }): unknown {
  const stream = frameStream({ messages: [message] });
  const values = decodeStream({ stream, chunkBytes: wholeStream });
  expect(values).toHaveLength(1);
  return values[0];
}

/** A frame with an arbitrary body, as a faulty or hostile peer sends it. */
function rawFrame({ body }: { readonly body: Uint8Array }): Buffer {
  const header = Buffer.alloc(frameHeaderBytes);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

/** A client's record of one request awaiting its response. */
function outstanding<Method extends MethodName>({
  requestId,
  method,
}: {
  readonly requestId: number;
  readonly method: Method;
}): ReadonlyMap<number, Method> {
  return new Map([[requestId, method]]);
}

/** Expect an action to fail with a specific protocol error code. */
function expectProtocolError({
  action,
  code,
}: {
  readonly action: () => unknown;
  readonly code: ProtocolErrorCode;
}): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ProtocolError);
  expect(thrown).toMatchObject({ code });
}

function parseRequestAs({
  role,
  unverifiedMessage,
}: {
  readonly role: ProtocolRole;
  readonly unverifiedMessage: unknown;
}): unknown {
  return parseMessage({ role, direction: "toDaemon", unverifiedMessage });
}

function parseEventAs({
  role,
  unverifiedMessage,
}: {
  readonly role: ProtocolRole;
  readonly unverifiedMessage: unknown;
}): unknown {
  return parseMessage({
    role,
    direction: "fromDaemon",
    unverifiedMessage,
    outstandingRequests: new Map(),
  });
}

type RefusedMessage = {
  readonly label: string;
  readonly message: object;
  readonly code: ProtocolErrorCode;
};

describe("protocol handshake", () => {
  const admitted = protocolSocketNames.flatMap((socket) =>
    protocolSockets[socket].map((role) => ({ socket, role })),
  );
  const refused = protocolSocketNames.flatMap((socket) =>
    protocolRoles
      .filter((role) => !protocolSockets[socket].some((own) => own === role))
      .map((role) => ({ socket, role })),
  );

  it.each(admitted)("accepts a $role hello on $socket", ({ socket, role }) => {
    const message = { ...hello, role } satisfies Hello;
    const unverifiedMessage = transmit({ message });
    expect(parseHello({ socket, unverifiedMessage })).toEqual(message);
  });

  it.each(refused)("refuses a $role hello on $socket", ({ socket, role }) => {
    const unverifiedMessage = transmit({ message: { ...hello, role } });
    expectProtocolError({
      action: () => parseHello({ socket, unverifiedMessage }),
      code: "role_not_allowed",
    });
  });

  const refusedHellos: readonly RefusedMessage[] = [
    {
      label: "another protocol major",
      message: { ...hello, protocol: protocolVersion + 1 },
      code: "protocol_mismatch",
    },
    {
      label: "no protocol",
      message: { type: hello.type, role: hello.role, client: hello.client },
      code: "protocol_mismatch",
    },
    {
      label: "a request in its place",
      message: requestMessage({ method: "session.status", requestId: 0 }),
      code: "handshake_required",
    },
    {
      label: "a client without a version",
      message: { ...hello, client: { name: hello.client.name } },
      code: "invalid_message",
    },
    {
      label: "an unknown role",
      message: { ...hello, role: "root" },
      code: "invalid_message",
    },
  ];

  it.each(refusedHellos)("refuses $label", ({ message, code }) => {
    const socket: ProtocolSocket = "request";
    expectProtocolError({
      action: () => parseHello({ socket, unverifiedMessage: message }),
      code,
    });
  });

  const software = ["name", "version"] as const;

  it.each(software)("accepts a client %s of the longest length", (field) => {
    const message = {
      ...hello,
      client: {
        ...hello.client,
        [field]: "n".repeat(maxSoftwareFieldLength),
      },
    } satisfies Hello;
    const unverifiedMessage = transmit({ message });
    expect(parseHello({ socket: "request", unverifiedMessage })).toEqual(
      message,
    );
  });

  it.each(software)("refuses a client %s one byte too long", (field) => {
    const unverifiedMessage = transmit({
      message: {
        ...hello,
        client: {
          ...hello.client,
          [field]: "n".repeat(maxSoftwareFieldLength + 1),
        },
      },
    });
    expectProtocolError({
      action: () => parseHello({ socket: "request", unverifiedMessage }),
      code: "invalid_message",
    });
  });

  it("accepts a welcome", () => {
    const unverifiedMessage = transmit({ message: welcome });
    expect(parseHandshakeReply({ unverifiedMessage })).toEqual(welcome);
  });

  it("accepts the error frame a daemon closes the handshake with", () => {
    const refusal = {
      type: "error",
      error: { code: "protocol_mismatch", message: "protocol 2 is not 1" },
    } satisfies ErrorFrame;
    const unverifiedMessage = transmit({ message: refusal });
    expect(parseHandshakeReply({ unverifiedMessage })).toEqual(refusal);
  });

  const refusedWelcomes: readonly RefusedMessage[] = [
    {
      label: "another protocol major",
      message: { ...welcome, protocol: protocolVersion + 1 },
      code: "protocol_mismatch",
    },
    {
      label: "an epoch that is not 128 bits of hex",
      message: { ...welcome, epoch: epoch.slice(1) },
      code: "invalid_message",
    },
    {
      label: "an uppercase epoch",
      message: { ...welcome, epoch: epoch.toUpperCase().replace(/^./, "A") },
      code: "invalid_message",
    },
    {
      label: "an unknown daemon mode",
      message: { ...welcome, daemon: { ...welcome.daemon, mode: "root" } },
      code: "invalid_message",
    },
    { label: "a hello", message: hello, code: "invalid_message" },
  ];

  it.each(refusedWelcomes)("refuses a welcome with $label", (refusal) => {
    expectProtocolError({
      action: () => parseHandshakeReply({ unverifiedMessage: refusal.message }),
      code: refusal.code,
    });
  });
});

describe("protocol requests", () => {
  it.each(methodNames)("round-trips a %s request", (method) => {
    const message = requestMessage({ method, requestId: 7 });
    const unverifiedMessage = transmit({ message });
    const role = protocolMethods[method].role;
    expect(parseRequestAs({ role, unverifiedMessage })).toEqual(message);
  });

  const foreignCallers = methodNames.flatMap((method) =>
    protocolRoles
      .filter((role) => role !== protocolMethods[method].role)
      .map((role) => ({ method, role })),
  );

  it.each(foreignCallers)("refuses $method from $role", ({ method, role }) => {
    const message = requestMessage({ method, requestId: 1 });
    const unverifiedMessage = transmit({ message });
    expectProtocolError({
      action: () => parseRequestAs({ role, unverifiedMessage }),
      code: "role_not_allowed",
    });
  });

  const valid = requestMessage({ method: "call.request", requestId: 3 });
  const refusedRequests: readonly RefusedMessage[] = [
    {
      label: "an unknown method",
      message: { ...valid, method: "call.approve" },
      code: "unknown_method",
    },
    {
      label: "an inherited method name",
      message: { ...valid, method: "toString" },
      code: "unknown_method",
    },
    {
      label: "no params",
      message: { type: valid.type, requestId: 3, method: valid.method },
      code: "invalid_message",
    },
    {
      label: "an extra envelope field",
      message: { ...valid, sessionId: sessionView.sessionId },
      code: "invalid_message",
    },
    {
      label: "a negative requestId",
      message: { ...valid, requestId: -1 },
      code: "invalid_message",
    },
    {
      label: "a fractional requestId",
      message: { ...valid, requestId: 1.5 },
      code: "invalid_message",
    },
    {
      label: "params with an extra field",
      message: { ...valid, params: { ...valid.params, trusted: true } },
      code: "invalid_message",
    },
    {
      label: "an operation the core does not define",
      message: {
        ...valid,
        params: { ...valid.params, operation: { kind: "eval", code: "1" } },
      },
      code: "invalid_message",
    },
    {
      label: "an unknown tool owner",
      message: { ...valid, params: { ...valid.params, owner: "pi" } },
      code: "invalid_message",
    },
    {
      label: "a response envelope",
      message: successMessage({ method: valid.method, requestId: 3 }),
      code: "invalid_message",
    },
  ];

  it.each(refusedRequests)("refuses a request with $label", (refusal) => {
    const role = protocolMethods[valid.method].role;
    expectProtocolError({
      action: () =>
        parseRequestAs({ role, unverifiedMessage: refusal.message }),
      code: refusal.code,
    });
  });

  const redeem = requestMessage({ method: "exec.redeem", requestId: 1 });
  const decide = requestMessage({ method: "ask.decide", requestId: 1 });
  const register = requestMessage({
    method: "session.register",
    requestId: 1,
  });
  const ruleEdits = ({ count }: { readonly count: number }) =>
    Array.from({ length: count }, (_, index) => ({
      kind: "bash",
      rule: { pattern: `make ${index}`, decision: "allow" },
    }));
  const invalidParams = [
    {
      label: "a ticket that is not lowercase hex",
      message: { ...redeem, params: { ticket: execTicket.toUpperCase() } },
    },
    {
      label: "a ticket shorter than 256 bits",
      message: { ...redeem, params: { ticket: execTicket.slice(2) } },
    },
    {
      label: "an unknown attestation kind",
      message: {
        ...decide,
        params: { ...decide.params, attestation: { kind: "phone" } },
      },
    },
    {
      label: "a save without rule edits",
      message: {
        ...decide,
        params: { ...decide.params, choice: { kind: "save", ruleEdits: [] } },
      },
    },
    {
      label: "a save with more rule edits than one save may carry",
      message: {
        ...decide,
        params: {
          ...decide.params,
          choice: {
            kind: "save",
            ruleEdits: ruleEdits({ count: maxRuleEditsPerSave + 1 }),
          },
        },
      },
    },
    {
      label: "a rule edit for an unknown collection",
      message: {
        ...decide,
        params: {
          ...decide.params,
          choice: {
            kind: "save",
            ruleEdits: [{ kind: "env", rule: { pattern: "*" } }],
          },
        },
      },
    },
    {
      label: "a relative startup directory",
      message: {
        ...register,
        params: { ...register.params, startupCwd: "project" },
      },
    },
    {
      label: "a relative agent directory",
      message: {
        ...register,
        params: { ...register.params, agentDir: "agent" },
      },
    },
  ];

  it("accepts a save with as many rule edits as one save may carry", () => {
    const choice = {
      kind: "save",
      ruleEdits: ruleEdits({ count: maxRuleEditsPerSave }),
    };
    expect(
      parseRequestAs({
        role: protocolMethods[decide.method].role,
        unverifiedMessage: { ...decide, params: { ...decide.params, choice } },
      }),
    ).toMatchObject({ params: { choice } });
  });

  it.each(invalidParams)("refuses $label", ({ message }) => {
    const role = protocolMethods[message.method].role;
    expectProtocolError({
      action: () => parseRequestAs({ role, unverifiedMessage: message }),
      code: "invalid_message",
    });
  });

  const registerCaps = [
    { field: "harness", limit: maxSoftwareFieldLength, fill: "h" },
    { field: "harnessVersion", limit: maxSoftwareFieldLength, fill: "v" },
    {
      field: "startupCwd",
      limit: maxStartupCwdLength,
      fill: "d",
      prefix: "/",
    },
    {
      field: "agentDir",
      limit: maxStartupCwdLength,
      fill: "a",
      prefix: "/",
    },
  ] as const;

  function registerWith({
    field,
    length,
    fill,
    prefix = "",
  }: {
    readonly field: (typeof registerCaps)[number]["field"];
    readonly length: number;
    readonly fill: string;
    readonly prefix?: string;
  }) {
    return {
      ...register,
      params: {
        ...register.params,
        [field]: prefix + fill.repeat(length - prefix.length),
      },
    };
  }

  it.each(registerCaps)(
    "accepts a registered $field of the longest length",
    ({ field, limit, fill, ...rest }) => {
      const message = registerWith({ field, length: limit, fill, ...rest });
      expect(
        parseRequestAs({
          role: protocolMethods[register.method].role,
          unverifiedMessage: transmit({ message }),
        }),
      ).toEqual(message);
    },
  );

  it.each(registerCaps)(
    "refuses a registered $field one character too long",
    ({ field, limit, fill, ...rest }) => {
      const message = registerWith({
        field,
        length: limit + 1,
        fill,
        ...rest,
      });
      expectProtocolError({
        action: () =>
          parseRequestAs({
            role: protocolMethods[register.method].role,
            unverifiedMessage: transmit({ message }),
          }),
        code: "invalid_message",
      });
    },
  );
});

describe("session.register posture", () => {
  const register = requestMessage({ method: "session.register", requestId: 7 });
  const role = protocolMethods[register.method].role;

  // The wire carries `allow`; refusing it is the daemon's decision.
  it.each(["deny", "allow", "off"] as const)("accepts %s", (posture) => {
    const message = { ...register, params: { ...register.params, posture } };
    expect(
      parseRequestAs({ role, unverifiedMessage: transmit({ message }) }),
    ).toEqual(message);
  });

  it("refuses an unknown posture", () => {
    const message = {
      ...register,
      params: { ...register.params, posture: "sometimes" },
    };
    expectProtocolError({
      action: () => parseRequestAs({ role, unverifiedMessage: message }),
      code: "invalid_message",
    });
  });
});

describe("protocol responses", () => {
  it.each(methodNames)("round-trips a %s success", (method) => {
    const message = successMessage({ method, requestId: 11 });
    const parsed = parseMessage({
      role: protocolMethods[method].role,
      direction: "fromDaemon",
      unverifiedMessage: transmit({ message }),
      outstandingRequests: outstanding({ requestId: 11, method }),
    });
    expect(parsed).toEqual({ ...message, method });
  });

  const failures = methodNames.flatMap((method) =>
    [methodSamples[method].errorCode, ...commonResponseErrorCodes].map(
      (code) => ({ method, code }),
    ),
  );

  it.each(failures)("round-trips a $method $code", ({ method, code }) => {
    const message = failureMessage({ method, requestId: 12, code });
    const parsed = parseMessage({
      role: protocolMethods[method].role,
      direction: "fromDaemon",
      unverifiedMessage: transmit({ message }),
      outstandingRequests: outstanding({ requestId: 12, method }),
    });
    expect(parsed).toEqual({ ...message, method });
  });

  const registerFailures = protocolMethods["session.register"].errorCodes;

  it.each(registerFailures)("round-trips a session.register %s", (code) => {
    const method = "session.register";
    const message = failureMessage({ method, requestId: 13, code });
    const parsed = parseMessage({
      role: protocolMethods[method].role,
      direction: "fromDaemon",
      unverifiedMessage: transmit({ message }),
      outstandingRequests: outstanding({ requestId: 13, method }),
    });
    expect(parsed).toEqual({ ...message, method });
  });

  it("refuses a failure code the method does not answer with", () => {
    const method = "session.status";
    const code = methodSamples["exec.redeem"].errorCode;
    const answered: readonly ProtocolErrorCode[] = [
      ...protocolMethods[method].errorCodes,
      ...commonResponseErrorCodes,
    ];
    expect(answered).not.toContain(code);
    expectProtocolError({
      action: () =>
        parseMessage({
          role: protocolMethods[method].role,
          direction: "fromDaemon",
          unverifiedMessage: {
            type: "response",
            requestId: 1,
            ok: false,
            error: { code, message: "used" },
          },
          outstandingRequests: outstanding({ requestId: 1, method }),
        }),
      code: "invalid_message",
    });
  });

  it("refuses a response to a request that is not outstanding", () => {
    const method = "session.status";
    expectProtocolError({
      action: () =>
        parseMessage({
          role: protocolMethods[method].role,
          direction: "fromDaemon",
          unverifiedMessage: successMessage({ method, requestId: 2 }),
          outstandingRequests: outstanding({ requestId: 1, method }),
        }),
      code: "invalid_message",
    });
  });

  const invalidResults = [
    {
      label: "a result for another method",
      spec: methodSamples["session.prompt"].result,
    },
    ...invalidExecSpecs,
  ];

  it.each(invalidResults)("refuses an exec spec with $label", ({ spec }) => {
    const method = "exec.redeem";
    expectProtocolError({
      action: () =>
        parseMessage({
          role: protocolMethods[method].role,
          direction: "fromDaemon",
          unverifiedMessage: {
            type: "response",
            requestId: 1,
            ok: true,
            result: spec,
          },
          outstandingRequests: outstanding({ requestId: 1, method }),
        }),
      code: "invalid_message",
    });
  });
});

describe("protocol events and error frames", () => {
  it.each(eventNames)("round-trips a %s event", (event) => {
    const message = eventMessage({ event });
    const role = protocolEvents[event].role;
    const unverifiedMessage = transmit({ message });
    expect(parseEventAs({ role, unverifiedMessage })).toEqual(message);
  });

  const foreignReceivers = eventNames.flatMap((event) =>
    protocolRoles
      .filter((role) => role !== protocolEvents[event].role)
      .map((role) => ({ event, role })),
  );

  it.each(foreignReceivers)("refuses $event to $role", ({ event, role }) => {
    const unverifiedMessage = eventMessage({ event });
    expectProtocolError({
      action: () => parseEventAs({ role, unverifiedMessage }),
      code: "role_not_allowed",
    });
  });

  it("refuses an unknown event", () => {
    const event = "session.changed";
    const unverifiedMessage = {
      ...eventMessage({ event }),
      event: "session.renamed",
    };
    expectProtocolError({
      action: () =>
        parseEventAs({ role: protocolEvents[event].role, unverifiedMessage }),
      code: "invalid_message",
    });
  });

  it.each(connectionErrorCodes)("round-trips a %s error frame", (code) => {
    const message = {
      ...errorFrame,
      error: { code, message: `closing: ${code}` },
    } satisfies ErrorFrame;
    const unverifiedMessage = transmit({ message });
    for (const role of protocolRoles)
      expect(parseEventAs({ role, unverifiedMessage })).toEqual(message);
  });

  it("refuses an error frame with a method's own code", () => {
    const code = methodSamples["call.begin"].errorCode;
    const closing: readonly ProtocolErrorCode[] = connectionErrorCodes;
    expect(closing).not.toContain(code);
    const unverifiedMessage = {
      ...errorFrame,
      error: { code, message: "mismatch" },
    };
    expectProtocolError({
      action: () => parseEventAs({ role: "adapter", unverifiedMessage }),
      code: "invalid_message",
    });
  });
});

describe("connection error frames", () => {
  it.each(connectionErrorCodes)(
    "builds a %s frame a client parses as the daemon's reply",
    (code) => {
      const error = new ProtocolError({ code, message: `closing: ${code}` });
      const frame = connectionErrorFrame({ error });
      const unverifiedMessage = transmit({ message: frame });
      expect(parseHandshakeReply({ unverifiedMessage })).toEqual({
        type: "error",
        error: { code, message: error.message },
      });
    },
  );

  it("carries the requestId of the request that caused the error", () => {
    const requestId = 7;
    const error = new ProtocolError({
      code: "duplicate_request_id",
      message: "requestId 7 is outstanding",
    });
    const frame = connectionErrorFrame({ error, requestId });
    const unverifiedMessage = transmit({ message: frame });
    expect(parseHandshakeReply({ unverifiedMessage })).toMatchObject({
      requestId,
    });
  });

  it("refuses to build a frame from a code that does not close connections", () => {
    const code = methodSamples["call.begin"].errorCode;
    const closing: readonly ProtocolErrorCode[] = connectionErrorCodes;
    expect(closing).not.toContain(code);
    expect(() =>
      connectionErrorFrame({
        error: new ProtocolError({ code, message: "not a closing error" }),
      }),
    ).toThrow(code);
  });

  it("lets the request socket's cap close a connection", () => {
    const code = "too_many_connections";
    expect(connectionErrorCodes).toContain(code);
    const frame = connectionErrorFrame({
      error: new ProtocolError({ code, message: "the request socket is full" }),
    });
    expect(frame.error.code).toBe(code);
  });
});

describe("protocol input integrity", () => {
  const protoKey = "__proto__";
  const placeholder = "protoKeyPlaceholder";
  /**
   * Decode a frame whose JSON carries an own "__proto__" key, as a peer's
   * frame would: JSON.parse defines it as a data property, where an object
   * literal would set the prototype instead.
   */
  const withProtoKey = ({ message }: { readonly message: object }) => {
    const json = JSON.stringify(message).replaceAll(placeholder, protoKey);
    const stream = rawFrame({ body: Buffer.from(json, "utf8") });
    return decodeStream({ stream, chunkBytes: wholeStream })[0];
  };
  const request = requestMessage({ method: "call.request", requestId: 1 });
  const nested = withProtoKey({
    message: {
      ...request,
      params: {
        ...request.params,
        owner: "other",
        operation: {
          kind: "customTool",
          toolName: "deploy",
          input: { targets: [{ [placeholder]: {} }] },
        },
      },
    },
  });
  const atTop = ({ message }: { readonly message: object }) =>
    withProtoKey({ message: { [placeholder]: {}, ...message } });

  it("decodes the key as an own property, as a peer sends it", () => {
    expect(JSON.stringify(nested)).toContain(`"${protoKey}"`);
  });

  it("refuses a request with the key nested in tool input", () => {
    expectProtocolError({
      action: () =>
        parseRequestAs({ role: "adapter", unverifiedMessage: nested }),
      code: "invalid_message",
    });
  });

  it("refuses a hello with the key", () => {
    const unverifiedMessage = atTop({ message: hello });
    expectProtocolError({
      action: () => parseHello({ socket: "request", unverifiedMessage }),
      code: "invalid_message",
    });
  });

  it("refuses a welcome with the key", () => {
    const unverifiedMessage = atTop({ message: welcome });
    expectProtocolError({
      action: () => parseHandshakeReply({ unverifiedMessage }),
      code: "invalid_message",
    });
  });

  it("refuses an event with the key", () => {
    const event = "session.changed";
    const unverifiedMessage = atTop({ message: eventMessage({ event }) });
    expectProtocolError({
      action: () =>
        parseEventAs({ role: protocolEvents[event].role, unverifiedMessage }),
      code: "invalid_message",
    });
  });
});

describe("protocol framing", () => {
  const stream = frameStream({ messages: sampleMessages });

  it("decodes many frames delivered in one chunk", () => {
    const values = decodeStream({ stream, chunkBytes: wholeStream });
    expect(values).toEqual(sampleMessages);
  });

  it("decodes frames delivered one byte at a time", () => {
    expect(decodeStream({ stream, chunkBytes: 1 })).toEqual(sampleMessages);
  });

  it.each([2, 3, 5, 7, 64])("decodes frames in %i-byte chunks", (size) => {
    const values = decodeStream({ stream, chunkBytes: size });
    expect(values).toEqual(sampleMessages);
  });

  it("decodes UTF-8 text split across chunks", () => {
    const message = eventMessage({ event: "session.changed" });
    const multibyte = {
      ...message,
      data: { ...message.data, profile: "profile-é\u{1f512}" },
    } satisfies EventMessage<"session.changed">;
    const values = decodeStream({
      stream: frameStream({ messages: [multibyte] }),
      chunkBytes: 1,
    });
    expect(values).toEqual([multibyte]);
  });

  it("accepts a body of exactly the cap", () => {
    const quotes = 2;
    const text = "x".repeat(maxFrameBytes - quotes);
    const body = Buffer.from(JSON.stringify(text), "utf8");
    expect(body.length).toBe(maxFrameBytes);
    const values = decodeStream({
      stream: rawFrame({ body }),
      chunkBytes: wholeStream,
    });
    expect(values).toEqual([text]);
  });

  it("refuses an oversized length as soon as its header arrives", () => {
    const decoder = new FrameDecoder();
    const header = Buffer.alloc(frameHeaderBytes);
    header.writeUInt32BE(maxFrameBytes + 1);
    expectProtocolError({
      action: () => decoder.push({ chunk: header }),
      code: "frame_too_large",
    });
    // The decoder stays failed: nothing after a bad frame is trusted.
    const next = frameStream({ messages: [hello] });
    expectProtocolError({
      action: () => decoder.push({ chunk: next }),
      code: "frame_too_large",
    });
  });

  it("stays failed after a malformed frame, even if valid frames follow", () => {
    const decoder = new FrameDecoder();
    const malformed = rawFrame({ body: Buffer.from("{", "utf8") });
    expectProtocolError({
      action: () => decoder.push({ chunk: malformed }),
      code: "malformed_frame",
    });
    const next = frameStream({ messages: [hello] });
    expectProtocolError({
      action: () => decoder.push({ chunk: next }),
      code: "malformed_frame",
    });
    expectProtocolError({
      action: () => decoder.end(),
      code: "malformed_frame",
    });
  });

  it("refuses an oversized length split across chunks", () => {
    const decoder = new FrameDecoder();
    const header = Buffer.alloc(frameHeaderBytes);
    header.writeUInt32BE(0xffffffff);
    const head = header.subarray(0, frameHeaderBytes - 1);
    expect(decoder.push({ chunk: head })).toEqual([]);
    expectProtocolError({
      action: () => decoder.push({ chunk: header.subarray(head.length) }),
      code: "frame_too_large",
    });
  });

  it("refuses to encode a message over the cap", () => {
    const explain = requestMessage({ method: "session.explain", requestId: 1 });
    const command = "x".repeat(maxFrameBytes);
    expectProtocolError({
      action: () =>
        encodeFrame({
          message: {
            ...explain,
            params: { operation: { kind: "shell", command } },
          },
        }),
      code: "frame_too_large",
    });
  });

  const malformedBodies = [
    { label: "invalid UTF-8", body: Buffer.from([0x22, 0xc3, 0x28, 0x22]) },
    { label: "a surrogate's bytes", body: Buffer.from([0xed, 0xa0, 0x80]) },
    {
      label: "a byte-order mark",
      body: Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify(hello), "utf8"),
      ]),
    },
    { label: "invalid JSON", body: Buffer.from("{", "utf8") },
    { label: "trailing data", body: Buffer.from("{} {}", "utf8") },
    { label: "an empty body", body: Buffer.alloc(0) },
  ];

  it.each(malformedBodies)("refuses a frame with $label", ({ body }) => {
    expectProtocolError({
      action: () =>
        decodeStream({ stream: rawFrame({ body }), chunkBytes: wholeStream }),
      code: "malformed_frame",
    });
  });

  it.each([1, frameHeaderBytes, stream.length - 1])(
    "refuses a stream that ends after %i bytes",
    (cut) => {
      expectProtocolError({
        action: () =>
          decodeStream({ stream: stream.subarray(0, cut), chunkBytes: 3 }),
        code: "malformed_frame",
      });
    },
  );
});
