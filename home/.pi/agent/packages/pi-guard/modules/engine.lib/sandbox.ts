import type {
  CoverageReport,
  RuntimeInputs,
  SandboxSpec,
  SessionSandboxInputs,
} from "../core.lib/index";
import type {
  ProfilePolicy,
  ResolvedProfile,
  SandboxConfig,
} from "../policyHelpers";
import type { parseSubagentPermissibleRules } from "../subagentScopes";
import {
  gateBlockReasons,
  sandboxEntryType,
  sandboxUnavailableReason,
} from "./constants";
import type { SandboxOverride, SessionState } from "./state";
import type { CallBlock, SessionHost, SessionSurface } from "./types";

/** What the engine reads from a backend's prepared sandbox; the rest is the adapter's. */
export type PreparedSandboxSummary = {
  readonly backend: string;
};

/** What the sandbox backend made of one session's policy. */
export type SandboxResolution<TPrepared extends PreparedSandboxSummary> =
  | { kind: "none" }
  | {
      kind: "unavailable";
      reason: string;
      onUnavailable: NonNullable<SandboxConfig["onUnavailable"]>;
      report?: CoverageReport;
    }
  | {
      kind: "active";
      spec: SandboxSpec;
      report: CoverageReport;
      prepared: TPrepared;
    };

/** What the engine asks the sandbox to resolve for one session. */
export type SandboxResolveInputs = SessionSandboxInputs & {
  configurationError?: string;
};

/** The real sandbox, which the adapter supplies: the engine never loads it. */
export type SandboxPort<TPrepared extends PreparedSandboxSummary> = {
  resolve(options: SandboxResolveInputs): Promise<SandboxResolution<TPrepared>>;
  clearCaches(): Promise<void>;
};

/** What the adapter does with one user Bash command. */
export type UserBashDecision<TPrepared extends PreparedSandboxSummary> =
  | { readonly kind: "block"; readonly reason: string }
  | {
      /** Runs as the harness would; `warning` is shown to an interactive user. */
      readonly kind: "unsandboxed";
      readonly warning: string | undefined;
    }
  | { readonly kind: "sandboxed"; readonly prepared: TPrepared };

/**
 * The decision for one user Bash command, from the session's sandbox. It also
 * decides the model's shell tool calls (checkSandboxResolution), so a leniency
 * meant only for the user's own `!` commands must not be added here.
 */
export function decideUserBash<TPrepared extends PreparedSandboxSummary>({
  resolution,
}: {
  readonly resolution: SandboxResolution<TPrepared>;
}): UserBashDecision<TPrepared> {
  switch (resolution.kind) {
    case "none":
      return { kind: "unsandboxed", warning: undefined };
    case "active":
      return { kind: "sandboxed", prepared: resolution.prepared };
    case "unavailable":
      return resolution.onUnavailable === "warn"
        ? { kind: "unsandboxed", warning: resolution.reason }
        : {
            kind: "block",
            reason: sandboxUnavailableReason({ reason: resolution.reason }),
          };
  }
}

/**
 * How an approved shell command may run, recorded at decision time so the
 * executor can check that it runs the same command, in the same cwd, under
 * the same configuration revision and the same profile.
 */
export type SandboxApproval = {
  readonly command: string;
  readonly cwd: string;
  readonly revision: SessionState["profileConfigRevision"];
  /**
   * The profile whose policy decided the command, captured with that
   * policy (before the sandbox resolve), not when the revision is read.
   * A switch through `activateProfile` keeps the revision, so this is what
   * shows it (D-4).
   */
  readonly profile: SessionState["activeProfile"];
} & (
  | {
      readonly sandbox: "on";
      readonly spec: Extract<
        SandboxResolution<PreparedSandboxSummary>,
        { kind: "active" }
      >["spec"];
    }
  // A sandbox "off" rule decided the command (see gateBash).
  | { readonly sandbox: "off" }
);

/**
 * The approval for an allowed shell command: "off" when a rule lets it run
 * unsandboxed, "on" with a copy of the spec when a sandbox is active, and
 * none otherwise. The "off" branch wins when both apply.
 */
export function sandboxApprovalFor<TPrepared extends PreparedSandboxSummary>({
  unsandboxed,
  resolution,
  command,
  cwd,
  revision,
  profile,
}: {
  readonly unsandboxed: boolean;
  readonly resolution: SandboxResolution<TPrepared>;
  readonly command: string;
  readonly cwd: string;
  readonly revision: SessionState["profileConfigRevision"];
  readonly profile: SessionState["activeProfile"];
}): SandboxApproval | undefined {
  if (unsandboxed) return { command, cwd, revision, profile, sandbox: "off" };
  if (resolution.kind === "active")
    return {
      command,
      cwd,
      revision,
      profile,
      sandbox: "on",
      spec: structuredClone(resolution.spec),
    };
  return undefined;
}

function formatSandboxStatus({
  policy,
}: {
  readonly policy: ProfilePolicy;
}): string | undefined {
  const sandbox = policy.sandbox;
  if (typeof sandbox !== "object") return undefined;
  return `sandbox: ${sandbox.onUnavailable === "warn" ? "unavailable" : "blocked"} 🔐`;
}

/**
 * Sandbox status over one session's state. Every function reads `state` and
 * `host` when it runs, never earlier, so each sees the override and profile
 * as they are now.
 */
