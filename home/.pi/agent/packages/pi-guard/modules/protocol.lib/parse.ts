import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { hasOwnProtoKey } from "../core.lib/index";
import { parseOrThrow } from "../policyHelpers";
import { ProtocolError, type ProtocolErrorCode } from "./errors";
import {
  eventNamed,
  protocolEvents,
  roleEvent,
  type EventName,
  type RoleEvent,
} from "./events";
import {
  daemonEnvelopeSchema,
  errorFrameSchema,
  helloSchema,
  protocolVersion,
  requestEnvelopeSchema,
  welcomeSchema,
  type ErrorFrame,
  type EventMessage,
  type Hello,
  type RequestMessage,
  type ResponseMessage,
  type Welcome,
} from "./messages";
import {
  methodErrorCodes,
  methodNamed,
  protocolMethods,
  roleMethod,
  type MethodName,
  type RoleMethod,
} from "./methods";
import {
  maxOperationTextLength,
  protocolSockets,
  requestedOperationSchema,
  type ProtocolRole,
  type ProtocolSocket,
} from "./values";

/** Validate against a schema, failing with a protocol error code. */
function parseOrProtocolError<Schema extends TSchema>({
  unverifiedData,
  schema,
  code,
  message,
}: {
  readonly unverifiedData: unknown;
  readonly schema: Schema;
  readonly code: ProtocolErrorCode;
  readonly message: string;
}): Static<Schema> {
  try {
    return parseOrThrow({ unverifiedData, schema, message });
  } catch (error) {
    throw new ProtocolError({
      code,
      message: error instanceof Error ? error.message : message,
      cause: error,
    });
  }
}

type ProtocolMethods = typeof protocolMethods;
type ProtocolEvents = typeof protocolEvents;

/**
 * Validate a method's params or result against that method's own schema.
 * TypeScript widens a lookup through a generic method name to every
 * method's schema, so it cannot see that the schema checked is the
 * method's own; the result takes the method's type only after the check.
 */
function parseMethodPart<
  Method extends MethodName,
  Part extends "params" | "result",
>({
  method,
  part,
  unverifiedData,
}: {
  readonly method: Method;
  readonly part: Part;
  readonly unverifiedData: unknown;
}): Static<ProtocolMethods[Method][Part]> {
  const schema: TSchema = protocolMethods[method][part];
  const parsed: unknown = parseOrProtocolError({
    unverifiedData,
    schema,
    code: "invalid_message",
    message: `Invalid ${part} for '${method}'`,
  });
  return parsed as Static<ProtocolMethods[Method][Part]>;
}

/** Validate an event's data against that event's own schema; see above. */
function parseEventData<Event extends EventName>({
  event,
  unverifiedData,
}: {
  readonly event: Event;
  readonly unverifiedData: unknown;
}): Static<ProtocolEvents[Event]["data"]> {
  const schema: TSchema = protocolEvents[event].data;
  const parsed: unknown = parseOrProtocolError({
    unverifiedData,
    schema,
    code: "invalid_message",
    message: `Invalid data for '${event}'`,
  });
  return parsed as Static<ProtocolEvents[Event]["data"]>;
}

/**
 * Refuse an own "__proto__" key anywhere in a message, the same input
 * integrity rule the Pi gate applies to tool input.
 */
function assertNoOwnProtoKey({
  unverifiedMessage,
}: {
  readonly unverifiedMessage: unknown;
}): void {
  if (hasOwnProtoKey({ value: unverifiedMessage }))
    throw new ProtocolError({
      code: "invalid_message",
      message: 'Message contains a "__proto__" key',
    });
}

const helloTypeSchema = Type.Object({ type: Type.Literal("hello") });
const welcomeTypeSchema = Type.Object({ type: Type.Literal("welcome") });
const errorTypeSchema = Type.Object({ type: Type.Literal("error") });
const currentProtocolSchema = Type.Object({
  protocol: Type.Literal(protocolVersion),
});

/** Refuse a handshake message from another protocol major. */
function assertCurrentProtocol({
  unverifiedMessage,
  side,
}: {
  readonly unverifiedMessage: unknown;
  readonly side: string;
}): void {
  if (!Value.Check(currentProtocolSchema, unverifiedMessage))
    throw new ProtocolError({
      code: "protocol_mismatch",
      message: `The ${side} does not speak protocol ${protocolVersion}`,
    });
}

/**
 * Validate the first frame on a connection: a hello for this protocol
 * major, from a role the socket admits.
 */
