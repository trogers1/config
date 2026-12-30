import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  ProfileConfigLoadError,
  loadProfileConfigSnapshot,
  matchDirectoryGlobs,
  parseRuntimeInputs,
  postureOff,
  stricterPosture,
  type ProfileConfigSnapshot,
} from "../modules/core.lib";
import { isErrnoError } from "../modules/errno";
import { guardLayoutFor, guardProtectedPaths } from "../modules/guardLayout";
import {
  type RequestMessage,
  type ResponseMessage,
} from "../modules/protocol.lib";
import { ancestry as kernelAncestry } from "../modules/peerIdentity";
import { createCallTable } from "./callTable";
import { failed, succeeded, type HandlerConnection } from "./handler";
import { reservedSessionViewBytes, sessionViewAllowanceBytes } from "./limits";
import { LineageUnavailableError, parentSessionOf } from "./lineage";
import { startSessionEngine } from "./sessionEngine";
import { stateOfView } from "./sessionReports";
import {
  initialPostureRevision,
  sessionProfile,
  sessionView,
  type Session,
} from "./sessions";
import { GuardStoreFailedError } from "./guardStore";
import { HarnessUnsupportedError, agentDirectoryFor } from "./harnesses";

// `session.register` (D18, D30): fix the session's root, runtime inputs,
// profile, posture and revisions from what the daemon knows, not from what the
// client claims. The client sends a label, a version and a starting
// directory, and optionally a posture and its agent directory; everything
// else is derived. The posture is capped: `allow` is refused and a child
// never loosens its parent's (D14). The agent directory only adds a
// credential deny (P-1), so a false one gains nothing.

/** Why `startupCwd` is not a usable session root. */
class SessionRootInvalidError extends Error {
  constructor({
    startupCwd,
    reason,
    cause,
  }: {
    readonly startupCwd: string;
    readonly reason: string;
    readonly cause?: unknown;
  }) {
    super(`'${startupCwd}' is not a usable session root: ${reason}`, { cause });
    this.name = "SessionRootInvalidError";
  }
}

/** The errors that mean the path does not lead to a directory we can use. */
const unresolvableRootCodes: readonly string[] = [
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EACCES",
  "EPERM",
  "ENAMETOOLONG",
];

/** The real, normalized directory `startupCwd` names (symlinks resolved). */
function resolveSessionRoot({
  startupCwd,
}: {
  readonly startupCwd: string;
}): string {
  try {
    const root = fs.realpathSync(startupCwd);
    // The path can change between the two calls: a failure of either is the
    // same refusal, not an internal error.
    if (!fs.statSync(root).isDirectory())
      throw new SessionRootInvalidError({
        startupCwd,
        reason: "it is not a directory",
      });
    return root;
  } catch (cause) {
    if (isErrnoError(cause) && unresolvableRootCodes.includes(cause.code))
      throw new SessionRootInvalidError({
        startupCwd,
        reason: cause.code,
        cause,
      });
    throw cause;
  }
}

/** Why a parent session's live profile cannot be inherited now. */
export const parentProfileUnavailableReasons = {
  invalid: "has no usable profile",
  notAdopted:
    "has not adopted the profile store's current revision, so the profile it will be under is not known until its next call",
  undefinedProfile: "uses a profile the profile store no longer defines",
} as const;

/** The parent session's live profile cannot be inherited now. */
class ParentProfileUnavailableError extends Error {
  constructor({
    parent,
    reason,
  }: {
    readonly parent: Pick<Session, "sessionId">;
    readonly reason: string;
  }) {
    super(`The parent session ${parent.sessionId} ${reason}`);
    this.name = "ParentProfileUnavailableError";
  }
}

/**
 * The profile `parent`'s engine is under now, which its child inherits
 * (D30). Its engine adopts a store change only when it next refreshes, an
 * asynchronous step registration does not wait for: a parent that has not
 * adopted `snapshot`'s revision, or whose configuration is invalid, has no
 * profile to hand on, and the child is refused rather than given another.
 */