export function createSandboxSession<TPrepared extends PreparedSandboxSummary>({
  state,
  runtime,
  host,
  subagentScopes,
  configurationErrorReason,
  sandbox,
}: {
  readonly state: SessionState;
  readonly runtime: RuntimeInputs;
  readonly host: SessionHost;
  readonly subagentScopes: ReturnType<typeof parseSubagentPermissibleRules>;
  /** Read at each resolution, never cached. */
  readonly configurationErrorReason: () => string | undefined;
  readonly sandbox: SandboxPort<TPrepared>;
}) {
  function effectiveSandboxProfile({
    profile,
  }: {
    readonly profile: string;
  }): ResolvedProfile {
    const resolvedProfile = state.policyConfig.profiles[profile];
    if (
      state.sandboxOverride !== "enabled" ||
      typeof resolvedProfile.policy.sandbox === "object"
    ) {
      return resolvedProfile;
    }
    // Forced sandboxing retains the resolved runtime metadata and supplies the
    // narrowest network posture when the ordinary policy opted out entirely.
    return {
      ...resolvedProfile,
      policy: {
        ...resolvedProfile.policy,
        sandbox: { network: "deny" },
      },
    };
  }

  async function resolveActiveSandbox({
    cwd,
  }: {
    readonly cwd: string;
  }): Promise<SandboxResolution<TPrepared>> {
    if (state.sandboxOverride === "disabled") return { kind: "none" };
    return await sandbox.resolve({
      profile: state.activeProfile,
      resolvedProfile: effectiveSandboxProfile({
        profile: state.activeProfile,
      }),
      startupCwd: cwd,
      home: runtime.home,
      guardPaths: runtime.guardPaths,
      subagentScopes,
      configurationError: configurationErrorReason(),
    });
  }

  async function refreshSandboxStatus({
    surface,
  }: {
    readonly surface: SessionSurface;
  }): Promise<void> {
    const resolution = await resolveActiveSandbox({
      cwd: surface.cwd ?? runtime.sessionRoot,
    });

    if (resolution.kind === "none") {
      surface.setStatus({ slot: "sandbox", text: "sandbox: ❌ off" });
      return;
    }

    if (resolution.kind === "unavailable") {
      surface.setStatus({
        slot: "sandbox",
        text: formatSandboxStatus({
          policy: effectiveSandboxProfile({ profile: state.activeProfile })
            .policy,
        }),
      });
      if (surface.interactive) {
        surface.notify({
          level: resolution.onUnavailable === "warn" ? "warning" : "error",
          message: resolution.reason,
        });
      }
      return;
    }

    surface.setStatus({
      slot: "sandbox",
      text: `sandbox: ${resolution.prepared.backend} 🔐`,
    });
  }

  function formatSandboxReport({
    resolution,
  }: {
    readonly resolution: Extract<
      SandboxResolution<TPrepared>,
      { kind: "active" }
    >;
  }): string {
    const filesystem = resolution.spec.filesystem;
    const report = resolution.report;
    const scopes = filesystem.scopeRoots.length
      ? filesystem.scopeRoots.join(", ")
      : "none";
    const coverage = [
      `uncovered=${report.uncoveredRestrictions.length}`,
      `waived=${report.waivedRestrictions.length}`,
      `untranslated-allows=${report.untranslatedAllows.length}`,
      `no-kernel-meaning=${report.noKernelMeaning.length}`,
    ].join(", ");
    const provenance = host.isShellExecutorOwned()
      ? "pi-guard bash override"
      : "bash tool ownership is not current";
    return [
      `Sandbox active for ${state.activeProfile}: ${resolution.prepared.backend} 🔒`,
      `network=${resolution.spec.network}`,
      `writable-roots=${filesystem.writeAllowRoots.join(", ") || "none"}`,
      `subagent-scope=${scopes}`,
      `tool=${provenance}`,
      `coverage: ${coverage}`,
    ].join("; ");
  }

  async function setSandboxOverride({
    override,
    surface,
    message,
  }: {
    readonly override: SandboxOverride;
    readonly surface: SessionSurface;
    readonly message: string;
  }): Promise<void> {
    state.sandboxOverride = override;
    surface.history.append({
      type: sandboxEntryType,
      data: { override, timestamp: Date.now() },
    });
    await sandbox.clearCaches();
    await refreshSandboxStatus({ surface });
    surface.notify({ level: "info", message });
  }

  /**
   * Whether a shell call may proceed under this resolution. An active sandbox
   * needs the guard's own executor; an unavailable one blocks unless the
   * profile permits a warned fallback. Synchronous: ownership and the
   * surface are read live, at the point of the check.
   */
  function checkSandboxResolution({
    resolution,
    surface,
  }: {
    readonly resolution: SandboxResolution<TPrepared>;
    readonly surface: SessionSurface;
  }): CallBlock | undefined {
    if (resolution.kind === "active" && !host.isShellExecutorOwned())
      return { block: true, reason: gateBlockReasons.shellExecutorNotOwned };
    const decision = decideUserBash({ resolution });
    switch (decision.kind) {
      case "block":
        return { block: true, reason: decision.reason };
      case "unsandboxed":
        if (decision.warning !== undefined && surface.interactive)
          surface.notify({ level: "warning", message: decision.warning });
        return undefined;
      case "sandboxed":
        return undefined;
      default:
        throw new Error(
          `Unknown sandbox decision: ${String(decision satisfies never)}`,
        );
    }
  }

  return {
    checkSandboxResolution,
    effectiveSandboxProfile,
    resolveActiveSandbox,
    refreshSandboxStatus,
    formatSandboxReport,
    setSandboxOverride,
  };
}
