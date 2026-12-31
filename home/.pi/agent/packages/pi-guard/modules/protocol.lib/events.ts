import { Type, type Static, type TSchema } from "typebox";
import { ProtocolError } from "./errors";
import {
  askViewSchema,
  callDecisionProperties,
  finalDecisionSchema,
  identifierSchema,
  sandboxStatusSchema,
  sessionStateSchema,
  sessionViewSchema,
  storeStatusSchema,
  type ProtocolRole,
} from "./values";

type EventDefinition = {
  /** The only role that receives the event. */
  readonly role: ProtocolRole;
  readonly data: TSchema;
};

/**
 * Every event the daemon sends: who receives it and its data. The
 * protocol's types and JSON Schemas derive from this table.
 */
export const protocolEvents = {
  /** A pending call was decided by an approver, a posture, or a cancel. */
  "call.resolved": {
    role: "adapter",
    data: Type.Object(
      {
        callId: identifierSchema,
        askId: identifierSchema,
        ...callDecisionProperties,
      },
      { additionalProperties: false },
    ),
  },
  /** The session's profile, posture, or revisions changed. */
  "session.changed": {
    role: "adapter",
    data: sessionStateSchema,
  },
  /**
   * Everything pending, every live session, and the profile store's and the
   * sandbox's status, sent once when an approver connects.
   */
  "approver.snapshot": {
    role: "approver",
    data: Type.Object(
      {
        asks: Type.Array(askViewSchema),
        sessions: Type.Array(sessionViewSchema),
        store: storeStatusSchema,
        sandbox: sandboxStatusSchema,
      },
      { additionalProperties: false },
    ),
  },
  /**
   * The profile store became usable or failed, or holds another revision or
   * failure than approvers were last told.
   */
  "store.changed": {
    role: "approver",
    data: Type.Object(
      { store: storeStatusSchema },
      { additionalProperties: false },
    ),
  },
  /** A self-check gave the sandbox another status than approvers were told. */
  "sandbox.changed": {
    role: "approver",
    data: Type.Object(
      { sandbox: sandboxStatusSchema },
      { additionalProperties: false },
    ),
  },
  /** A new pending ASK. */
  "ask.added": {
    role: "approver",
    data: Type.Object({ ask: askViewSchema }, { additionalProperties: false }),
  },
  /**
   * A pending ASK was resolved, by any approver or by a cancel. For a save,
   * `decision` is what the rules say (deny if any denies), not the call's
   * outcome, which is decided again under them.
   */
  "ask.resolved": {
    role: "approver",
    data: Type.Object(
      { askId: identifierSchema, decision: finalDecisionSchema },
      { additionalProperties: false },
    ),
  },
  /** A session registered. */
  "session.added": {
    role: "approver",
    data: Type.Object(
      { session: sessionViewSchema },
      { additionalProperties: false },
    ),
  },
  /**
   * A session's profile, posture, or revisions changed: sent with the
   * owner's `session.changed`, and with what a new snapshot would show.
   */
  "session.updated": {
    role: "approver",
    data: Type.Object(
      { session: sessionViewSchema },
      { additionalProperties: false },
    ),
  },
  /** A session's connection closed; its pending calls were denied. */
  "session.ended": {
    role: "approver",
    data: Type.Object(
      { sessionId: identifierSchema },
      { additionalProperties: false },
    ),
  },
} as const satisfies Record<string, EventDefinition>;

type ProtocolEvents = typeof protocolEvents;
export type EventName = keyof ProtocolEvents;
export type EventData<Event extends EventName> = Static<
  ProtocolEvents[Event]["data"]
>;
/** The events a role receives. */
export type RoleEvent<Role extends ProtocolRole> = {
  [Event in EventName]: ProtocolEvents[Event]["role"] extends Role
    ? Event
    : never;
}[EventName];

function hasEventName(candidate: {
  readonly name: string;
}): candidate is { readonly name: EventName } {
  return Object.hasOwn(protocolEvents, candidate.name);
}

/** The protocol event with this name (own keys only), or `invalid_message`. */
export function eventNamed({ name }: { readonly name: string }): EventName {
  const candidate = { name };
  if (!hasEventName(candidate))
    throw new ProtocolError({
      code: "invalid_message",
      message: `Unknown protocol event '${name}'`,
    });
  return candidate.name;
}

/** Every event name, in table order. */
export const eventNames: readonly EventName[] = Object.keys(protocolEvents).map(
  (name) => eventNamed({ name }),
);

function isSentTo<Role extends ProtocolRole>(candidate: {
  readonly event: EventName;
  readonly role: Role;
}): candidate is { readonly event: RoleEvent<Role>; readonly role: Role } {
  return protocolEvents[candidate.event].role === candidate.role;
}

/** The event, if the role receives it, or `role_not_allowed`. */
export function roleEvent<Role extends ProtocolRole>({
  event,
  role,
}: {
  readonly event: EventName;
  readonly role: Role;
}): RoleEvent<Role> {
  const candidate = { event, role };
  if (!isSentTo(candidate))
    throw new ProtocolError({
      code: "role_not_allowed",
      message: `Role '${role}' does not receive '${event}'`,
    });
  return candidate.event;
}