function liveParentProfile({
  parent,
  snapshot,
}: {
  readonly parent: Session;
  readonly snapshot: ProfileConfigSnapshot;
}): string {
  const { engine } = parent.engine;
  const invalid = engine.configurationErrorReason();
  if (invalid !== undefined)
    throw new ParentProfileUnavailableError({
      parent,
      reason: `${parentProfileUnavailableReasons.invalid}: ${invalid}`,
    });
  if (engine.view.profileConfigRevision !== snapshot.sourceRevision)
    throw new ParentProfileUnavailableError({
      parent,
      reason: parentProfileUnavailableReasons.notAdopted,
    });
  const profile = sessionProfile({ session: parent });
  // A guard: the revision check above normally refuses first. An engine
  // that adopted this revision either re-selected a profile it defines or
  // failed on a pinned one it does not (the first check).
  if (!Object.hasOwn(snapshot.config.profiles, profile))
    throw new ParentProfileUnavailableError({
      parent,
      reason: `${parentProfileUnavailableReasons.undefinedProfile}: '${profile}'`,
    });
  return profile;
}

/**
 * Register the process's one session. Its parent is the nearest live session
 * among the process's ancestors (D30). A child inherits the profile its
 * parent is under when the child registers, and keeps it; it gets its
 * parent's posture, or the requested posture where it is stricter (D14). A
 * root session's profile follows the store after registration. `ancestry`
 * is the kernel walk; only a test replaces it.
 */
