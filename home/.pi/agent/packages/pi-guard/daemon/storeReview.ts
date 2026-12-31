import { randomUUID } from "node:crypto";
import {
  ProfileConfigLoadError,
  parseRuntimeInputs,
  profileSourceDiff,
  type ProfileConfigSnapshot,
  type ProfileSourceDiff,
  type RuntimeInputs,
} from "../modules/core.lib";
import { guardProtectedPaths } from "../modules/guardLayout";
import {
  type MethodParams,
  type MethodResult,
  type ResponseMessage,
} from "../modules/protocol.lib";
import { type GuardStore } from "./guardStore";
import { replacedSource } from "./storeFiles";
import {
  GuardStoreBackupMissingError,
  GuardStoreBackupUnsafeError,
  GuardStorePromptMissingError,
  GuardStorePromptRefusedError,
  GuardStoreSourceNotWellFormedError,
  GuardStoreSourceTooLargeError,
} from "./guardStoreErrors";
import {
  failed,
  succeeded,
  type DaemonServices,
  type HandlerInput,
} from "./handler";
import { agentDirectoryFor } from "./harnesses";
import { DraftRefusedError, draftedSource } from "./profileDraft";
import {
  maxStoreErrorTextLength,
  promptReviewBytes,
  reviewResponseBytes,
} from "./limits";
import {
  assertPromptContents,
  declaredPromptFiles,
  diffPrompts,
  draftPromptContents,
  type PromptContent,
  type PromptDiff,
  type StoredPrompt,
} from "./promptStore";
import { type HeldReview } from "./reviewSlot";
import { UnsafeDirectoryError } from "./runDirectory";
import { profilesUnderSnapshot } from "./sessions";

// `store.review`, `store.reviewProfile` and `store.reviewPrompt`: what an
// import, a restore or a draft would change, computed here from the sources and
// prompt files themselves, never taken from the approver's client or from text
// in the source. The review is held on the connection, and the commit
// (`storeChange.ts`) installs exactly what it saw.

type Review = MethodResult<"store.review">;
type ProfileChange = MethodResult<"store.reviewProfile">;
type SourceChange = ProfileSourceDiff["profiles"][number];

/**
 * The runtime inputs a store change is loaded for: a Pi session's at the
 * daemon's home. No session's own inputs are used, so a session's reported
 * agent directory cannot affect a review.
 */
export function storeRuntimeInputs({
  services: { home, stateRoot },
}: {
  readonly services: Pick<DaemonServices, "home" | "stateRoot">;
}): RuntimeInputs {
  return parseRuntimeInputs({
    unverifiedInputs: {
      home,
      agentDir: agentDirectoryFor({ harness: "pi", home }),
      sessionRoot: home,
      guardPaths: guardProtectedPaths({ stateRoot }),
      reportedAgentDirs: [],
    },
  });
}

/** An error's text, cut to what an answer may carry. */
export function storeErrorText({ error }: { readonly error: Error }): string {
  return error.message.length > maxStoreErrorTextLength
    ? `${error.message.slice(0, maxStoreErrorTextLength)}...`
    : error.message;
}

/** The answer to a source that cannot be installed, if `error` is one. */
export function sourceRefusal({ error }: { readonly error: unknown }) {
  return error instanceof GuardStoreSourceNotWellFormedError ||
    error instanceof GuardStoreSourceTooLargeError ||
    error instanceof ProfileConfigLoadError
    ? ({
        code: "source_refused",
        message: storeErrorText({ error }),
      } as const)
    : undefined;
}

/** The answer to a change's prompt files, if `error` refuses them. */
function promptRefusal({ error }: { readonly error: unknown }) {
  if (
    !(error instanceof GuardStorePromptMissingError) &&
    !(error instanceof GuardStorePromptRefusedError)
  )
    return undefined;
  return {
    code:
      error instanceof GuardStorePromptMissingError
        ? "prompt_missing"
        : "prompt_refused",
    message: storeErrorText({ error }),
  } as const;
}

/** The answer to a draft that cannot be installed, if `error` is one. */
function draftRefusal({ error }: { readonly error: unknown }) {
  return error instanceof DraftRefusedError
    ? { code: error.code, message: storeErrorText({ error }) }
    : undefined;
}

