import { type Attestation } from "../modules/protocol.lib";

/**
 * Whether the attestation proves a user was present (D29). Every kind
 * defined today does: `localUiTouchId` is trusted because only a verified
 * approver peer can send one (D3; real Touch ID is M6). A new kind must be
 * decided here.
 */
export function provesUserPresence({
  attestation,
}: {
  readonly attestation: Attestation;
}): boolean {
  switch (attestation.kind) {
    case "localUiTouchId":
      return true;
  }
}
