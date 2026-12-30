import { type EventMessage, type RoleEvent } from "../modules/protocol.lib";

// The approver connections currently open on the admin socket. Events go to
// approvers only: adapters are never in the hub, so what approvers are told
// (every session, every pending ASK) never reaches the request socket.

type ApproverEvent = EventMessage<RoleEvent<"approver">>;

/** One connected approver. */
type ApproverSink = {
  readonly send: ({ message }: { readonly message: ApproverEvent }) => void;
  /**
   * `send` threw: this approver missed an event, so its view is stale and
   * its connection must end. Must not throw.
   */
  readonly fail: ({ error }: { readonly error: unknown }) => void;
};

export type ApproverHub = {
  /** Start sending events to `send`; returns how to stop. */
  readonly connect: (sink: ApproverSink) => () => void;
  /**
   * Send an approver event to every connected approver. One approver's
   * failed send ends only that approver (`fail`): it never reaches the
   * caller (an ASK opening or resolving) or the approvers after it.
   */
  readonly broadcast: ({
    message,
  }: {
    readonly message: ApproverEvent;
  }) => void;
};

export function createApproverHub(): ApproverHub {
  const sinks = new Set<ApproverSink>();
  return {
    connect: (sink) => {
      sinks.add(sink);
      return () => {
        sinks.delete(sink);
      };
    },
    broadcast: ({ message }) => {
      for (const sink of sinks)
        try {
          sink.send({ message });
        } catch (error) {
          sink.fail({ error });
        }
    },
  };
}