/** The answer to a backup that cannot be read, if `error` is one. */
export function backupRefusal({ error }: { readonly error: unknown }) {
  return error instanceof GuardStoreBackupMissingError ||
    error instanceof GuardStoreBackupUnsafeError
    ? ({
        code: "backup_unavailable",
        message: storeErrorText({ error }),
      } as const)
    : undefined;
}

/**
 * What makes a review too large to show, if anything does. The detail of each
 * profile and prompt file is an answer of its own, so it counts here: a
 * change that cannot be shown in full must not be committable.
 */
function overBudget({
  result,
  profiles,
  prompts,
}: {
  readonly result: Review;
  readonly profiles: readonly ProfileChange[];
  readonly prompts: readonly PromptDiff[];
}): string | undefined {
  const parts = [
    { part: "The review", value: result, maxBytes: reviewResponseBytes },
    ...profiles.map((value) => ({
      part: `The change to profile '${value.profile}'`,
      value,
      maxBytes: reviewResponseBytes,
    })),
    ...prompts.map((value) => ({
      part: `The prompt file '${value.declaredPath}', before and after,`,
      value,
      maxBytes: promptReviewBytes,
    })),
  ];
  for (const { part, value, maxBytes } of parts) {
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes > maxBytes)
      return `${part} is ${bytes} bytes, over the ${maxBytes} it may take`;
  }
  return undefined;
}

/** The backup's revision, or `null` when there is none that can be read. */
function backupRevision({
  store,
}: {
  readonly store: GuardStore;
}): string | null {
  try {
    return store.backup().revision;
  } catch (error) {
    if (backupRefusal({ error }) === undefined) throw error;
    return null;
  }
}

/** The source a change installs, loaded, and what the commit is held to. */
function changeToReview({
  change,
  reviewed,
  before,
  store,
  runtimeInputs,
}: {
  readonly change: MethodParams<"store.review">["change"];
  readonly reviewed: ReturnType<GuardStore["reviewed"]>;
  readonly before: ProfileConfigSnapshot | undefined;
  readonly store: GuardStore;
  readonly runtimeInputs: RuntimeInputs;
}): {
  readonly after: ProfileConfigSnapshot;
  readonly prompts: readonly (PromptContent | StoredPrompt)[];
  readonly held: HeldReview["change"];
  readonly backupRevision: string | null;
} {
  switch (change.kind) {
    case "import": {
      const { source, prompts } = change;
      const after = store.loadCandidate({ source, runtimeInputs });
      assertPromptContents({ snapshot: after, prompts, missing: [] });
      return {
        after,
        prompts,
        held: change,
        backupRevision: backupRevision({ store }),
      };
    }
    case "draft": {
      const { draft } = change;
      const source = draftedSource({
        draft,
        source: reviewed.source,
        baseline: before,
        store,
        runtimeInputs,
      });
      const after = store.loadCandidate({ source, runtimeInputs });
      const installed = draftPromptContents({
        snapshot: after,
        profile: draft.name,
        given: change.prompts,
        stored: reviewed.prompts,
      });
      return {
        after,
        prompts: installed.prompts,
        held: { kind: "draft", source, profile: draft.name, ...installed },
        backupRevision: backupRevision({ store }),
      };
    }
    case "restore": {
      const { source, revision, prompts } = store.backup();
      return {
        after: store.loadCandidate({ source, runtimeInputs }),
        prompts,
        held: {
          kind: "restore",
          backupRevision: revision,
          backupPrompts: prompts,
        },
        backupRevision: revision,
      };
    }
  }
}

/**
 * The source to compare a change with: the store's own, when it is usable.
 * A failed store has none to trust. A usable one whose source no longer loads
 * (a newer Guard refuses it) has none either: every session is blocked under
 * it, and a review must still be possible, since a change is the way out.
 */