export function registerSession({
  request,
  connection,
  ancestry = kernelAncestry,
}: {
  readonly request: RequestMessage<"session.register">;
  readonly connection: HandlerConnection;
  readonly ancestry?: Parameters<typeof parentSessionOf>[0]["ancestry"];
}): ResponseMessage<"session.register"> {
  const { store, registry, home, stateRoot } = connection.services;
  const { harness, harnessVersion, startupCwd } = request.params;
  const registrant = connection.peer.identity;
  const existing = registry.sessionOfProcess({ process: registrant });
  if (existing !== undefined)
    return failed({
      request,
      code: "session_already_registered",
      message: `This process already has session ${existing.sessionId}`,
    });
  // `allow` needs proof that no guard-exec launched this session, and the
  // daemon records no guard-exec roots until exec.redeem does (D14).
  const requested = request.params.posture;
  if (requested === "allow")
    return failed({
      request,
      code: "posture_not_permitted",
      message:
        "The allow posture cannot be requested at registration: the daemon has no record of which sessions guard-exec launched",
    });

  let agentDir: string;
  try {
    agentDir = agentDirectoryFor({ harness, home });
  } catch (error) {
    if (!(error instanceof HarnessUnsupportedError)) throw error;
    return failed({
      request,
      code: "harness_unsupported",
      message: error.message,
    });
  }

  let root: string;
  try {
    root = resolveSessionRoot({ startupCwd });
  } catch (error) {
    if (!(error instanceof SessionRootInvalidError)) throw error;
    return failed({
      request,
      code: "session_root_invalid",
      message: error.message,
    });
  }

  const runtimeInputs = parseRuntimeInputs({
    unverifiedInputs: {
      home,
      agentDir,
      sessionRoot: root,
      guardPaths: guardProtectedPaths({ stateRoot }),
      // Deny-only (P-1): the derived agentDir stays the allow-side value.
      reportedAgentDirs:
        request.params.agentDir === undefined ? [] : [request.params.agentDir],
    },
  });
  // The snapshot is built from exactly the source the store verified, so an
  // edit between the check and the load cannot slip in. The session's engine
  // reads the store the same way, in this tick, and on every refresh.
  let snapshot: ProfileConfigSnapshot;
  try {
    const { source } = store.verifiedSource();
    snapshot = loadProfileConfigSnapshot({
      runtimeInputs,
      configPath: guardLayoutFor({ stateRoot }).profilesFile,
      runtime: { readSource: () => source },
      lintConflicts: false,
    });
  } catch (error) {
    if (error instanceof GuardStoreFailedError)
      return failed({
        request,
        code: "store_unavailable",
        message: `${error.code}: ${error.detail}`,
      });
    if (error instanceof ProfileConfigLoadError)
      return failed({
        request,
        code: "store_unavailable",
        message: `The profile store's source cannot be loaded: ${error.message}`,
      });
    throw error;
  }

  let parent: ReturnType<typeof parentSessionOf>;
  try {
    parent = parentSessionOf({ process: registrant, registry, ancestry });
  } catch (error) {
    if (!(error instanceof LineageUnavailableError)) throw error;
    return failed({
      request,
      code: "lineage_unavailable",
      message: error.message,
    });
  }
  // A child inherits the profile its parent is under now, not the one it
  // registered with: a root follows the store. Falling back to another
  // profile would hand the child a different policy than its parent's.
  let inherited: string | undefined;
  try {
    inherited =
      parent === undefined
        ? undefined
        : liveParentProfile({ parent, snapshot });
  } catch (error) {
    if (!(error instanceof ParentProfileUnavailableError)) throw error;
    return failed({
      request,
      code: "store_unavailable",
      message: error.message,
    });
  }
  const profile =
    inherited ??
    matchDirectoryGlobs({
      cwd: root,
      declarations: snapshot.directoryGlobDeclarations,
      home,
    })?.profile ??
    snapshot.config.defaultProfile;
  const state = {
    // Without a request the child inherits; with one it never loosens.
    posture:
      requested === undefined
        ? (parent?.posture ?? null)
        : stricterPosture({
            a: parent?.posture ?? null,
            b: requested === postureOff ? null : requested,
          }),
  };
  const sessionId = randomUUID();
  const unreported = {
    sessionId,
    root,
    parentSessionId: parent?.sessionId ?? null,
    ancestorSessionIds:
      parent === undefined
        ? []
        : [parent.sessionId, ...parent.ancestorSessionIds],
    harness,
    harnessVersion,
    ...state,
    postureRevision: initialPostureRevision,
    runtimeInputs,
    peer: connection.peer,
    calls: createCallTable(),
    engine: startSessionEngine({
      runtimeInputs,
      profile,
      posture: state.posture,
      pinnedProfile: inherited,
      stateRoot,
      store,
    }),
  };
  // An approver's snapshot holds every session's view within this allowance
  // (D29): a longer one (a long realpath, control or non-ASCII characters
  // escaped in JSON) could push the snapshot past the frame cap. The longest
  // profile name the store can hold is reserved, since a root's profile
  // follows the store.
  // The view is read once, in this tick: the record, the event and the
  // answer agree.
  const view = sessionView({ session: unreported });
  const viewBytes = reservedSessionViewBytes({ view });
  if (viewBytes > sessionViewAllowanceBytes) {
    unreported.engine.dispose();
    return failed({
      request,
      code: "session_root_invalid",
      message: `The session's view may take ${viewBytes} bytes in an approver's snapshot, with the longest profile name; each session is allowed ${sessionViewAllowanceBytes}`,
    });
  }
  // The registration answer is the owner's first report of its state.
  const session: Session = {
    ...unreported,
    reportedState: stateOfView({ view }),
    sendToOwner: connection.sendEvent,
  };
  // Before the session exists: if the record cannot be written, no session
  // is created and the handler's failure is `internal_error`. The engine
  // has made nothing to clean up yet: its scratch directory is made on use.
  connection.services.audit.append({
    event: {
      kind: "session.registered",
      sessionId: session.sessionId,
      root,
      parentSessionId: session.parentSessionId,
      harness,
      harnessVersion,
      profile: view.profile,
      posture: state.posture,
    },
  });
  registry.add({ owner: connection, session });
  connection.services.approvers.broadcast({
    message: {
      type: "event",
      event: "session.added",
      data: { session: view },
    },
  });
  return succeeded({
    request,
    result: {
      sessionId: session.sessionId,
      root,
      parentSessionId: session.parentSessionId,
      profile: view.profile,
      ...state,
      revisions: view.revisions,
    },
  });
}