export function parseHello({
  socket,
  unverifiedMessage,
}: {
  readonly socket: ProtocolSocket;
  readonly unverifiedMessage: unknown;
}): Hello {
  assertNoOwnProtoKey({ unverifiedMessage });
  if (!Value.Check(helloTypeSchema, unverifiedMessage))
    throw new ProtocolError({
      code: "handshake_required",
      message: "The first frame must be a hello",
    });
  assertCurrentProtocol({ unverifiedMessage, side: "client" });
  const hello = parseOrProtocolError({
    unverifiedData: unverifiedMessage,
    schema: helloSchema,
    code: "invalid_message",
    message: "Invalid hello",
  });
  const admitted: readonly ProtocolRole[] = protocolSockets[socket];
  if (!admitted.includes(hello.role))
    throw new ProtocolError({
      code: "role_not_allowed",
      message: `Role '${hello.role}' may not connect to the ${socket} socket`,
    });
  return hello;
}

/**
 * Validate the daemon's answer to a hello: a welcome for this protocol
 * major, or the error frame it closes with.
 */
export function parseHandshakeReply({
  unverifiedMessage,
}: {
  readonly unverifiedMessage: unknown;
}): Welcome | ErrorFrame {
  assertNoOwnProtoKey({ unverifiedMessage });
  if (Value.Check(errorTypeSchema, unverifiedMessage))
    return parseOrProtocolError({
      unverifiedData: unverifiedMessage,
      schema: errorFrameSchema,
      code: "invalid_message",
      message: "Invalid error frame",
    });
  if (!Value.Check(welcomeTypeSchema, unverifiedMessage))
    throw new ProtocolError({
      code: "invalid_message",
      message: "The daemon's first frame must be a welcome or an error",
    });
  assertCurrentProtocol({ unverifiedMessage, side: "daemon" });
  return parseOrProtocolError({
    unverifiedData: unverifiedMessage,
    schema: welcomeSchema,
    code: "invalid_message",
    message: "Invalid welcome",
  });
}

/** A response, with the method of the request it answers. */
type ParsedResponse<Method extends MethodName = MethodName> = {
  [Name in Method]: ResponseMessage<Name> & { readonly method: Name };
}[Method];

/** What a client of a role receives after the handshake. */
type DaemonMessage<Role extends ProtocolRole> =
  ParsedResponse<RoleMethod<Role>> | EventMessage<RoleEvent<Role>> | ErrorFrame;

type ToDaemon<Role extends ProtocolRole> = {
  readonly direction: "toDaemon";
  /** The role the connection's hello established. */
  readonly role: Role;
  readonly unverifiedMessage: unknown;
};

type FromDaemon<Role extends ProtocolRole> = {
  readonly direction: "fromDaemon";
  /** The role this client's hello established. */
  readonly role: Role;
  readonly unverifiedMessage: unknown;
  /** The method of every request still awaiting its response. */
  readonly outstandingRequests: ReadonlyMap<number, RoleMethod<Role>>;
};

/**
 * Validate a message after the handshake against its envelope and its
 * method's or event's schema. Requests must name a method the role may
 * call; responses must answer an outstanding request and carry its result
 * or one of its error codes; events must be ones the role receives.
 *
 * The overloads narrow the result to the role's methods and events. The
 * implementation checks that narrowing at runtime (`roleMethod`,
 * `roleEvent`), because TypeScript cannot follow a role-filtered method
 * table through a generic role.
 */
export function parseMessage<Role extends ProtocolRole>(
  options: ToDaemon<Role>,
): RequestMessage<RoleMethod<Role>>;
export function parseMessage<Role extends ProtocolRole>(
  options: FromDaemon<Role>,
): DaemonMessage<Role>;
export function parseMessage(
  options: ToDaemon<ProtocolRole> | FromDaemon<ProtocolRole>,
): RequestMessage | DaemonMessage<ProtocolRole> {
  assertNoOwnProtoKey({ unverifiedMessage: options.unverifiedMessage });
  if (options.direction === "toDaemon") return parseRequest(options);
  return parseDaemonMessage(options);
}

function parseRequest({
  role,
  unverifiedMessage,
}: ToDaemon<ProtocolRole>): RequestMessage {
  const envelope = parseOrProtocolError({
    unverifiedData: unverifiedMessage,
    schema: requestEnvelopeSchema,
    code: "invalid_message",
    message: "Invalid request",
  });
  const method = roleMethod({
    method: methodNamed({ name: envelope.method }),
    role,
  });
  return requestFor({ method, requestId: envelope.requestId, envelope });
}

function requestFor<Method extends MethodName>({
  method,
  requestId,
  envelope,
}: {
  readonly method: Method;
  readonly requestId: number;
  readonly envelope: { readonly params: unknown };
}): RequestMessage<Method> {
  const params = parseMethodPart({
    method,
    part: "params",
    unverifiedData: envelope.params,
  });
  if (requestedOperationMethodSet.has(method))
    assertOperationWithinBounds({ params });
  return { type: "request", requestId, method, params };
}

/**
 * The methods that take an operation to decide or explain. `call.begin`
 * takes any operation (it may be a rewritten one) and is not among them.
 */
