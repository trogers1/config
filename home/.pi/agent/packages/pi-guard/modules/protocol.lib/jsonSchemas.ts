import { Type, type TSchema } from "typebox";
import { execSpecSchema } from "../core.lib/index";
import { eventNames, protocolEvents } from "./events";
import {
  errorFrameSchema,
  eventEnvelopeSchema,
  failureEnvelopeSchema,
  helloSchema,
  requestEnvelopeSchema,
  successEnvelopeSchema,
  welcomeSchema,
} from "./messages";
import { methodErrorCodes, methodNames, protocolMethods } from "./methods";

/** The JSON Schema dialect every emitted protocol document declares. */
export const jsonSchemaDialect = "https://json-schema.org/draft/2020-12/schema";

/**
 * The protocol as JSON Schema, one document per message family, for the
 * Rust clients (D25). Each member of the request, response and event
 * unions is titled with its method or event name, so a client that tracks
 * which method a response answers can validate against that member alone.
 */
export const protocolJsonSchemas = {
  handshake: Type.Union([helloSchema, welcomeSchema], {
    title: "Guard daemon handshake",
  }),
  request: Type.Union(
    methodNames.map((method) =>
      Type.Object(
        {
          ...requestEnvelopeSchema.properties,
          method: Type.Literal(method),
          params: protocolMethods[method].params,
        },
        { title: method, additionalProperties: false },
      ),
    ),
    { title: "Guard daemon request" },
  ),
  response: Type.Union(
    methodNames.map((method) =>
      Type.Union(
        [
          Type.Object(
            {
              ...successEnvelopeSchema.properties,
              result: protocolMethods[method].result,
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              ...failureEnvelopeSchema.properties,
              error: Type.Object(
                {
                  ...failureEnvelopeSchema.properties.error.properties,
                  code: Type.Enum(methodErrorCodes({ method })),
                },
                { additionalProperties: false },
              ),
            },
            { additionalProperties: false },
          ),
        ],
        { title: method },
      ),
    ),
    { title: "Guard daemon response" },
  ),
  event: Type.Union(
    eventNames.map((event) =>
      Type.Object(
        {
          ...eventEnvelopeSchema.properties,
          event: Type.Literal(event),
          data: protocolEvents[event].data,
        },
        { title: event, additionalProperties: false },
      ),
    ),
    { title: "Guard daemon event" },
  ),
  error: errorFrameSchema,
  "exec-spec": execSpecSchema,
} as const satisfies Record<string, TSchema>;
