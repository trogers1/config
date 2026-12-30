import { postureOff, stricterPosture } from "../modules/core.lib";
import { type ResponseMessage } from "../modules/protocol.lib";
import { TooManyPendingError, type AskOutcome } from "./askBroker";
import {
  failed,
  succeeded,
  type HandlerInput,
  type DaemonServices,
} from "./handler";
import { logLifecycle } from "./log";
import { ownSessionOrFailure } from "./ownSession";
import { reportSessionChange } from "./sessionReports";
import { liveDescendantsOf, sessionView, type Session } from "./sessions";

// `posture.set` (D14): `deny` and `off` apply at once, and `allow` queues an
// ASK that only an approver's allow applies; with no approver it stays
// pending. A session never holds a looser posture than a live ancestor's:
// a change is capped by them, and one that tightens a session tightens each
// of its live descendants, at any depth, to the stricter of its own and the
// new one. Loosening never cascades. Every check and the changes it guards
// share one tick: nothing here awaits.
//
// A change is reported once every change it makes is audited and applied:
// `session.changed` to each changed session's owner, the requester's before
// the answer to an immediate change, and `session.updated` to the approvers
// (sessionReports.ts).

/** The lifecycle code logged when an approved posture is not applied. */
const postureNotAppliedCode = "posture_not_applied";

/** The posture is looser than the session's parent allows. */
class PostureExceedsParentError extends Error {
  constructor({ reason }: { readonly reason: string }) {
    super(reason);
    this.name = "PostureExceedsParentError";
  }
}

/** The session's posture changed while an `allow` waited for approval. */
class PostureChangedError extends Error {
  constructor({ sessionId }: { readonly sessionId: string }) {
    super(
      `Session ${sessionId} changed posture while allow waited for approval`,
    );
    this.name = "PostureChangedError";
  }
}

/** The session ended before its approved posture could apply. */
class PostureSessionEndedError extends Error {
  constructor({ sessionId }: { readonly sessionId: string }) {
    super(`Session ${sessionId} ended before its posture could apply`);
    this.name = "PostureSessionEndedError";
  }
}

/**
 * Throw `PostureExceedsParentError` if `posture` is looser than the posture
 * of any live ancestor session now, its recorded ancestors rather than only
 * its parent. A parent that has ended can no longer be read, so its child
 * may then also only tighten its own posture (fail closed).
 */
function assertWithinParent({
  session,
  posture,
  registry,
}: {
  readonly session: Session;
  readonly posture: Session["posture"];
  readonly registry: DaemonServices["registry"];
}): void {
  const [parentSessionId] = session.ancestorSessionIds;
  if (parentSessionId === undefined) return;
  const ancestors = registry
    .list()
    .filter((live) => session.ancestorSessionIds.includes(live.sessionId));
  const parentEnded = !ancestors.some(
    (ancestor) => ancestor.sessionId === parentSessionId,
  );
  if (
    parentEnded &&
    stricterPosture({ a: session.posture, b: posture }) !== posture
  )
    throw new PostureExceedsParentError({
      reason: `The parent session ${parentSessionId} has ended, so session ${session.sessionId} may only tighten its posture`,
    });
  const capping = ancestors.find(
    (ancestor) =>
      stricterPosture({ a: ancestor.posture, b: posture }) !== posture,
  );
  if (capping === undefined) return;
  const relation =
    capping.sessionId === parentSessionId ? "parent" : "ancestor";
  throw new PostureExceedsParentError({
    reason: `Posture '${posture ?? postureOff}' is looser than '${capping.posture ?? postureOff}', the posture of the ${relation} session ${capping.sessionId}`,
  });
}

/** One session's posture change, planned before anything is recorded. */
type PostureChange = {
  readonly session: Session;
  readonly posture: Session["posture"];
  readonly postureRevision: string;
  /** The ancestor whose change tightened it; `null` for its own request. */
  readonly cascadedFrom: string | null;
};

/** `session`'s change to `posture`, with its next posture revision. */
function plannedChange({
  session,
  posture,
  cascadedFrom,
}: Omit<PostureChange, "postureRevision">): PostureChange {
  const previous = session.postureRevision;
  const revision = Number(previous);
  if (!Number.isSafeInteger(revision) || revision < 0)
    throw new Error(
      `Session ${session.sessionId} has posture revision '${previous}'`,
    );
  const postureRevision = String(revision + 1);
  return { session, posture, postureRevision, cascadedFrom };
}

/**
 * The changes giving `session` `posture` makes: its own, then each live
 * descendant's, at any depth, whose posture is looser, which becomes the
 * stricter of its own and `posture` (D14). A descendant already at least as
 * strict is left out, so loosening a session never changes its descendants.
 */
function plannedChanges({
  session,
  posture,
  registry,
}: Pick<PostureChange, "session" | "posture"> & {
  readonly registry: DaemonServices["registry"];
}): readonly PostureChange[] {
  const own = plannedChange({ session, posture, cascadedFrom: null });
  const cascaded = liveDescendantsOf({ ancestor: session, registry }).flatMap(
    (descendant) => {
      const tightened = stricterPosture({ a: descendant.posture, b: posture });
      if (tightened === descendant.posture) return [];
      const { sessionId: cascadedFrom } = session;
      return [
        plannedChange({
          session: descendant,
          posture: tightened,
          cascadedFrom,
        }),
      ];
    },
  );
  return [own, ...cascaded];
}