const requestedOperationMethods = [
  "call.request",
  "session.explain",
] as const satisfies readonly MethodName[];
const requestedOperationMethodSet: ReadonlySet<MethodName> = new Set(
  requestedOperationMethods,
);
// Every method whose params carry `requestedOperationSchema` as a field,
// and only those, is listed. This catches, at load, an existing method
// whose params schema changes: a listed one that wraps the operation or
// drops it, or another that takes it up. It does not catch a brand-new
// method that takes an operation any other way (a bare `operationSchema`,
// say); that one must be added to the list by hand.
const carryingRequestedOperation = Object.entries(protocolMethods)
  .filter(([, definition]) =>
    Object.values(definition.params.properties).includes(
      requestedOperationSchema,
    ),
  )
  .map(([name]) => methodNamed({ name }));
if (
  carryingRequestedOperation.sort().join(",") !==
  [...requestedOperationMethods].sort().join(",")
)
  throw new Error(
    `requestedOperationMethods (${requestedOperationMethods.join(", ")}) must be the methods whose params carry a requested operation (${carryingRequestedOperation.join(", ")})`,
  );

/** The params of a request that carries an operation to decide or explain. */
const operationParamsSchema = Type.Object({
  operation: requestedOperationSchema,
});

/**
 * Refuse a requested operation whose custom-tool input or launch argv
 * passes `maxOperationTextLength` JSON bytes, which no schema can bound.
 */
function assertOperationWithinBounds({
  params,
}: {
  readonly params: unknown;
}): void {
  if (!Value.Check(operationParamsSchema, params))
    throw new Error("A request that takes an operation has none");
  const { operation } = params;
  const unbounded =
    operation.kind === "customTool"
      ? { field: "input", value: operation.input }
      : operation.kind === "childLaunch"
        ? { field: "argv", value: operation.argv }
        : undefined;
  if (unbounded === undefined) return;
  const json = JSON.stringify(unbounded.value);
  if (json === undefined)
    throw new ProtocolError({
      code: "invalid_message",
      message: `The operation's ${unbounded.field} is not JSON`,
    });
  const bytes = Buffer.byteLength(json);
  if (bytes > maxOperationTextLength)
    throw new ProtocolError({
      code: "invalid_message",
      message: `The operation's ${unbounded.field} takes ${bytes} JSON bytes; the limit is ${maxOperationTextLength}`,
    });
}

function parseDaemonMessage({
  role,
  unverifiedMessage,
  outstandingRequests,
}: FromDaemon<ProtocolRole>): DaemonMessage<ProtocolRole> {
  const envelope = parseOrProtocolError({
    unverifiedData: unverifiedMessage,
    schema: daemonEnvelopeSchema,
    code: "invalid_message",
    message: "Invalid daemon message",
  });
  switch (envelope.type) {
    case "error":
      return envelope;
    case "event":
      return eventFor({
        event: roleEvent({ event: eventNamed({ name: envelope.event }), role }),
        data: envelope.data,
      });
    case "response": {
      const method = outstandingRequests.get(envelope.requestId);
      if (method === undefined)
        throw new ProtocolError({
          code: "invalid_message",
          message: `Response to requestId ${envelope.requestId}, which is not outstanding`,
        });
      return envelope.ok
        ? successFor({
            method,
            requestId: envelope.requestId,
            result: envelope.result,
          })
        : failureFor({
            method,
            requestId: envelope.requestId,
            error: envelope.error,
          });
    }
  }
}

function eventFor<Event extends EventName>({
  event,
  data,
}: {
  readonly event: Event;
  readonly data: unknown;
}): EventMessage<Event> {
  const parsed = parseEventData({ event, unverifiedData: data });
  return { type: "event", event, data: parsed };
}

function successFor<Method extends MethodName>({
  method,
  requestId,
  result,
}: {
  readonly method: Method;
  readonly requestId: number;
  readonly result: unknown;
}): ParsedResponse<Method> {
  const parsed = parseMethodPart({
    method,
    part: "result",
    unverifiedData: result,
  });
  return { type: "response", requestId, ok: true, result: parsed, method };
}

function failureFor<Method extends MethodName>({
  method,
  requestId,
  error,
}: {
  readonly method: Method;
  readonly requestId: number;
  readonly error: {
    readonly code: ProtocolErrorCode;
    readonly message: string;
  };
}): ParsedResponse<Method> {
  const code = methodErrorCodes({ method }).find(
    (allowed) => allowed === error.code,
  );
  if (code === undefined)
    throw new ProtocolError({
      code: "invalid_message",
      message: `'${method}' does not answer with '${error.code}'`,
    });
  return {
    type: "response",
    requestId,
    ok: false,
    error: { code, message: error.message },
    method,
  };
}
