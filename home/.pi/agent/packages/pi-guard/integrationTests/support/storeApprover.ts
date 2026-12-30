import { parseOrThrow } from "../../modules/policyHelpers";
import {
  protocolMethods,
  type MethodParams,
  type MethodResult,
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
  | RequestMessage<"store.import">
  | RequestMessage<"store.restore">;

/** Reused: each request here is answered before the next is sent. */
const requestId = 1;

export function reviewRequest(
  params: MethodParams<"store.review">,
): RequestMessage<"store.review"> {
  return { ...requestMessage({ method: "store.review", requestId }), params };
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
  readonly change: MethodParams<"store.review">["change"];
}): Promise<StoreReview> {
  const answer = await ask({ approver, message: reviewRequest({ change }) });
  return parseOrThrow({
    unverifiedData:
      answer.type === "response" && answer.ok ? answer.result : answer,
    schema: protocolMethods["store.review"].result,
    message: `a store.review result: ${JSON.stringify(answer).slice(0, 2000)}`,
  });
}
