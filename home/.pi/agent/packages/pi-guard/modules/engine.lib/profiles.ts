import {
  ansi,
  applyGuardFloor,
  loadPathPolicies,
  readStringProperty,
  type RuntimeInputs,
} from "../core.lib/index";
import { matchDirectoryGlobs } from "../directoryGlobs";
import {
  collectPolicyRuleConflicts,
  type PolicyConfig,
  type ProfilePolicy,
} from "../policyHelpers";
import { formatProfileColor } from "../profileColors";
import type { ProfileConfigSnapshot } from "../profileConfig";
import {
  profileStoreSnapshot,
  profileStoreStatus,
  refreshProfileStore,
  type ProfileStore,
  type ProfileStoreState,
} from "../profileStore";
import type { parseSubagentPermissibleRules } from "../subagentScopes";
import {
  readWorkerProfileAuthority,
  writeWorkerProfileAuthority,
  type WorkerProfileBinding,
} from "../workerProfileAuthority";
import {
  invalidSubagentProfilePrefix,
  profileActivationErrors,
  profileConflictReminderEntryType,
  profileEntryType,
  sandboxEntryType,
} from "./constants";
import type { SessionPosture } from "./posture";
import {
  isSandboxOverride,
  type AdoptedPolicy,
  type SessionState,
} from "./state";
import {
  resolveStartupProfile,
  type StartupProfileRequest,
} from "./startupProfile";
import type {
  Freshness,
  GuardOperationObserver,
  ProfileName,
  SessionHost,
  SessionSurface,
  SourceChangePolicy,
} from "./types";

/** The sandbox work profile activation and failed adoption trigger. */
export type ProfileSandboxPort = {
  clearCaches(): Promise<void>;
  refreshStatus(options: { readonly surface: SessionSurface }): Promise<void>;
};

/**
 * Profile adoption over one session's state. Every function reads `state`
 * when it runs, never earlier, so each sees the fields the others just wrote.
 * The caller decides when each runs: the engine's load-time order (store
 * refresh, adopt, launch-profile check, startup-profile init, active profile)
 * is the caller's sequence of these calls, not something built in here.
 */
