import { type MethodParams, type MethodResult } from "../modules/protocol.lib";
import { type ReviewedStore } from "./guardStore";

/**
 * What a review will install. An import keeps the source it was given, so the
 * commit installs exactly what was reviewed; a restore names the backup's
 * revision, which the store checks again when it reads the backup.
 */
type ReviewedChange =
  | Extract<MethodParams<"store.review">["change"], { kind: "import" }>
  | { readonly kind: "restore"; readonly backupRevision: string };

/** A review an approver was given and may commit. */
export type HeldReview = {
  readonly reviewId: string;
  readonly change: ReviewedChange;
  readonly reviewed: ReviewedStore;
  /** Each changed profile in full, as `store.reviewProfile` answers it. */
  readonly profiles: ReadonlyMap<string, MethodResult<"store.reviewProfile">>;
};

/**
 * The one review a connection holds, in memory only. It belongs to the
 * connection's own object, so no other connection can name it.
 */
export type ReviewSlot = {
  /** The held review, if it is the one with this id. */
  readonly find: ({
    reviewId,
  }: Pick<HeldReview, "reviewId">) => HeldReview | undefined;
  /** Hold a review in place of the last. */
  readonly hold: ({ review }: { readonly review: HeldReview }) => void;
  readonly drop: () => void;
};

export function createReviewSlot(): ReviewSlot {
  let held: HeldReview | undefined;
  return {
    find: ({ reviewId }) => (held?.reviewId === reviewId ? held : undefined),
    hold: ({ review }) => {
      held = review;
    },
    drop: () => {
      held = undefined;
    },
  };
}
