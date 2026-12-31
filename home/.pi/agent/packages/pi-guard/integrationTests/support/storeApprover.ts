import { parseOrThrow } from "../../modules/policyHelpers";
import {
  protocolMethods,
  type MethodParams,
  type MethodResult,
  type ProtocolErrorCode,
  type RequestMessage,
} from "../../modules/protocol.lib";
import { request, type DaemonClient } from "./daemonClient";
import { requestMessage } from "./protocolSamples";
import { attestation } from "./storeReplacement";

// An approver that reviews a change to the profile store and commits it, over
// the wire or as the requests alone for a handler called in this process.

type StoreReview = MethodResult<"store.review">;
type StoreRequest =
  | RequestMessage<"store.review">
  | RequestMessage<"store.reviewProfile">
  | RequestMessage<"store.reviewPrompt">
  | RequestMessage<"store.import">
  | RequestMessage<"store.restore">
  | RequestMessage<"profile.openDraft">
  | RequestMessage<"profile.commit">;

/** Reused: each request here is answered before the next is sent. */
const requestId = 1;

type WireChange = MethodParams<"store.review">["change"];
type WireImport = Extract<WireChange, { readonly kind: "import" }>;
/** A change to review; an import declares no prompt file unless it says so. */
type ChangeToReview =
  | Exclude<WireChange, WireImport>
  | (Omit<WireImport, "prompts"> & Partial<Pick<WireImport, "prompts">>);

export function reviewRequest({
  change,
}: {
  readonly change: ChangeToReview;
}): RequestMessage<"store.review"> {
  return {
    ...requestMessage({ method: "store.review", requestId }),
    params: {
      change: change.kind === "import" ? { prompts: [], ...change } : change,
    },
  };
}

export function reviewPromptRequest(
  params: MethodParams<"store.reviewPrompt">,
): RequestMessage<"store.reviewPrompt"> {
  return {
    ...requestMessage({ method: "store.reviewPrompt", requestId }),
    params,
  };
}

export function reviewProfileRequest(
  params: MethodParams<"store.reviewProfile">,
): RequestMessage<"store.reviewProfile"> {
  return {
    ...requestMessage({ method: "store.reviewProfile", requestId }),
    params,
  };
}

/** Commit an import as `review` showed it. */
export function importRequest({
  review: { reviewId, state },
}: {
  readonly review: Pick<StoreReview, "reviewId" | "state">;
}): RequestMessage<"store.import"> {
  return {
    ...requestMessage({ method: "store.import", requestId }),
    params: { reviewId, expectedState: state, attestation },
  };
}

export function openDraftRequest(
  params: MethodParams<"profile.openDraft">,
): RequestMessage<"profile.openDraft"> {
  return {
    ...requestMessage({ method: "profile.openDraft", requestId }),
    params,
  };
}

/** Commit a draft as `review` showed it. */
export function commitRequest({
  review: { reviewId, state },
}: {
  readonly review: Pick<StoreReview, "reviewId" | "state">;
}): RequestMessage<"profile.commit"> {
  return {
    ...requestMessage({ method: "profile.commit", requestId }),
    params: { reviewId, expectedState: state, attestation },
  };
}

/** Commit a restore as `review` showed it. */
export function restoreRequest({
  review: { reviewId, state, backupRevision },
}: {
  readonly review: Pick<StoreReview, "reviewId" | "state" | "backupRevision">;
}): RequestMessage<"store.restore"> {
  if (backupRevision === null) throw new Error("The review showed no backup");
  return {
    ...requestMessage({ method: "store.restore", requestId }),
    params: {
      reviewId,
      expectedState: state,
      expectedBackupRevision: backupRevision,
      attestation,
    },
  };
}

/** What a refused store request is answered with, to match an answer to. */
export const refusedWith = ({
  code,
}: {
  readonly code: ProtocolErrorCode;
}) => ({
  type: "response",
  ok: false,
  error: { code },
});

/** Send a store request and read its answer; earlier events stay queued. */
export function ask({
  approver,
  message,
}: {
  readonly approver: DaemonClient;
  readonly message: StoreRequest;
}) {
  return request({ client: approver, role: "approver", message });
}

/** Review a change that is expected to be reviewable. */
export async function review({
  approver,
  change,
}: {
  readonly approver: DaemonClient;
  readonly change: ChangeToReview;
}): Promise<StoreReview> {
  const answer = await ask({ approver, message: reviewRequest({ change }) });
  return parseOrThrow({
    unverifiedData:
      answer.type === "response" && answer.ok ? answer.result : answer,
    schema: protocolMethods["store.review"].result,
    message: `a store.review result: ${JSON.stringify(answer).slice(0, 2000)}`,
  });
}