function loadBaseline({
  reviewed: { state, source },
  store,
  runtimeInputs,
}: {
  readonly reviewed: ReturnType<GuardStore["reviewed"]>;
  readonly store: GuardStore;
  readonly runtimeInputs: RuntimeInputs;
}): ProfileConfigSnapshot | undefined {
  if (state.status !== "usable") return undefined;
  try {
    return store.loadSource({ source, runtimeInputs });
  } catch (error) {
    if (!(error instanceof ProfileConfigLoadError)) throw error;
    return undefined;
  }
}

/** A changed profile in full, as the wire carries it. */
function profileChange({
  change: { profile, change, inheritedOnly, rules, fields },
}: {
  readonly change: SourceChange;
}): ProfileChange {
  return {
    profile,
    change,
    inheritedOnly,
    rules: rules.map(({ section, added, removed, reordered }) => ({
      section,
      added: [...added],
      removed: [...removed],
      reordered: reordered ?? false,
    })),
    fields: fields.map(({ field, before, after }) => ({
      field,
      before: before ?? null,
      after: after ?? null,
    })),
  };
}

type ChangedRule = ProfileChange["rules"][number]["added"][number];

function unsandboxedCount({
  rules,
}: {
  readonly rules: readonly ChangedRule[];
}): number {
  return rules.filter(({ rule }) => "sandbox" in rule && rule.sandbox === "off")
    .length;
}

/** Whether a profile runs Bash in a sandbox; `null` where it is absent. */
function isSandboxed({
  profile,
  snapshot,
}: {
  readonly profile: string;
  readonly snapshot: ProfileConfigSnapshot | undefined;
}): boolean | null {
  if (
    snapshot === undefined ||
    !Object.hasOwn(snapshot.config.profiles, profile)
  )
    return null;
  return typeof snapshot.config.profiles[profile]?.policy.sandbox === "object";
}

function profileSummary({
  change: { profile, change, inheritedOnly, rules, fields },
  before,
  after,
}: {
  readonly change: ProfileChange;
  readonly before: ProfileConfigSnapshot | undefined;
  readonly after: ProfileConfigSnapshot;
}): Review["profiles"][number] {
  const added = rules.flatMap((section) => section.added);
  const removed = rules.flatMap((section) => section.removed);
  return {
    profile,
    change,
    inheritedOnly,
    addedRules: added.length,
    removedRules: removed.length,
    reorderedSections: rules.filter(({ reordered }) => reordered).length,
    unsandboxedRules: {
      added: unsandboxedCount({ rules: added }),
      removed: unsandboxedCount({ rules: removed }),
    },
    sandboxed: {
      before: isSandboxed({ profile, snapshot: before }),
      after: isSandboxed({ profile, snapshot: after }),
    },
    changedFields: fields.map(({ field }) => field),
  };
}

function promptChange({
  before,
  after,
}: PromptDiff): Review["prompts"][number]["change"] {
  if (before === after) return "unchanged";
  if (before === null) return "added";
  return after === null ? "removed" : "changed";
}

function globDeclarations({
  declarations,
}: {
  readonly declarations: ProfileConfigSnapshot["directoryGlobDeclarations"];
}) {
  return declarations.map(([profile, directoryGlobs]) => ({
    profile,
    directoryGlobs: [...directoryGlobs],
  }));
}

