import { type EventMessage } from "../../modules/protocol.lib";

/**
 * An approver sink for the daemon's approver hub that records every event
 * it is sent into `events`; its sends cannot fail, so a `fail` throws.
 */
export function recordingApprover({
  events,
}: {
  readonly events: EventMessage[];
}) {
  return {
    send: ({ message }: { readonly message: EventMessage }) => {
      events.push(message);
    },
    fail: ({ error }: { readonly error: unknown }) => {
      throw new Error("A recording approver's send failed", { cause: error });
    },
  };
}
