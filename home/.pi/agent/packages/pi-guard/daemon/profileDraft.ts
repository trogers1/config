import {
  createProfileAuthoringDraft,
  createProfileEditDraft,
  profileDefinitionEntries,
  ProfileAuthoringValidationError,
  ProfileConfigLoadError,
  profileResolutionLimits,
  type ProfileAuthoringDraft,
  type ProfileConfigSnapshot,
  type RuntimeInputs,
} from "../modules/core.lib";
import {
  type MethodErrorCode,
  type MethodParams,
} from "../modules/protocol.lib";
import { type GuardStore } from "./guardStore";
import { reviewResponseBytes } from "./limits";

// Drafts of profiles: opening one, and the source one makes. The daemon keeps
// no draft: a client edits its own copy and sends it whole to `store.review`,
// as untrusted as any other request.

const { profileEntries } = profileResolutionLimits;

/** Why a draft cannot be opened or reviewed, as the code it is answered with. */
export class DraftRefusedError extends Error {
  readonly code: Extract<
    MethodErrorCode<"store.review">,
    | "store_unavailable"
    | "draft_refused"
    | "unknown_profile"
    | "profile_not_editable"
  >;

  constructor({
    code,
    message,
    cause,
  }: {
    readonly code: DraftRefusedError["code"];
    readonly message: string;
    readonly cause?: unknown;
  }) {
    super(message, { cause });
    this.name = "DraftRefusedError";
    this.code = code;
  }
}

/** No profile can be authored in a store that serves none. */
export function storeUnavailable({
  cause,
}: {
  readonly cause?: unknown;
} = {}): DraftRefusedError {
  return new DraftRefusedError({
    code: "store_unavailable",
    // No diagnostic: it names paths, and is in the audit log.
    message:
      "The profile store is failed, or its source cannot be loaded: import a source or restore the backup",
    cause,
  });
}

function assertKnownProfile({
  profile,
  snapshot,
}: {
  readonly profile: string;
  readonly snapshot: ProfileConfigSnapshot;
}): void {
  if (!Object.hasOwn(snapshot.config.profiles, profile))
    throw new DraftRefusedError({
      code: "unknown_profile",
      message: `The store has no profile '${profile}'`,
    });
}

/**
 * A profile the user's own file declares, and small enough to edit; throws
 * `DraftRefusedError`.
 */
function editableDeclaration({
  profile,
  snapshot,
}: {
  readonly profile: string;
  readonly snapshot: ProfileConfigSnapshot;
}): ProfileConfigSnapshot["declarations"][number] {
  const declaration = snapshot.declarations.find(
    (each) => each.profile === profile,
  );
  if (declaration === undefined) {
    assertKnownProfile({ profile, snapshot });
    throw new DraftRefusedError({
      code: "profile_not_editable",
      message: `The profile '${profile}' is not one your file declares, so it cannot be edited. Create one that extends it`,
    });
  }
  const entries = profileDefinitionEntries(declaration);
  if (entries > profileEntries)
    throw new DraftRefusedError({
      code: "profile_not_editable",
      message: `The profile '${profile}' declares ${entries} entries, over the ${profileEntries} an edit may compare. Import a source to change it`,
    });
  return declaration;
}

/** The draft `profile.openDraft` answers; throws `DraftRefusedError`. */
export function openDraft({
  params: { mode, profile },
  snapshot,
}: {
  readonly params: MethodParams<"profile.openDraft">;
  readonly snapshot: ProfileConfigSnapshot;
}): ProfileAuthoringDraft {
  switch (mode) {
    case "create":
      assertKnownProfile({ profile, snapshot });
      return createProfileAuthoringDraft({
        activeProfile: profile,
        existingNames: new Set(
          snapshot.declarations.map((each) => each.profile),
        ),
      });
    case "edit": {
      const { definition } = editableDeclaration({ profile, snapshot });
      const draft = createProfileEditDraft({ name: profile, definition });
      const bytes = Buffer.byteLength(JSON.stringify(draft));
      // Half a frame, so that the draft can come back with a prompt file.
      if (bytes > reviewResponseBytes)
        throw new DraftRefusedError({
          code: "profile_not_editable",
          message: `The profile '${profile}' is ${bytes} bytes as a draft, over the ${reviewResponseBytes} it may take. Import a source to change it`,
        });
      return draft;
    }
  }
}

/** What is wrong with a draft, each issue under the section it is in. */
function draftProblem({
  error,
}: {
  readonly error: ProfileConfigLoadError;
}): string {
  return error instanceof ProfileAuthoringValidationError
    ? error.issues
        .map(({ section, message }) => `${section}: ${message}`)
        .join("; ")
    : `general: ${error.details}`;
}

/**
 * The source a draft makes of the store's own. `baseline` is that source as it
 * loads, `undefined` when the store is failed or it does not. Throws
 * `DraftRefusedError`.
 */
export function draftedSource({
  draft,
  source,
  baseline,
  store,
  runtimeInputs,
}: {
  readonly draft: ProfileAuthoringDraft;
  readonly source: string | undefined;
  readonly baseline: ProfileConfigSnapshot | undefined;
  readonly store: GuardStore;
  readonly runtimeInputs: RuntimeInputs;
}): string {
  if (baseline === undefined) throw storeUnavailable();
  // Before the draft is applied: that takes time by the size of its lists.
  const entries = profileDefinitionEntries(draft);
  if (entries > profileEntries)
    throw new DraftRefusedError({
      code: "draft_refused",
      message: `general: the draft declares ${entries} entries, over the ${profileEntries} a profile may hold`,
    });
  if (draft.mode === "edit")
    editableDeclaration({ profile: draft.originalName, snapshot: baseline });
  try {
    return store.applyDraft({ draft, source, runtimeInputs });
  } catch (error) {
    // The source loads without the draft, so what is wrong is the draft's.
    if (!(error instanceof ProfileConfigLoadError)) throw error;
    throw new DraftRefusedError({
      code: "draft_refused",
      message: draftProblem({ error }),
      cause: error,
    });
  }
}
