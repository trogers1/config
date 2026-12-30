import { type RuntimeInputs } from "../modules/core.lib";
import {
  type PeerIdentity,
  type ProcessIdentity,
} from "../modules/peerIdentity";
import { type EventData, type EventMessage } from "../modules/protocol.lib";
import { type CallTable, type Revisions } from "./callTable";
import { type GuardStore } from "./guardStore";
import { type DaemonSessionEngine } from "./sessionEngine";

// The sessions the daemon holds, one per process (D18, D30). A session lives
// exactly as long as the connection that registered it, and nothing about it
// survives a restart (D21): the registry is memory only. A process is its pid
// plus its start time, never a bare pid, so a reused pid is another process.

/** The posture revision of a session that has never changed posture. */
export const initialPostureRevision = "0";

type SessionView = EventData<"session.added">["session"];

/**
 * What approvers see of a session, plus what the daemon keeps for it. Its
 * profile and revisions are not kept: `sessionView` and `currentRevisions`
 * read them from its engine when used, so they never go stale.
 */
export type Session = Omit<SessionView, "profile" | "revisions"> & {
  /** Bumped by each posture change. */
  postureRevision: Revisions["posture"];
  /**
   * Its ancestor sessions' ids, nearest first (its parent's, then its
   * parent's ancestors'), fixed at registration; empty for a top-level
   * session. Recorded rather than walked through the registry, so a session
   * whose ancestors ended keeps its lineage, and a posture an ancestor
   * tightens still reaches it (D14). Daemon-only: not in any view.
   */
  readonly ancestorSessionIds: readonly string[];
  /**
   * The state its owner and the approvers were last told of: the
   * registration answer's, then each `session.changed`'s. Only
   * `reportSessionChange` replaces it.
   */
  reportedState: EventData<"session.changed">;
  /**
   * Send its owner, the connection that registered it, an event; dropped
   * once that connection is closing.
   */
  readonly sendToOwner: ({
    message,
  }: {
    readonly message: EventMessage<"session.changed">;
  }) => void;
  /** The inputs its profile catalog was built for (home, agent dir, root). */
  readonly runtimeInputs: RuntimeInputs;
  /** The kernel's identity of the process that registered it (D24). */
  readonly peer: PeerIdentity;
  /** Its tool calls; they end with it. */
  readonly calls: CallTable;
  /** Decides its calls; disposed when the session ends. */
  readonly engine: DaemonSessionEngine;
};

/**
 * The id of the session's lineage root: its most distant recorded ancestor,
 * or its own id when it has none.
 */
export function lineageRootOf({
  session,
}: {
  readonly session: Pick<Session, "sessionId" | "ancestorSessionIds">;
}): string {
  return session.ancestorSessionIds.at(-1) ?? session.sessionId;
}

/**
 * The live sessions descended from `ancestor`, at any depth, including
 * those whose intermediate ancestors have ended.
 */
export function liveDescendantsOf({
  ancestor,
  registry,
}: {
  readonly ancestor: Pick<Session, "sessionId">;
  readonly registry: Pick<SessionRegistry, "list">;
}): readonly Session[] {
  return registry
    .list()
    .filter((session) =>
      session.ancestorSessionIds.includes(ancestor.sessionId),
    );
}

/**
 * What approvers are shown of a session: no peer, no runtime inputs. Its
 * profile is the one its engine is under now (a root's follows the store);
 * while its configuration is invalid (`revisions.policy` is `null`) that is
 * the built-in fallback, under which every call is blocked.
 */
export function sessionView({
  session,
}: {
  readonly session: Pick<
    Session,
    | "sessionId"
    | "root"
    | "parentSessionId"
    | "harness"
    | "harnessVersion"
    | "posture"
    | "postureRevision"
    | "engine"
  >;
}): SessionView {
  const { sessionId, root, parentSessionId, harness, harnessVersion, posture } =
    session;
  const revisions = currentRevisions({ session });
  return {
    sessionId,
    root,
    parentSessionId,
    harness,
    harnessVersion,
    profile: sessionProfile({ session }),
    posture,
    revisions,
  };
}

/**
 * The profile the session's engine is under now, read live: a root's
 * follows the store; while its configuration is invalid it is the built-in
 * fallback.
 */
export function sessionProfile({
  session,
}: {
  readonly session: Pick<Session, "engine">;
}): SessionView["profile"] {
  return session.engine.engine.view.activeProfile;
}

/**
 * The session's revisions now: the policy its engine adopted, read live
 * (`null` while its profile configuration is invalid), and its posture's.
 * What a decision is stamped with and what views report; `call.begin` and
 * `exec.redeem` check against `revisionsInForce`.
 */