/** Set the change on its session and engine and bump its posture revision. */
function applyChange({
  change,
  asks,
}: {
  readonly change: PostureChange;
  readonly asks: DaemonServices["asks"];
}): void {
  const { session, posture, postureRevision } = change;
  // A pending `allow` was asked against the posture this replaces, so it
  // could never apply: withdraw it. One being applied now is no longer
  // pending, so it is not among these.
  for (const ask of asks.pending())
    if (ask.sessionId === session.sessionId && ask.subject.kind === "posture")
      asks.withdraw({ askId: ask.askId });
  session.engine.engine.posture.set({ value: posture ?? postureOff });
  session.posture = posture;
  // Decided calls and tickets hold the old one, so they are now stale.
  session.postureRevision = postureRevision;
}

/**
 * Give `session` `posture`, tightening its live descendants with it, in one
 * tick: record every change, then apply each, which invalidates any call
 * decided or begun, and any ticket issued, under the old posture, then
 * report each. A record that cannot be written throws before anything
 * changes, for the session or any descendant.
 */
function changePosture({
  session,
  posture,
  services,
}: Pick<PostureChange, "session" | "posture"> & {
  readonly services: DaemonServices;
}): void {
  const changes = plannedChanges({
    session,
    posture,
    registry: services.registry,
  });
  for (const { session: changed, ...change } of changes)
    services.audit.append({
      event: {
        kind: "posture.changed",
        sessionId: changed.sessionId,
        previous: changed.posture,
        ...change,
      },
    });
  for (const change of changes) applyChange({ change, asks: services.asks });
  for (const change of changes)
    reportSessionChange({ session: change.session, services });
}

/**
 * Apply an approved `allow`, as the ASK's owner. Only an approver's allow
 * applies it, and only if the session is live, its posture has not changed
 * since the request, and its live ancestors still allow it, so an ancestor
 * that tightened meanwhile refuses it even where its descendant was already
 * at least as strict and so unchanged; anything else leaves
 * the posture unchanged. It never throws: it runs inside the broker, even in
 * a socket's close handler, so a refusal is logged.
 */
function applyApprovedAllow({
  session,
  openedAt,
  outcome,
  services,
}: {
  readonly session: Session;
  /** The session's posture revision when the ASK opened. */
  readonly openedAt: string;
  readonly outcome: AskOutcome;
  readonly services: DaemonServices;
}): void {
  if (outcome.kind !== "decided" || outcome.choice.kind !== "allowOnce") return;
  const { registry } = services;
  try {
    if (!registry.list().includes(session))
      throw new PostureSessionEndedError({ sessionId: session.sessionId });
    if (session.postureRevision !== openedAt)
      throw new PostureChangedError({ sessionId: session.sessionId });
    assertWithinParent({ session, posture: "allow", registry });
    changePosture({ session, posture: "allow", services });
  } catch (error) {
    logLifecycle({ code: postureNotAppliedCode, detail: String(error) });
  }
}

/** Queue an approval for `allow` and answer pending, or `too_many_pending`. */
function queueAllow({
  request,
  session,
  services,
}: Pick<HandlerInput<"posture.set">, "request"> & {
  readonly session: Session;
  readonly services: DaemonServices;
}): ResponseMessage<"posture.set"> {
  const openedAt = session.postureRevision;
  let askId: string;
  try {
    ({ askId } = services.asks.open({
      sessionId: session.sessionId,
      subject: { kind: "posture", posture: "allow" },
      onResolved: ({ outcome }) =>
        applyApprovedAllow({ session, openedAt, outcome, services }),
    }));
  } catch (error) {
    if (!(error instanceof TooManyPendingError)) throw error;
    return failed({
      request,
      code: "too_many_pending",
      message: error.message,
    });
  }
  return succeeded({ request, result: { state: "pending", askId } });
}

/** Answer `posture.set`. */
export function handlePostureSet({
  request,
  connection,
}: HandlerInput<"posture.set">): ResponseMessage<"posture.set"> {
  const { services } = connection;
  const owned = ownSessionOrFailure({ request, connection });
  if (!owned.ok) return owned.failure;
  const { session } = owned;
  const requested = request.params.posture;
  try {
    assertWithinParent({
      session,
      posture: requested === postureOff ? null : requested,
      registry: services.registry,
    });
  } catch (error) {
    if (!(error instanceof PostureExceedsParentError)) throw error;
    return failed({
      request,
      code: "posture_exceeds_parent",
      message: error.message,
    });
  }
  if (requested === "allow") return queueAllow({ request, session, services });
  changePosture({
    session,
    posture: requested === postureOff ? null : requested,
    services,
  });
  const { profile, posture, revisions } = sessionView({ session });
  return succeeded({
    request,
    result: { state: "applied", profile, posture, revisions },
  });
}
