import { Type, type Static } from "typebox";
import {
  connectionErrorCodes,
  protocolErrorCodeSchema,
  type ProtocolError,
} from "./errors";
import { type EventData, type EventName } from "./events";
import {
  type MethodErrorCode,
  type MethodName,
  type MethodParams,
  type MethodResult,
} from "./methods";
import {
  epochSchema,
  maxSoftwareFieldLength,
  protocolRoleSchema,
  requestIdSchema,
} from "./values";

/** The protocol major version. Any other major is refused (D25). */
export const protocolVersion = 1;
const protocolVersionSchema = Type.Literal(protocolVersion);

/** Program name and version, for display and diagnostics only. */
const softwareSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: maxSoftwareFieldLength }),
    version: Type.String({ minLength: 1, maxLength: maxSoftwareFieldLength }),
  },
  { additionalProperties: false },
);

/** The first frame a client sends on any connection. */
export const helloSchema = Type.Object(
  {
    type: Type.Literal("hello"),
    protocol: protocolVersionSchema,
    role: protocolRoleSchema,
    client: softwareSchema,
  },
  { additionalProperties: false },
);
export type Hello = Static<typeof helloSchema>;

/** `dev` daemons are not authoritative (D17, D33). */
export const daemonModeSchema = Type.Union([
  Type.Literal("cooperative"),
  Type.Literal("dev"),
]);

/** The daemon's answer to an accepted hello. */
export const welcomeSchema = Type.Object(
  {
    type: Type.Literal("welcome"),
    protocol: protocolVersionSchema,
    epoch: epochSchema,
    daemon: Type.Object(
      {
        version: Type.String({ minLength: 1 }),
        mode: daemonModeSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type Welcome = Static<typeof welcomeSchema>;

/**
 * The daemon's last frame on a connection it is closing because of a
 * protocol violation.
 */
export const errorFrameSchema = Type.Object(
  {
    type: Type.Literal("error"),
    /** The request that caused the error, when one did. */
    requestId: Type.Optional(requestIdSchema),
    error: Type.Object(
      {
        code: Type.Enum(connectionErrorCodes),
        message: Type.String(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type ErrorFrame = Static<typeof errorFrameSchema>;

/**
 * The frame that reports a protocol violation before the connection closes.
 * Only a connection error code belongs on the wire as an error frame; any
 * other code is a bug in the caller, so it throws instead.
 */
export function connectionErrorFrame({
  error,
  requestId,
}: {
  readonly error: ProtocolError;
  /** The request that caused the error, when one did. */
  readonly requestId?: number;
}): ErrorFrame {
  const code = connectionErrorCodes.find((allowed) => allowed === error.code);
  if (code === undefined)
    throw new Error(
      `'${error.code}' is not a connection error code, so it cannot be sent as an error frame`,
      { cause: error },
    );
  return {
    type: "error",
    ...(requestId === undefined ? {} : { requestId }),
    error: { code, message: error.message },
  };
}

/** The fields every request carries besides its method and params. */
const requestEnvelopeProperties = {
  type: Type.Literal("request"),
  requestId: requestIdSchema,
};

/** A request before its method's params are checked. */
export const requestEnvelopeSchema = Type.Object(
  {
    ...requestEnvelopeProperties,
    method: Type.String(),
    params: Type.Unknown(),
  },
  { additionalProperties: false },
);
type RequestEnvelope = Static<typeof requestEnvelopeSchema>;

/** The fields every response carries besides its outcome. */
const responseEnvelopeProperties = {
  type: Type.Literal("response"),
  requestId: requestIdSchema,
};

/** A success before its method's result is checked. */
export const successEnvelopeSchema = Type.Object(
  {
    ...responseEnvelopeProperties,
    ok: Type.Literal(true),
    result: Type.Unknown(),
  },
  { additionalProperties: false },
);
type SuccessEnvelope = Static<typeof successEnvelopeSchema>;

/** A failure before its code is checked against the method's codes. */
export const failureEnvelopeSchema = Type.Object(
  {
    ...responseEnvelopeProperties,
    ok: Type.Literal(false),
    error: Type.Object(
      { code: protocolErrorCodeSchema, message: Type.String() },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
type FailureEnvelope = Static<typeof failureEnvelopeSchema>;

/** The fields every event carries besides its name and data. */
const eventEnvelopeProperties = { type: Type.Literal("event") };

/** An event before its data is checked. */
export const eventEnvelopeSchema = Type.Object(
  {
    ...eventEnvelopeProperties,
    event: Type.String(),
    data: Type.Unknown(),
  },
  { additionalProperties: false },
);
type EventEnvelope = Static<typeof eventEnvelopeSchema>;

/** Any frame the daemon sends after the handshake, before body checks. */
export const daemonEnvelopeSchema = Type.Union([
  successEnvelopeSchema,
  failureEnvelopeSchema,
  eventEnvelopeSchema,
  errorFrameSchema,
]);

/** A request for one of the given methods, with its params. */
export type RequestMessage<Method extends MethodName = MethodName> = {
  [Name in Method]: Omit<RequestEnvelope, "method" | "params"> & {
    method: Name;
    params: MethodParams<Name>;
  };
}[Method];

/** A response to one of the given methods. */
export type ResponseMessage<Method extends MethodName = MethodName> = {
  [Name in Method]:
    | (Omit<SuccessEnvelope, "result"> & { result: MethodResult<Name> })
    | (Omit<FailureEnvelope, "error"> & {
        error: Omit<FailureEnvelope["error"], "code"> & {
          code: MethodErrorCode<Name>;
        };
      });
}[Method];

/** One of the given events, with its data. */
export type EventMessage<Event extends EventName = EventName> = {
  [Name in Event]: Omit<EventEnvelope, "event" | "data"> & {
    event: Name;
    data: EventData<Name>;
  };
}[Event];

/** Every message either side can send. */
export type WireMessage =
  | Hello
  | Welcome
  | ErrorFrame
  | RequestMessage
  | ResponseMessage
  | EventMessage;