export function currentRevisions({
  session,
}: {
  readonly session: Pick<Session, "postureRevision" | "engine">;
}): Revisions {
  return {
    policy: session.engine.engine.view.profileConfigRevision ?? null,
    posture: session.postureRevision,
  };
}

/**
 * The revisions a decided call or its ticket must still hold to proceed: the
 * store's verified revision now (`null` while the store is failed), not the
 * one the session's engine last adopted, which lags a store change until the
 * session's next evaluation; and the session's posture revision. Both are
 * `profileSourceRevision` of the verified source, so they compare directly.
 */
export function revisionsInForce({
  session,
  store,
}: {
  readonly session: Session;
  readonly store: Pick<GuardStore, "state">;
}): Revisions {
  const state = store.state();
  return {
    policy: state.status === "usable" ? state.revision : null,
    posture: session.postureRevision,
  };
}

/**
 * Which of the revisions held since a call was reserved or decided is no
 * longer `current`, posture first; `undefined` when both still are. A `null`
 * policy, an invalid configuration, is never current (fail closed).
 */
export function changedRevision({
  held,
  current,
}: {
  readonly held: Revisions;
  readonly current: Revisions;
}): keyof Revisions | undefined {
  if (held.posture !== current.posture) return "posture";
  if (held.policy === null || held.policy !== current.policy) return "policy";
  return undefined;
}

/** Whether revisions held since a decision are still `current`. */
export function sameRevisions({
  held,
  current,
}: {
  readonly held: Revisions;
  readonly current: Revisions;
}): boolean {
  return changedRevision({ held, current }) === undefined;
}

/** The connection that registered a session: what ends it when it closes. */
type SessionOwner = { readonly peer: PeerIdentity };

/** The process already has a live session. */
class SessionAlreadyRegisteredError extends Error {
  constructor({ sessionId }: { readonly sessionId: string }) {
    super(`This process already has session ${sessionId}`);
    this.name = "SessionAlreadyRegisteredError";
  }
}

export type SessionRegistry = {
  /** The live session whose registering process is `process`, if any. */
  readonly sessionOfProcess: ({
    process,
  }: {
    readonly process: ProcessIdentity;
  }) => Session | undefined;
  /**
   * The live session `owner` registered, if any: a session answers only on
   * the connection that registered it, not on another of its process's.
   */
  readonly sessionOwnedBy: ({
    owner,
  }: {
    readonly owner: SessionOwner;
  }) => Session | undefined;
  /** The live session with this id, if any. */
  readonly sessionById: ({
    sessionId,
  }: Pick<Session, "sessionId">) => Session | undefined;
  /** Every live session. */
  readonly list: () => readonly Session[];
  /**
   * Record the session of the connection's process; a second session for one
   * process is a bug in the caller.
   */
  readonly add: ({
    owner,
    session,
  }: {
    readonly owner: SessionOwner;
    readonly session: Session;
  }) => void;
  /**
   * End the session `owner` registered (idempotent) and return it. Another
   * connection of the same process does not end it.
   */
  readonly end: ({
    owner,
  }: {
    readonly owner: SessionOwner;
  }) => Session | undefined;
};

function processKey({
  process,
}: {
  readonly process: ProcessIdentity;
}): string {
  const { pid, startTime } = process;
  return `${pid}:${startTime.seconds}:${startTime.microseconds}`;
}

export function createSessionRegistry(): SessionRegistry {
  const entries = new Map<
    string,
    { readonly owner: SessionOwner; readonly session: Session }
  >();
  return {
    sessionOfProcess: ({ process }) =>
      entries.get(processKey({ process }))?.session,
    sessionOwnedBy: ({ owner }) => {
      const entry = entries.get(processKey({ process: owner.peer.identity }));
      return entry?.owner === owner ? entry.session : undefined;
    },
    sessionById: ({ sessionId }) =>
      [...entries.values()].find(
        ({ session }) => session.sessionId === sessionId,
      )?.session,
    list: () => [...entries.values()].map((entry) => entry.session),
    add: ({ owner, session }) => {
      const key = processKey({ process: owner.peer.identity });
      const existing = entries.get(key);
      if (existing !== undefined)
        throw new SessionAlreadyRegisteredError({
          sessionId: existing.session.sessionId,
        });
      entries.set(key, { owner, session });
    },
    end: ({ owner }) => {
      const key = processKey({ process: owner.peer.identity });
      const entry = entries.get(key);
      if (entry?.owner !== owner) return undefined;
      entries.delete(key);
      return entry.session;
    },
  };
}
