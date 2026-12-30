import { type ProcessIdentity } from "../modules/peerIdentity";
import { type Session, type SessionRegistry } from "./sessions";

// D30: a session's parent is the nearest live session among its process's
// ancestors. The walk starts from the identity the kernel gave at accept, so
// a client cannot name its own parent.

/** The ancestry of the registering process could not be established. */
export class LineageUnavailableError extends Error {
  constructor({ cause }: { readonly cause: unknown }) {
    super(
      `The process ancestry could not be established: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "LineageUnavailableError";
  }
}

/**
 * The session of the nearest ancestor of `process` that is a live session's
 * process, or `undefined` for a top-level session. Throws
 * `LineageUnavailableError` if the walk fails: a session is never treated as
 * top-level because its ancestry could not be read, since top-level carries
 * more authority (D14).
 */
export function parentSessionOf({
  process,
  registry,
  ancestry,
}: {
  readonly process: ProcessIdentity;
  readonly registry: SessionRegistry;
  readonly ancestry: ({
    expected,
  }: {
    readonly expected: ProcessIdentity;
  }) => readonly ProcessIdentity[];
}): Session | undefined {
  let chain: readonly ProcessIdentity[];
  try {
    chain = ancestry({ expected: process });
  } catch (cause) {
    throw new LineageUnavailableError({ cause });
  }
  // Nearest first, starting with the process itself, which is not its own parent.
  for (const ancestor of chain.slice(1)) {
    const session = registry.sessionOfProcess({ process: ancestor });
    if (session !== undefined) return session;
  }
  return undefined;
}
