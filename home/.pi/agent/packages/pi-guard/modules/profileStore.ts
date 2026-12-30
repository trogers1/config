import {
  loadProfileConfigSnapshot,
  readProfileConfigSnapshotSource,
  resolveProfileConfigPath,
  type ProfileConfigSnapshot,
  type ProfileConfigSnapshotRuntime,
} from "./profileConfig";
import type { RuntimeInputs } from "./runtimeInputs";

export const profileStoreStatus = {
  uninitialized: "uninitialized",
  unchanged: "unchanged",
  refreshed: "refreshed",
  missing: "missing",
  invalid: "invalid",
} as const;

type ProfileStoreStatus =
  (typeof profileStoreStatus)[keyof typeof profileStoreStatus];
type UsableProfileStoreStatus =
  typeof profileStoreStatus.unchanged | typeof profileStoreStatus.refreshed;
type FailedProfileStoreStatus = Exclude<
  ProfileStoreStatus,
  UsableProfileStoreStatus
>;

export type UsableProfileStoreState = {
  readonly status: UsableProfileStoreStatus;
  readonly snapshot: ProfileConfigSnapshot;
};
type FailedProfileStoreState = {
  readonly status: FailedProfileStoreStatus;
  readonly error?: Error;
};
export type ProfileStoreState =
  UsableProfileStoreState | FailedProfileStoreState;
export type ProfileStoreRefreshResult = ProfileStoreState;

export type ProfileStore = object;
type ProfileStoreData = {
  readonly runtimeInputs: RuntimeInputs;
  readonly configPath: string;
  readonly readSource: ProfileConfigSnapshotRuntime["readSource"];
  /** A persisted source was adopted, so losing it may not broaden to the shipped catalog. */
  hasLoadedFile: boolean;
  /** Exact source for the last successfully adopted snapshot. */
  adoptedSource: string | undefined;
  state: ProfileStoreState;
};
const profileStoreData = new WeakMap<ProfileStore, ProfileStoreData>();

function dataFor({
  store,
}: {
  readonly store: ProfileStore;
}): ProfileStoreData {
  const data = profileStoreData.get(store);
  if (!data) throw new Error("unknown profile store");
  return data;
}

/**
 * Stores are deliberately profile-agnostic. A caller must resolve authority
 * from the returned snapshot and then validate that selected profile. Keeping
 * selection outside the loader prevents an old active selection from rejecting
 * a valid replacement snapshot before its new directory/default metadata is
 * considered.
 */
export function createProfileStore({
  runtimeInputs,
  configPath,
  readSource = readProfileConfigSnapshotSource,
}: {
  readonly runtimeInputs: RuntimeInputs;
  readonly configPath?: string;
  /**
   * Where each refresh reads the source; the file at `configPath` when
   * absent. A host that verifies its source (the daemon's store) reads it
   * here, and a throw is an invalid store, so calls fail closed.
   */
  readonly readSource?: ProfileConfigSnapshotRuntime["readSource"];
}): ProfileStore {
  const store = {};
  profileStoreData.set(store, {
    runtimeInputs,
    configPath: resolveProfileConfigPath({ configPath }),
    readSource,
    hasLoadedFile: false,
    adoptedSource: undefined,
    state: { status: profileStoreStatus.uninitialized },
  });
  return store;
}

function failedState({
  status,
  error,
}: {
  readonly status: FailedProfileStoreStatus;
  readonly error?: Error;
}): FailedProfileStoreState {
  return error === undefined ? { status } : { status, error };
}

type ProfileStoreStateArgument = { readonly state: ProfileStoreState };
type UsableProfileStoreStateArgument = {
  readonly state: UsableProfileStoreState;
};

export function isUsableProfileStoreState(
  argument: ProfileStoreStateArgument,
): argument is UsableProfileStoreStateArgument {
  return (
    argument.state.status === profileStoreStatus.unchanged ||
    argument.state.status === profileStoreStatus.refreshed
  );
}

/** Extract a usable snapshot without exposing a mutable store implementation. */
export function profileStoreSnapshot({
  state,
}: ProfileStoreStateArgument): ProfileConfigSnapshot | undefined {
  if (state.status === profileStoreStatus.unchanged) return state.snapshot;
  if (state.status === profileStoreStatus.refreshed) return state.snapshot;
  return undefined;
}

function usableSnapshot({
  state,
}: {
  readonly state: ProfileStoreState;
}): ProfileConfigSnapshot | undefined {
  return profileStoreSnapshot({ state });
}

export function refreshProfileStore({
  store,
}: {
  readonly store: ProfileStore;
}): ProfileStoreRefreshResult {
  const data = dataFor({ store });
  let source: string | undefined;
  let snapshot: ProfileConfigSnapshot;
  try {
    source = data.readSource({ configPath: data.configPath });
    const previousSnapshot = usableSnapshot({ state: data.state });
    if (previousSnapshot && source === data.adoptedSource) {
      const state: UsableProfileStoreState = {
        status: profileStoreStatus.unchanged,
        snapshot: previousSnapshot,
      };
      data.state = state;
      return state;
    }
    snapshot = loadProfileConfigSnapshot({
      runtimeInputs: data.runtimeInputs,
      configPath: data.configPath,
      runtime: { readSource: () => source },
      // Store-owned deduplication preserves normal direct-loader linting.
      lintConflicts: false,
    });
  } catch (error) {
    const state = failedState({
      status: profileStoreStatus.invalid,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    data.state = state;
    return state;
  }

  // A missing file remains optional only before any persisted source has been
  // adopted. This applies equally to explicit and resolved default paths.
  if (snapshot.raw === undefined && data.hasLoadedFile) {
    const state = failedState({ status: profileStoreStatus.missing });
    data.state = state;
    return state;
  }
  if (snapshot.raw !== undefined) data.hasLoadedFile = true;

  data.adoptedSource = source;
  const state: UsableProfileStoreState = {
    status: profileStoreStatus.refreshed,
    snapshot,
  };
  data.state = state;
  return state;
}

export function currentProfileStoreState({
  store,
}: {
  readonly store: ProfileStore;
}): ProfileStoreState {
  return dataFor({ store }).state;
}
