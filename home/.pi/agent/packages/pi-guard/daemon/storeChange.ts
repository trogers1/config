import { ProfileSourceReplacedError } from "../modules/core.lib";
import {
  type MethodErrorCode,
  type MethodParams,
  type MethodResult,
  type ResponseMessage,
} from "../modules/protocol.lib";
import { sameState } from "./guardStore";
import {
  GuardStoreRecoveryUnrecordedError,
  GuardStoreSourceMovedError,
  GuardStoreStateChangedError,
} from "./guardStoreErrors";
import {
  failed,
  succeeded,
  type HandlerConnection,
  type HandlerInput,
} from "./handler";
import { errorDetail, logLifecycle } from "./log";
import { type HeldReview } from "./reviewSlot";
import { UnsafeDirectoryError } from "./runDirectory";
import {
  backupRefusal,
  sourceRefusal,
  storeErrorText,
  storeRuntimeInputs,
} from "./storeReview";
import { provesUserPresence } from "./userPresence";

// `store.import`, `store.restore` and `profile.commit`: commit the change this
// connection reviewed. The store checks again, in the tick it writes, that it
// is still as reviewed. Approvers hear of the new state from the store's own
// report (`store.changed`), after a failed write too.

/** The lifecycle code logged when a store change fails part way. */
const storeChangeFailedCode = "store_change_failed";

const notInstalled =
  "The change was not installed: the daemon failed to write or record it";
const unrecorded =
  "The new source may be on disk, but the daemon could not finish recording it. Calls are denied while the store shows as failed";

/** What a change that failed part way answers; why is only logged. */
export const storeChangeMessages = {
  notInstalled,
  /** An unreadable source was set aside and put back: its pin has moved. */
  notInstalledReviewAgain: `${notInstalled}. The source it would replace was moved while trying, so review the change again`,
  unrecorded: `${unrecorded}: if it does, import or restore again`,
  /** A restore made the source it replaced the backup. */
  unrecordedRestore: `${unrecorded}: if it does, import the source you want. The backup is now the source this replaced, so restoring again would reinstall that one`,
  /** The audit log takes no more records, so nothing but a restart helps. */
  recoveryUnrecorded:
    "The new source is installed, but the daemon could not record that the store recovered: calls are denied until the daemon is restarted",
} as const;

type CommitParams = MethodParams<"store.import">;

/** The codes only a restore answers with. */
type RestoreOnlyCode = Exclude<
  MethodErrorCode<"store.restore">,
  MethodErrorCode<"store.import">
>;

/** Why a commit was not done; `Code` is what one method adds. */
type CommitRefusal<Code extends RestoreOnlyCode> = {
  readonly code: MethodErrorCode<"store.import"> | Code;
  readonly message: string;
};
type CommitOutcome<Code extends RestoreOnlyCode = never> =
  | { readonly ok: true; readonly result: MethodResult<"store.import"> }
  | ({ readonly ok: false } & CommitRefusal<Code>);

/** What a method answers when what it installs cannot be; else `undefined`. */
type RefusalOf<Code extends RestoreOnlyCode> = ({
  error,
}: {
  readonly error: unknown;
}) => CommitRefusal<Code> | undefined;

/** Log why a change failed: its answer does not say. */
function logFailedChange({ error }: { readonly error: unknown }): void {
  logLifecycle({
    code: storeChangeFailedCode,
    detail: errorDetail({ error }),
  });
}

/** What to do next about a change whose source may be on disk. */
function unrecordedMessage({
  error,
  review: {
    change,
    reviewed: { replaces },
  },
}: {
  readonly error: ProfileSourceReplacedError;
  readonly review: HeldReview;
}): string {
  if (error instanceof GuardStoreRecoveryUnrecordedError)
    return storeChangeMessages.recoveryUnrecorded;
  // Restoring the source already there leaves the backup as it was.
  return change.kind === "restore" &&
    replaces.kind === "readable" &&
    replaces.revision !== change.backupRevision
    ? storeChangeMessages.unrecordedRestore
    : storeChangeMessages.unrecorded;
}

/**
 * The outcome of a store replacement that threw. It is answered, never
 * rethrown: a throw would end the connection, and the review with it, over a
 * failure (a full disk) the approver can retry.
 */
function failedCommit<Code extends RestoreOnlyCode>({
  error,
  connection,
  review,
  refusalOf,
}: {
  readonly error: unknown;
  readonly connection: HandlerConnection;
  readonly review: HeldReview;
  readonly refusalOf: RefusalOf<Code>;
}): CommitOutcome<Code> {
  if (error instanceof ProfileSourceReplacedError) {
    // The store is no longer as reviewed, whichever source is on disk.
    connection.review.drop();
    logFailedChange({ error });
    return {
      ok: false,
      code: "store_change_unrecorded",
      message: unrecordedMessage({ error, review }),
    };
  }
  if (error instanceof GuardStoreSourceMovedError) {
    connection.review.drop();
    logFailedChange({ error });
    return {
      ok: false,
      code: "internal_error",
      message: storeChangeMessages.notInstalledReviewAgain,
    };
  }
  if (error instanceof GuardStoreStateChangedError)
    return {
      ok: false,
      code: "stale_review",
      message: storeErrorText({ error }),
    };
  const refusal = refusalOf({ error });
  if (refusal !== undefined) return { ok: false, ...refusal };
  logFailedChange({ error });
  return {
    ok: false,
    code: "internal_error",
    // Guard never repairs a directory, so the text says which one to fix.
    message:
      error instanceof UnsafeDirectoryError
        ? storeErrorText({ error })
        : storeChangeMessages.notInstalled,
  };
}

