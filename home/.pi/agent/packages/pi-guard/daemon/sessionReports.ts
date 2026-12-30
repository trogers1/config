import { type EventData } from "../modules/protocol.lib";
import { type DaemonServices } from "./handler";
import { logLifecycle } from "./log";
import { sessionView, type Session } from "./sessions";

// What a session's owner and the approvers are told when its profile,
// posture or revisions change: `session.changed` to the owner and
// `session.updated` to every approver. Notification only: it is sent after
// the change is made (a posture after it is audited and applied), it never
// throws into the engine, the broker or a close handler, and a failed send
// changes no decision. A store change is reported when the session's engine
// adopts it, on its next call or query, not when the store commits.
//
// One session at a time: a posture cascade from a session to its
// descendants (posture.ts) calls it for each session it changed.

type SessionState = EventData<"session.changed">;

/** The lifecycle code logged when a session's change cannot be sent. */
const sessionReportFailedCode = "session_report_failed";

/** The state a session's view reports. */
export function stateOfView({
  view,
}: {
  readonly view: SessionState;
}): SessionState {
  const { profile, posture, revisions } = view;
  return { profile, posture, revisions };
}

function sameState({
  a,
  b,
}: {
  readonly a: SessionState;
  readonly b: SessionState;
}): boolean {
  return (
    a.profile === b.profile &&
    a.posture === b.posture &&
    a.revisions.policy === b.revisions.policy &&
    a.revisions.posture === b.revisions.posture
  );
}

/** Run `send`, logging rather than throwing when it fails. */
function sendOrLog({ send }: { readonly send: () => void }): void {
  try {
    send();
  } catch (error) {
    logLifecycle({ code: sessionReportFailedCode, detail: String(error) });
  }
}

/**
 * Tell the session's owner and the approvers its state, if it differs from
 * what they were last told; nothing for an ended session or an unchanged
 * state. Synchronous, and it never throws.
 */
export function reportSessionChange({
  session,
  services,
}: {
  readonly session: Session;
  readonly services: Pick<DaemonServices, "registry" | "approvers">;
}): void {
  sendOrLog({
    send: () => {
      if (!services.registry.list().includes(session)) return;
      const view = sessionView({ session });
      const state = stateOfView({ view });
      if (sameState({ a: state, b: session.reportedState })) return;
      session.reportedState = state;
      sendOrLog({
        send: () =>
          session.sendToOwner({
            message: { type: "event", event: "session.changed", data: state },
          }),
      });
      sendOrLog({
        send: () =>
          services.approvers.broadcast({
            message: {
              type: "event",
              event: "session.updated",
              data: { session: view },
            },
          }),
      });
    },
  });
}
