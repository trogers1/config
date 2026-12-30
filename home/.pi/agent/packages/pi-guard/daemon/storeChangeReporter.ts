import { type EventMessage, type StoreStatus } from "../modules/protocol.lib";
import { type ApproverHub } from "./approverHub";

/** An `onStateChange` for `openGuardStore` that tells every approver. */
export function storeChangeReporter({
  approvers,
}: {
  readonly approvers: Pick<ApproverHub, "broadcast">;
}) {
  return ({ state }: { readonly state: StoreStatus }): void =>
    approvers.broadcast({
      message: {
        type: "event",
        event: "store.changed",
        data: { store: state },
      } satisfies EventMessage<"store.changed">,
    });
}