export function createProfileAdoption({
  state,
  runtime,
  host,
  posture,
  builtinCatalog,
  permissibleRules,
  subagentProfile,
  workerBinding,
  readStartupProfileRequest,
  sandbox,
  configurationErrorReason,
}: {
  readonly state: SessionState;
  readonly runtime: RuntimeInputs;
  readonly host: SessionHost;
  readonly posture: SessionPosture;
  readonly builtinCatalog: PolicyConfig;
  readonly permissibleRules: ReturnType<typeof parseSubagentPermissibleRules>;
  readonly subagentProfile: string | undefined;
  readonly workerBinding: WorkerProfileBinding | undefined;
  /** Read at each startup-profile init, never cached. */
  readonly readStartupProfileRequest: () => StartupProfileRequest;
  readonly sandbox: ProfileSandboxPort;
  /** Read when a worker's human selection is checked, never cached. */
  readonly configurationErrorReason: () => string | undefined;
}) {
  /**
   * `config` with the D23 Guard-path floor in every profile's protected
   * rules, and the rules the floor dropped, per profile. The store's
   * snapshot is never mutated.
   */
  function applyFloor({
    config,
  }: {
    readonly config: PolicyConfig;
  }): Pick<AdoptedPolicy, "floored" | "dropped" | "droppedCredentials"> {
    const entries = Object.entries(config.profiles).map(([name, profile]) => ({
      name,
      profile,
      ...applyGuardFloor({
        runtime,
        rules: profile.policy.protectedPathRules ?? [],
      }),
    }));
    return {
      floored: {
        ...config,
        profiles: Object.fromEntries(
          entries.map(({ name, profile, rules }) => [
            name,
            {
              ...profile,
              policy: { ...profile.policy, protectedPathRules: rules },
            },
          ]),
        ),
      },
      dropped: Object.fromEntries(
        entries.map(({ name, dropped }) => [name, dropped]),
      ),
      droppedCredentials: Object.fromEntries(
        entries.map(({ name, droppedCredentials }) => [
          name,
          droppedCredentials,
        ]),
      ),
    };
  }

  /**
   * Every policy takes effect through this, so its rule paths are resolved
   * through links before any request it governs (see loadPathPolicies).
   * Re-adopting the configuration already in effect (an unchanged file on
   * refresh) keeps its load-time resolutions; only a new configuration,
   * such as an edited file or a saved rule, resolves them again.
   */
  function adoptPolicyConfig({
    config,
  }: {
    readonly config: PolicyConfig;
  }): AdoptedPolicy {
    if (config === state.adoptedPolicy?.raw) return state.adoptedPolicy;
    const { floored, dropped, droppedCredentials } = applyFloor({ config });
    const pathPolicyState = loadPathPolicies({
      previous: state.pathPolicyState,
      policies: Object.values(floored.profiles).map(({ policy }) => policy),
      scopeRules: permissibleRules ?? [],
      startupCwd: runtime.sessionRoot,
      home: runtime.home,
      guardPaths: runtime.guardPaths,
    });
    // Adopted only once loaded, so a load that throws is retried (and
    // throws again) on every later refresh instead of being skipped.
    state.adoptedPolicy = { raw: config, floored, dropped, droppedCredentials };
    state.pathPolicyState = pathPolicyState;
    return state.adoptedPolicy;
  }

  /**
   * Policy, raw declarations, revision, and directory metadata are adopted
   * together from the store's single complete file snapshot.
   */
  function commitSnapshot({
    snapshot,
  }: {
    readonly snapshot: ProfileConfigSnapshot;
  }): void {
    state.policyConfig = adoptPolicyConfig({
      config: snapshot.config,
    }).floored;
    state.rawProfileConfig = snapshot.raw;
    state.profileConfigRevision = snapshot.sourceRevision;
    state.directoryGlobDeclarations = snapshot.directoryGlobDeclarations;
  }

  function adoptProfileSnapshot({
    state: storeState,
  }: {
    readonly state: ProfileStoreState;
  }): void {
    const snapshot = profileStoreSnapshot({ state: storeState });
    if (!snapshot) return;
    commitSnapshot({ snapshot });
    state.profileConfigErrorReason = undefined;
  }

  function profileStoreFailureReason({
    state: storeState,
  }: {
    readonly state: ProfileStoreState;
  }): string {
    if (storeState.status === profileStoreStatus.missing)
      return "pi-guard profile configuration is missing; permissions fail closed until it is restored.";
    if (storeState.status === profileStoreStatus.invalid)
      return `pi-guard profile configuration is invalid; permissions fail closed until it is fixed. ${storeState.error?.message ?? ""}`.trim();
    return "pi-guard profile configuration is unavailable; permissions fail closed.";
  }

  const profileNames = () => Object.keys(state.policyConfig.profiles);

  function profileForDirectory({
    cwd,
  }: {
    readonly cwd: string;
  }): ProfileName | undefined {
    return matchDirectoryGlobs({
      cwd,
      declarations: state.directoryGlobDeclarations,
      home: runtime.home,
    })?.profile;
  }

  function isProfileName({ value }: { readonly value: string }): boolean {
    return Object.hasOwn(state.policyConfig.profiles, value);
  }

  function activePolicy({
    profile,
  }: {
    readonly profile: ProfileName;
  }): ProfilePolicy {
    return state.policyConfig.profiles[profile].policy;
  }

  function formatProfileStatus({
    profile,
  }: {
    readonly profile: ProfileName;
  }): string {
    const policy = activePolicy({ profile });
    const color = policy.color ?? "blue";
    const emoji = policy.emoji ? `${policy.emoji} ` : "";
    return `profile: ${emoji}${formatProfileColor(color, ansi.bold(profile))}${posture.statusSuffix()}`;
  }

  function appendProfileConflictReminder({
    surface,
    profile,
    reason,
  }: {
    readonly surface: SessionSurface;
    readonly profile: ProfileName;
    readonly reason:
      "activated" | "saved" | "configuration-changed" | "session-start";
  }): void {
    if (!surface.interactive) return;
    const conflicts = collectPolicyRuleConflicts({
      policyConfig: state.policyConfig,
    }).filter((conflict) => conflict.profileName === profile);
    if (conflicts.length === 0) return;

    const revision = state.profileConfigRevision ?? "builtin";
    const alreadyReminded = surface.history.entries().some((entry) => {
      if (
        entry.type !== "custom" ||
        entry.customType !== profileConflictReminderEntryType
      )
        return false;
      return (
        readStringProperty(entry.data, "profile") === profile &&
        readStringProperty(entry.data, "revision") === revision
      );
    });
    if (alreadyReminded) return;

    surface.history.append({
      type: profileConflictReminderEntryType,
      data: {
        profile,
        revision,
        reason,
        conflictCount: conflicts.length,
        timestamp: Date.now(),
      },
    });
  }

  function activateProfile({
    profile,
    surface,
    message,
    humanSelection = false,
  }: {
    readonly profile: ProfileName;
    readonly surface: SessionSurface;
    readonly message?: string;
    readonly humanSelection?: boolean;
  }): Promise<void> {
    if (subagentProfile && profile !== subagentProfile && !humanSelection)
      return Promise.reject(
        new Error(
          `Cannot switch to '${profile}': PI_SUBAGENT_PROFILE '${subagentProfile}' is authoritative.`,
        ),
      );
    const activation = state.profileActivationQueue.then(async () => {
      // A worker's human selection reports a failed configuration first: its
      // fallback catalog lacks the user's profiles, so the name check below
      // would hide the more useful reason.
      if (subagentProfile && humanSelection) {
        const errorReason = configurationErrorReason();
        if (errorReason) throw new Error(errorReason);
      }
      // Checked when the activation runs, against the configuration adopted by
      // then. A refresh that committed after the caller's own check may have
      // removed the profile. Refreshes run on their own queue, not this one.
      if (!isProfileName({ value: profile }))
        throw new Error(profileActivationErrors.undefinedProfile({ profile }));
      if (subagentProfile && humanSelection) {
        if (!surface.interactive)
          throw new Error(
            "Worker profile selection requires a human UI command or picker.",
          );
        if (!workerBinding)
          throw new Error(
            "Worker profile selection requires PI_SUBAGENT_SESSION_ID.",
          );
        writeWorkerProfileAuthority({ binding: workerBinding, profile });
        state.humanWorkerProfile = profile;
      }
      state.activeProfile = profile;
      // Subagent launchers inherit this process environment; update it with
      // the committed profile before rebuilding its sandbox state.
      host.publishActiveProfile({ profile: state.activeProfile });
      await sandbox.clearCaches();
      surface.history.append({
        type: profileEntryType,
        data: { profile, timestamp: Date.now() },
      });
      await sandbox.refreshStatus({ surface });
      surface.setStatus({
        slot: "permissions",
        text: formatProfileStatus({ profile: state.activeProfile }),
      });
      appendProfileConflictReminder({
        surface,
        profile: state.activeProfile,
        reason: "activated",
      });
      if (message) surface.notify({ level: "info", message });
    });
    state.profileActivationQueue = activation.catch(() => undefined);
    return activation;
  }

  function formatInvalidSubagentProfileReason({
    profile,
  }: {
    readonly profile: string;
  }): string {
    return `${invalidSubagentProfilePrefix({ profile, available: profileNames() })}

The permissions gate remains loaded and will fail closed until the profile is corrected.`;
  }

  function persistedSessionProfile({
    surface,
  }: {
    readonly surface: SessionSurface;
  }): ProfileName | undefined {
    let persisted: ProfileName | undefined;
    for (const entry of surface.history.entries()) {
      if (entry.type !== "custom" || entry.customType !== profileEntryType)
        continue;
      const profile = readStringProperty(entry.data, "profile");
      if (profile) persisted = profile;
    }
    return persisted;
  }

  function restoreActiveProfile({
    surface,
  }: {
    readonly surface: SessionSurface;
  }): void {
    state.activeProfile = state.policyConfig.defaultProfile;
    state.sandboxOverride = "inherit";
    state.subagentProfileErrorReason = undefined;

    for (const entry of surface.history.entries()) {
      if (entry.type !== "custom") continue;

      if (entry.customType === profileEntryType) {
        const profile = readStringProperty(entry.data, "profile");
        if (profile && isProfileName({ value: profile })) {
          state.activeProfile = profile;
        }
      }

      if (entry.customType === sandboxEntryType) {
        const override = readStringProperty(entry.data, "override");
        if (override && isSandboxOverride(override)) {
          state.sandboxOverride = override;
        }
      }
    }

    // Directory selections are intentionally stronger than the persisted
    // session choice: opening or resuming a session in a configured directory
    // must get that directory's policy.
    const directoryProfile = profileForDirectory({ cwd: runtime.sessionRoot });
    if (directoryProfile) state.activeProfile = directoryProfile;

    // Ordinary session history cannot override a worker launch. A separately
    // validated human worker choice is restored by the configuration refresh.
    if (subagentProfile) {
      if (!isProfileName({ value: subagentProfile })) {
        state.subagentProfileErrorReason = formatInvalidSubagentProfileReason({
          profile: subagentProfile,
        });
        return;
      }
      state.activeProfile = state.humanWorkerProfile ?? subagentProfile;
    }
  }

  function enterFailedConfiguration({
    surface,
    reason,
    pendingTransition,
    notify = true,
  }: {
    readonly surface: SessionSurface;
    readonly reason: string;
    readonly pendingTransition?: {
      readonly revision: string;
      readonly profile: ProfileName;
    };
    readonly notify?: boolean;
  }): void {
    // Publish fail-closed state before adopting the generic policy or any
    // best-effort cleanup can await or reject: adopting loads its path rules,
    // which throws for a home `~` cannot expand under. No guarded caller may
    // observe a newly adopted policy paired with a lifecycle whose
    // disposal/initialization did not complete.
    state.profileConfigErrorReason = reason;
    state.pendingSandboxTransition = pendingTransition;
    surface.setStatus({
      slot: "sandbox",
      text: "sandbox: blocked (invalid permissions)",
    });
    surface.setStatus({ slot: "permissions", text: "invalid-permissions" });
    state.policyConfig = adoptPolicyConfig({
      config: builtinCatalog,
    }).floored;
    state.rawProfileConfig = undefined;
    state.profileConfigRevision = undefined;
    state.directoryGlobDeclarations = [];
    state.activeProfile = builtinCatalog.defaultProfile;
    host.publishActiveProfile({ profile: undefined });
    if (notify && surface.interactive)
      surface.notify({ level: "error", message: reason });
  }

  async function adoptFailedConfiguration({
    surface,
    state: storeState,
  }: {
    readonly surface: SessionSurface;
    readonly state: ProfileStoreState;
  }): Promise<void> {
    enterFailedConfiguration({
      surface,
      reason: profileStoreFailureReason({ state: storeState }),
    });
    // Validation failures must not turn the typed fail-closed result into a
    // rejected handler merely because stale sandbox cleanup also failed.
    try {
      await sandbox.clearCaches();
    } catch {
      // The configuration state above is already fail closed.
    }
  }

  // Never throw from the factory: Pi drops failed extensions, which would
  // remove the permission gate. Keep an immutable launch error in that gate.
  function initializeStartupProfile({}: Record<never, never>): void {
    try {
      state.startupProfile = resolveStartupProfile({
        profile: readStartupProfileRequest(),
        config: state.policyConfig,
        subagentProfile,
      });
      if (state.startupProfile && state.profileConfigErrorReason)
        throw new Error(state.profileConfigErrorReason);
    } catch (error) {
      state.startupProfileErrorReason =
        error instanceof Error ? error.message : String(error);
    }
  }

  return {
    adoptPolicyConfig,
    commitSnapshot,
    adoptProfileSnapshot,
    profileStoreFailureReason,
    profileNames,
    profileForDirectory,
    isProfileName,
    activePolicy,
    formatProfileStatus,
    appendProfileConflictReminder,
    activateProfile,
    formatInvalidSubagentProfileReason,
    persistedSessionProfile,
    restoreActiveProfile,
    enterFailedConfiguration,
    adoptFailedConfiguration,
    initializeStartupProfile,
  };
}

