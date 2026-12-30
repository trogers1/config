import fs from "node:fs";
import { type PeerIdentity } from "../modules/peerIdentity";
import { ProtocolError, type ProtocolSocket } from "../modules/protocol.lib";
import { type DaemonConfig } from "./config";
import { effectiveUid } from "./uid";

function notAuthorized({ message }: { readonly message: string }) {
  return new ProtocolError({ code: "peer_not_authorized", message });
}

/**
 * The realpaths of the approver executables that exist now. They are
 * resolved on every accept, so an approver installed after the daemon
 * started is accepted, and one that was removed is not.
 */
function approvedExecutables({
  approvers,
}: {
  readonly approvers: DaemonConfig["approvers"];
}): readonly string[] {
  return approvers.flatMap(({ executablePath }) => {
    try {
      return [fs.realpathSync(executablePath)];
    } catch (error) {
      // A missing approver is not approved; any other failure is not
      // understood, so it propagates and the connection is refused.
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      )
        return [];
      throw error;
    }
  });
}

/**
 * Decide from the kernel's view of the peer, before reading anything it
 * sent: on both sockets the peer must run as the daemon's uid (D24); on the
 * admin socket its executable must also be a configured approver (D29).
 * Throws `peer_not_authorized` otherwise.
 */
export function authorizePeer({
  socketName,
  peer,
  approvers,
}: {
  readonly socketName: ProtocolSocket;
  readonly peer: PeerIdentity;
  readonly approvers: DaemonConfig["approvers"];
}): void {
  const uid = effectiveUid();
  if (peer.credentials.uid !== uid)
    throw notAuthorized({
      message: `The peer runs as uid ${peer.credentials.uid}, not ${uid}`,
    });
  if (socketName !== "admin") return;
  if (!approvedExecutables({ approvers }).includes(peer.executablePath))
    throw notAuthorized({
      message: `${peer.executablePath} is not a configured approver`,
    });
}