/** Answer `store.review`, holding the review on the connection. */
export function handleStoreReview({
  request,
  connection,
}: HandlerInput<"store.review">): ResponseMessage<"store.review"> {
  const { services } = connection;
  const { store } = services;
  // First, so a refused review leaves nothing of the last one to commit.
  connection.review.drop();
  const runtimeInputs = storeRuntimeInputs({ services });
  let reviewed: ReturnType<GuardStore["reviewed"]>;
  let before: ProfileConfigSnapshot | undefined;
  let change: ReturnType<typeof changeToReview>;
  try {
    reviewed = store.reviewed();
    before = loadBaseline({ reviewed, store, runtimeInputs });
    change = changeToReview({
      change: request.params.change,
      reviewed,
      before,
      store,
      runtimeInputs,
    });
  } catch (error) {
    // Nothing the approver sent is wrong, and no store code fits: Guard never
    // repairs a directory, so the text says which one to fix by hand.
    const refusal =
      error instanceof UnsafeDirectoryError
        ? ({
            code: "internal_error",
            message: storeErrorText({ error }),
          } as const)
        : (sourceRefusal({ error }) ??
          promptRefusal({ error }) ??
          draftRefusal({ error }) ??
          backupRefusal({ error }));
    if (refusal === undefined) throw error;
    return failed({ request, ...refusal });
  }
  const { after } = change;
  const diff = profileSourceDiff({ before, after });
  const profiles = diff.profiles.map((each) => profileChange({ change: each }));
  const profileBefore =
    before === undefined
      ? undefined
      : profilesUnderSnapshot({ snapshot: before });
  const profileAfter = profilesUnderSnapshot({ snapshot: after });
  const { state, replaces, prompts: promptsBefore } = reviewed;
  const promptFiles = declaredPromptFiles({ snapshot: after });
  const prompts = diffPrompts({
    // Without a baseline nothing is served, so nothing is there before.
    before: before === undefined ? [] : promptsBefore,
    after: change.prompts,
    snapshot: after,
  });
  const reviewId = randomUUID();
  const result: Review = {
    reviewId,
    state,
    candidateRevision: after.sourceRevision,
    backupRevision: change.backupRevision,
    replaces: replacedSource({ pinned: replaces }),
    baseline: before === undefined ? "none" : "current",
    defaultProfile: {
      before: diff.defaultProfile.before ?? null,
      after: diff.defaultProfile.after,
    },
    directoryGlobs:
      diff.directoryGlobs === undefined
        ? null
        : {
            before: globDeclarations({
              declarations: diff.directoryGlobs.before,
            }),
            after: globDeclarations({
              declarations: diff.directoryGlobs.after,
            }),
          },
    profiles: profiles.map((each) =>
      profileSummary({ change: each, before, after }),
    ),
    prompts: prompts.map((prompt) => ({
      declaredPath: prompt.declaredPath,
      change: promptChange(prompt),
      missing:
        prompt.after === null &&
        promptFiles.some(
          ({ declaredPath }) => declaredPath === prompt.declaredPath,
        ),
    })),
    promptFiles,
    sessions: services.registry.list().map((session) => ({
      sessionId: session.sessionId,
      before: profileBefore?.({ session }) ?? null,
      after: profileAfter({ session }) ?? null,
    })),
    pendingAsks: services.asks.pending().length,
  };
  // A review the approver cannot be given cannot be committed.
  const tooLarge = overBudget({ result, profiles, prompts });
  if (tooLarge !== undefined)
    return failed({ request, code: "review_too_large", message: tooLarge });
  connection.review.hold({
    review: {
      reviewId,
      change: change.held,
      reviewed: { state, replaces, prompts: promptsBefore },
      profiles: new Map(profiles.map((each) => [each.profile, each])),
      prompts: new Map(prompts.map((each) => [each.declaredPath, each])),
    },
  });
  return succeeded({ request, result });
}

/** Answer `store.reviewProfile` from the held review, which fits its budget. */
export function handleStoreReviewProfile({
  request,
  connection,
}: HandlerInput<"store.reviewProfile">): ResponseMessage<"store.reviewProfile"> {
  const { reviewId, profile } = request.params;
  const review = connection.review.find({ reviewId });
  const change = review?.profiles.get(profile);
  if (change === undefined)
    return failed({
      request,
      code: "unknown_review",
      message:
        review === undefined
          ? `This connection holds no review ${reviewId}`
          : `Review ${reviewId} lists no change to profile '${profile}'`,
    });
  return succeeded({ request, result: change });
}

/** Answer `store.reviewPrompt` from the held review, which fits its budget. */
export function handleStoreReviewPrompt({
  request,
  connection,
}: HandlerInput<"store.reviewPrompt">): ResponseMessage<"store.reviewPrompt"> {
  const { reviewId, declaredPath } = request.params;
  const review = connection.review.find({ reviewId });
  const prompt = review?.prompts.get(declaredPath);
  if (prompt === undefined)
    return failed({
      request,
      code: "unknown_review",
      message:
        review === undefined
          ? `This connection holds no review ${reviewId}`
          : `Review ${reviewId} lists no such prompt file`,
    });
  return succeeded({ request, result: prompt });
}