type ProfileAdoption = ReturnType<typeof createProfileAdoption>;

type RefreshSelectionIntent =
  | { readonly kind: "preserve-current" }
  | { readonly kind: "startup"; readonly intended: ProfileName }
  | {
      readonly kind: "post-save";
      readonly intended: ProfileName;
      readonly message: (request: { readonly profile: ProfileName }) => string;
    };

type RefreshProfileResult =
  | {
      readonly kind: "adopted";
      readonly profile: ProfileName;
      readonly changed: boolean;
    }
  | { readonly kind: "failed" };

/** Why a session's selected or pinned profile can no longer decide. */
export function missingProfileMessage({
  profile,
}: {
  readonly profile: string;
}): string {
  return `Selected pi-guard profile '${profile}' no longer exists.`;
}

/** Called each time a queued refresh begins; the caller decides who listens. */
export type ProfileRefreshObserver = Pick<
  GuardOperationObserver,
  "onRefreshStarted"
>;

/**
 * Profile refresh over one session's state, a sibling of the adoption it
 * drives: it needs the store, the launch inputs, and the observer on top of
 * adoption's own inputs, and nothing in adoption needs it. Every read of
 * `state` and `observer` happens when a function runs, never earlier.
 */
export function createProfileRefresh({
  state,
  runtime,
  host,
  posture,
  store,
  subagentProfile,
  pinnedProfile,
  onSourceChange,
  workerBinding,
  sandbox,
  observer,
  adoption,
}: {
  readonly state: SessionState;
  readonly runtime: RuntimeInputs;
  readonly host: SessionHost;
  readonly posture: SessionPosture;
  readonly store: ProfileStore;
  readonly subagentProfile: string | undefined;
  /** See `SessionEngineOptions.pinnedProfile`. */
  readonly pinnedProfile: string | undefined;
  /** See `SessionEngineOptions.onSourceChange`. */
  readonly onSourceChange: SourceChangePolicy;
  readonly workerBinding: WorkerProfileBinding | undefined;
  readonly sandbox: ProfileSandboxPort;
  /** Delegates on each call; the caller may swap its listener at any time. */
  readonly observer: ProfileRefreshObserver;
  readonly adoption: Pick<
    ProfileAdoption,
    | "commitSnapshot"
    | "adoptFailedConfiguration"
    | "enterFailedConfiguration"
    | "formatInvalidSubagentProfileReason"
    | "persistedSessionProfile"
    | "formatProfileStatus"
    | "appendProfileConflictReminder"
  >;
}) {
  const {
    commitSnapshot,
    adoptFailedConfiguration,
    enterFailedConfiguration,
    formatInvalidSubagentProfileReason,
    persistedSessionProfile,
    formatProfileStatus,
    appendProfileConflictReminder,
  } = adoption;

  /**
   * Queue a refresh so adoption and its sandbox-cache transition are one
   * coherent operation from the perspective of guarded callers.
   */
  function refreshProfileIfChanged({
    surface,
    selectionIntent,
  }: {
    readonly surface: SessionSurface;
    readonly selectionIntent: RefreshSelectionIntent;
  }): Promise<RefreshProfileResult> {
    // Calls that were already waiting behind a failed transition fail with it;
    // only an operation that begins after that queue drains may attempt the
    // explicit recovery transition.
    const allowPendingRecovery = state.profileRefreshesInFlight === 0;
    state.profileRefreshesInFlight++;
    const refresh = state.profileRefreshQueue.then(
      () =>
        refreshProfileIfChangedLocked({
          surface,
          selectionIntent,
          allowPendingRecovery,
        }),
      () =>
        refreshProfileIfChangedLocked({
          surface,
          selectionIntent,
          allowPendingRecovery,
        }),
    );
    state.profileRefreshQueue = refresh.then(
      () => undefined,
      () => undefined,
    );
    void refresh.then(
      () => {
        state.profileRefreshesInFlight--;
      },
      () => {
        state.profileRefreshesInFlight--;
      },
    );
    return refresh;
  }

  /** Refresh and atomically adopt one complete persisted policy snapshot. */
  async function refreshProfileIfChangedLocked({
    surface,
    selectionIntent,
    allowPendingRecovery,
  }: {
    readonly surface: SessionSurface;
    readonly selectionIntent: RefreshSelectionIntent;
    readonly allowPendingRecovery: boolean;
  }): Promise<RefreshProfileResult> {
    observer.onRefreshStarted?.({ toolName: "profile-refresh" });
    if (state.pendingSandboxTransition && !allowPendingRecovery)
      return { kind: "failed" };
    const previousRevision = state.profileConfigRevision;
    const previousProfile = state.activeProfile;
    const storeState = refreshProfileStore({ store });
    const snapshot = profileStoreSnapshot({ state: storeState });
    if (!snapshot) {
      await adoptFailedConfiguration({ surface, state: storeState });
      return { kind: "failed" };
    }

    // Resolve and validate authority using exactly this snapshot. No second
    // load occurs between selection and adoption, so revision N's selection
    // can never be combined with revision N+1's policy or declarations.
    if (
      subagentProfile &&
      !Object.hasOwn(snapshot.config.profiles, subagentProfile)
    ) {
      state.subagentProfileErrorReason = formatInvalidSubagentProfileReason({
        profile: subagentProfile,
      });
      await adoptFailedConfiguration({
        surface,
        state: {
          status: profileStoreStatus.invalid,
          error: new Error(state.subagentProfileErrorReason),
        },
      });
      return { kind: "failed" };
    }
    // A pinned profile the store no longer defines blocks every refresh, not
    // only the first: otherwise the next `unchanged` refresh would re-select
    // the profile the failed configuration fell back to.
    if (
      pinnedProfile &&
      !Object.hasOwn(snapshot.config.profiles, pinnedProfile)
    ) {
      await adoptFailedConfiguration({
        surface,
        state: {
          status: profileStoreStatus.invalid,
          error: new Error(missingProfileMessage({ profile: pinnedProfile })),
        },
      });
      return { kind: "failed" };
    }
    try {
      state.humanWorkerProfile = workerBinding
        ? readWorkerProfileAuthority({ binding: workerBinding })
        : undefined;
    } catch (error) {
      await adoptFailedConfiguration({
        surface,
        state: {
          status: profileStoreStatus.invalid,
          error: error instanceof Error ? error : new Error(String(error)),
        },
      });
      return { kind: "failed" };
    }
    // Only a validated human choice for this exact worker can supersede its
    // launch selection. Ordinary session entries never carry that authority.
    const selected =
      state.humanWorkerProfile ??
      (selectionIntent.kind === "post-save" ||
      selectionIntent.kind === "startup"
        ? (subagentProfile ?? selectionIntent.intended)
        : state.pendingSandboxTransition?.revision ===
              snapshot.sourceRevision &&
            Object.hasOwn(
              snapshot.config.profiles,
              state.pendingSandboxTransition.profile,
            )
          ? state.pendingSandboxTransition.profile
          : storeState.status === profileStoreStatus.unchanged
            ? (pinnedProfile ?? state.activeProfile)
            : (subagentProfile ??
              pinnedProfile ??
              // In Pi an edited source (including a rebase or another
              // instance's save) must not silently revert an adopted
              // selection to the directory profile; re-resolve only when it
              // was removed.
              (onSourceChange === "keep-active" &&
              previousRevision !== undefined &&
              Object.hasOwn(snapshot.config.profiles, state.activeProfile)
                ? state.activeProfile
                : undefined) ??
              matchDirectoryGlobs({
                cwd: runtime.sessionRoot,
                declarations: snapshot.directoryGlobDeclarations,
                home: runtime.home,
              })?.profile ??
              persistedSessionProfile({ surface }) ??
              snapshot.config.defaultProfile));
    if (!Object.hasOwn(snapshot.config.profiles, selected)) {
      await adoptFailedConfiguration({
        surface,
        state: {
          status: profileStoreStatus.invalid,
          error: new Error(missingProfileMessage({ profile: selected })),
        },
      });
      return { kind: "failed" };
    }

    // Commit all configuration-derived state from the same snapshot before
    // publishing the selected profile to child-process environment.
    commitSnapshot({ snapshot });
    state.activeProfile = selected;
    host.publishActiveProfile({ profile: state.activeProfile });
    state.profileConfigErrorReason = undefined;
    state.subagentProfileErrorReason = undefined;

    const changed =
      previousProfile !== state.activeProfile ||
      previousRevision !== state.profileConfigRevision;
    const needsLifecycleTransition =
      changed || state.pendingSandboxTransition !== undefined;
    try {
      if (needsLifecycleTransition) {
        await sandbox.clearCaches();
        await sandbox.refreshStatus({ surface });
        surface.setStatus({
          slot: "permissions",
          text: formatProfileStatus({ profile: state.activeProfile }),
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      enterFailedConfiguration({
        surface,
        reason: message,
        pendingTransition: {
          revision: snapshot.sourceRevision,
          profile: selected,
        },
        notify: false,
      });
      return { kind: "failed" };
    }
    state.pendingSandboxTransition = undefined;
    if (selectionIntent.kind === "post-save") {
      surface.history.append({
        type: profileEntryType,
        data: { profile: state.activeProfile, timestamp: Date.now() },
      });
      appendProfileConflictReminder({
        surface,
        profile: state.activeProfile,
        reason: "saved",
      });
      surface.notify({
        level: "info",
        message: selectionIntent.message({ profile: state.activeProfile }),
      });
    }
    return { kind: "adopted", profile: state.activeProfile, changed };
  }

  async function refreshOrPreserveConfiguration({
    surface,
    selectionIntent,
  }: {
    readonly surface: SessionSurface;
    readonly selectionIntent?: RefreshSelectionIntent;
  }): Promise<boolean> {
    const intent: RefreshSelectionIntent = selectionIntent ?? {
      kind: "preserve-current",
    };
    const previousRevision = state.profileConfigRevision;
    const result = await refreshProfileIfChanged({
      surface,
      selectionIntent: intent,
    });
    if (
      result.kind === "adopted" &&
      intent.kind === "preserve-current" &&
      previousRevision !== undefined &&
      result.changed
    ) {
      appendProfileConflictReminder({
        surface,
        profile: result.profile,
        reason: "configuration-changed",
      });
    }
    return result.kind === "adopted";
  }

  async function refreshAfterPolicyUi({
    surface,
    revision,
    profile,
    evaluatedPostureRevision,
  }: {
    readonly surface: SessionSurface;
    readonly revision: string | undefined;
    readonly profile: ProfileName;
    /** postureRevision when the evaluation or editor began. */
    readonly evaluatedPostureRevision: number;
  }): Promise<Freshness> {
    if (
      (
        await refreshProfileIfChanged({
          surface,
          selectionIntent: { kind: "preserve-current" },
        })
      ).kind === "failed"
    )
      return "failed";
    return revision === state.profileConfigRevision &&
      profile === state.activeProfile &&
      evaluatedPostureRevision === posture.revision()
      ? "unchanged"
      : "changed";
  }

  return {
    refreshOrPreserveConfiguration,
    refreshAfterPolicyUi,
  };
}
