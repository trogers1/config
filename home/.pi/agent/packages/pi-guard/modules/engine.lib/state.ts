import type { GuardFlooredRules, PathPolicyState } from "../core.lib/index";
import type { DirectoryGlobDeclaration } from "../directoryGlobs";
import type { RawProfileConfig } from "../profileConfig";
import type { PolicyConfig } from "../policyHelpers";
import type { ProfileName } from "./types";

export type SandboxOverride = "inherit" | "enabled" | "disabled";

export function isSandboxOverride(value: string): value is SandboxOverride {
  return value === "inherit" || value === "enabled" || value === "disabled";
}

export type AdoptedPolicy = {
  readonly raw: PolicyConfig;
  readonly floored: PolicyConfig;
  readonly dropped: Readonly<Record<ProfileName, GuardFlooredRules["dropped"]>>;
  readonly droppedCredentials: Readonly<
    Record<ProfileName, GuardFlooredRules["droppedCredentials"]>
  >;
};

/** Everything about a session that changes after the engine is created. */
export type SessionState = {
  rawProfileConfig: RawProfileConfig | undefined;
  profileConfigRevision: string | undefined;
  directoryGlobDeclarations: readonly DirectoryGlobDeclaration[];
  /**
   * The last configuration adopted: as the store handed it out, and with
   * the Guard-path floor applied (what `policyConfig` holds), and the rules
   * the floor dropped from each profile.
   */
  adoptedPolicy: AdoptedPolicy | undefined;
  /**
   * What the adopted configuration's path rules resolved to when it was
   * loaded (`loadPathPolicies`); every path decision reads it.
   */
  pathPolicyState: PathPolicyState;
  policyConfig: PolicyConfig;
  profileConfigErrorReason: string | undefined;
  humanWorkerProfile: ProfileName | undefined;
  subagentProfileErrorReason: string | undefined;
  startupProfile: ProfileName | undefined;
  startupProfileErrorReason: string | undefined;
  activeProfile: ProfileName;
  sandboxOverride: SandboxOverride;
  profileActivationQueue: Promise<void>;
  /**
   * A refresh publishes a coherent policy/profile pair before it awaits
   * sandbox lifecycle work. Refreshes are serialized on this queue so another
   * guarded operation cannot evaluate while that lifecycle transition is in
   * progress.
   */
  profileRefreshQueue: Promise<void>;
  profileRefreshesInFlight: number;
  /**
   * A failed lifecycle disposal can leave the process-level sandbox manager
   * indeterminate. This records it explicitly rather than treating an
   * unchanged source revision as safe to reuse.
   */
  pendingSandboxTransition:
    { readonly revision: string; readonly profile: ProfileName } | undefined;
};

/** How the active profile resolves a call no rule decides. */
export function activeImplicitAskDecision({
  state,
}: {
  readonly state: Pick<SessionState, "policyConfig" | "activeProfile">;
}) {
  return state.policyConfig.profiles[state.activeProfile].runtime
    .implicitAskDecision;
}

/** What a host asks `isUserOwnedProfile` about. */
export type UserOwnedProfileRequest = { readonly profile: ProfileName };

/**
 * Whether `profile` is defined in the user's own profile config, so durable
 * decisions may be saved to it. Built-in and composed profiles are not.
 */
export function isUserOwnedProfile({
  state,
  profile,
}: UserOwnedProfileRequest & {
  readonly state: Pick<SessionState, "rawProfileConfig">;
}): boolean {
  return Object.hasOwn(state.rawProfileConfig?.profiles ?? {}, profile);
}

/**
 * The part of the session state a host reads. Only the engine writes it.
 * Shallow: nested policy and config objects are shared, not copied; hosts
 * must not mutate them.
 */
export type SessionView = Readonly<
  {
    /** Per profile, the rules the Guard-path floor dropped. */
    droppedProtectedRules: AdoptedPolicy["dropped"];
    /** Per profile, the rules the credential floor dropped. */
    droppedCredentialRules: AdoptedPolicy["droppedCredentials"];
  } & Pick<
    SessionState,
    | "activeProfile"
    | "humanWorkerProfile"
    | "policyConfig"
    | "profileConfigRevision"
    | "rawProfileConfig"
  >
>;

/**
 * A session view read needed the adopted policy configuration before any was
 * adopted.
 */
class PolicyNotAdoptedError extends Error {
  /** The view property that needed the adopted policy. */
  readonly subject: string;

  constructor({ subject }: { readonly subject: string }) {
    super(`No policy configuration has been adopted; ${subject} needs one`);
    this.name = "PolicyNotAdoptedError";
    this.subject = subject;
  }
}

/**
 * One stable object of live getters: each read sees the state as it is at
 * that moment, so a host never holds a value from before an await.
 */
export function createSessionView({
  state,
}: {
  readonly state: SessionState;
}): SessionView {
  return {
    get activeProfile() {
      return state.activeProfile;
    },
    get humanWorkerProfile() {
      return state.humanWorkerProfile;
    },
    get policyConfig() {
      return state.policyConfig;
    },
    get droppedProtectedRules() {
      if (!state.adoptedPolicy)
        throw new PolicyNotAdoptedError({ subject: "droppedProtectedRules" });
      return state.adoptedPolicy.dropped;
    },
    get droppedCredentialRules() {
      if (!state.adoptedPolicy)
        throw new PolicyNotAdoptedError({ subject: "droppedCredentialRules" });
      return state.adoptedPolicy.droppedCredentials;
    },
    get profileConfigRevision() {
      return state.profileConfigRevision;
    },
    get rawProfileConfig() {
      return state.rawProfileConfig;
    },
  };
}