function unknownReview({
  kind,
  reviewId,
}: {
  readonly kind: HeldReview["change"]["kind"];
  readonly reviewId: string;
}): CommitOutcome {
  return {
    ok: false,
    code: "unknown_review",
    message: `This connection holds no ${kind} review ${reviewId}`,
  };
}

/**
 * Check a commit against the held review it names, then install the change.
 * A refusal that wrote nothing keeps the review.
 */
function commitReviewed<Code extends RestoreOnlyCode>({
  params: { expectedState, attestation },
  connection,
  review,
  install,
  refusalOf,
}: {
  readonly params: Pick<CommitParams, "expectedState" | "attestation">;
  readonly connection: HandlerConnection;
  readonly review: HeldReview;
  readonly install: () => MethodResult<"store.import">;
  readonly refusalOf: RefusalOf<Code>;
}): CommitOutcome<Code> {
  if (!provesUserPresence({ attestation }))
    return {
      ok: false,
      code: "attestation_invalid",
      message: "A store change needs proof that the user is present",
    };
  if (!sameState({ expected: expectedState, actual: review.reviewed.state }))
    return {
      ok: false,
      code: "stale_review",
      message: "The change was not reviewed against the state this expects",
    };
  let result: MethodResult<"store.import">;
  try {
    result = install();
  } catch (error) {
    return failedCommit({ error, connection, review, refusalOf });
  }
  connection.review.drop();
  return { ok: true, result };
}

/** Answer `store.import`: install exactly what was reviewed. */
export function handleStoreImport({
  request,
  connection,
}: HandlerInput<"store.import">): ResponseMessage<"store.import"> {
  const { services } = connection;
  const { reviewId, attestation } = request.params;
  const review = connection.review.find({ reviewId });
  const change = review?.change;
  const outcome =
    review === undefined || change?.kind !== "import"
      ? unknownReview({ kind: "import", reviewId })
      : commitReviewed<never>({
          params: request.params,
          connection,
          review,
          refusalOf: sourceRefusal,
          install: () =>
            services.store.replaceFromImport({
              source: change.source,
              prompts: change.prompts,
              runtimeInputs: storeRuntimeInputs({ services }),
              reviewed: review.reviewed,
              attestation,
            }),
        });
  return outcome.ok
    ? succeeded({ request, result: outcome.result })
    : failed({ request, code: outcome.code, message: outcome.message });
}

/** Answer `profile.commit`: install what the reviewed draft made. */
export function handleProfileCommit({
  request,
  connection,
}: HandlerInput<"profile.commit">): ResponseMessage<"profile.commit"> {
  const { services } = connection;
  const { reviewId, attestation } = request.params;
  const review = connection.review.find({ reviewId });
  const change = review?.change;
  const outcome =
    review === undefined || change?.kind !== "draft"
      ? unknownReview({ kind: "draft", reviewId })
      : commitReviewed<never>({
          params: request.params,
          connection,
          review,
          refusalOf: sourceRefusal,
          install: () =>
            services.store.replaceFromDraft({
              source: change.source,
              prompts: change.prompts,
              missing: change.missing,
              profile: change.profile,
              runtimeInputs: storeRuntimeInputs({ services }),
              reviewed: review.reviewed,
              attestation,
            }),
        });
  return outcome.ok
    ? succeeded({ request, result: outcome.result })
    : failed({ request, code: outcome.code, message: outcome.message });
}

/** Answer `store.restore`: install the backup that was reviewed. */
export function handleStoreRestore({
  request,
  connection,
}: HandlerInput<"store.restore">): ResponseMessage<"store.restore"> {
  const { services } = connection;
  const { reviewId, attestation, expectedBackupRevision } = request.params;
  const review = connection.review.find({ reviewId });
  const change = review?.change;
  if (
    change?.kind === "restore" &&
    change.backupRevision !== expectedBackupRevision
  )
    return failed({
      request,
      code: "stale_review",
      message: "The backup this expects is not the one that was reviewed",
    });
  const outcome =
    review === undefined || change?.kind !== "restore"
      ? unknownReview({ kind: "restore", reviewId })
      : commitReviewed<RestoreOnlyCode>({
          params: request.params,
          connection,
          review,
          refusalOf: ({ error }) =>
            backupRefusal({ error }) ?? sourceRefusal({ error }),
          install: () =>
            services.store.restoreBackup({
              expectedBackupRevision,
              expectedBackupPrompts: change.backupPrompts,
              runtimeInputs: storeRuntimeInputs({ services }),
              reviewed: review.reviewed,
              attestation,
            }),
        });
  return outcome.ok
    ? succeeded({ request, result: outcome.result })
    : failed({ request, code: outcome.code, message: outcome.message });
}
