import { profileEntryType } from "./constants";
import type { createProfileAdoption, createProfileRefresh } from "./profiles";
import type { createSandboxSession, PreparedSandboxSummary } from "./sandbox";
import type { SessionState } from "./state";
import type { SessionStartReason, SessionSurface } from "./types";

/**
 * Starting a session: adopt the startup profile on a startup, restore the
 * session's own selection, refresh the configuration, then publish the
 * sandbox and profile status.
 */
export function createSessionStart<TPrepared extends PreparedSandboxSummary>({
  state,
  adoption,
  refresh,
  sandbox,
  configurationErrorReason,
}: {
  readonly state: SessionState;
  readonly adoption: Pick<
    ReturnType<typeof createProfileAdoption>,
    | "initializeStartupProfile"
    | "restoreActiveProfile"
    | "formatProfileStatus"
    | "appendProfileConflictReminder"
  >;
  readonly refresh: Pick<
    ReturnType<typeof createProfileRefresh>,
    "refreshOrPreserveConfiguration"
  >;
  readonly sandbox: Pick<
    ReturnType<typeof createSandboxSession<TPrepared>>,
    "refreshSandboxStatus"
  >;
  readonly configurationErrorReason: () => string | undefined;
}) {
  return async function start({
    surface,
    reason,
  }: {
    readonly surface: SessionSurface;
    readonly reason: SessionStartReason;
  }): Promise<void> {
    // The harness may publish parsed flag values only after the engine is
    // created. Read again at its awaited, pre-prompt lifecycle boundary.
    if (reason === "startup") adoption.initializeStartupProfile({});
    adoption.restoreActiveProfile({ surface });
    // A startup-profile request belongs only to this process's initial
    // startup, including an explicitly resumed session. Reload/new/resume/fork
    // keep normal directory/session selection and must not re-pin it.
    const initialSelection =
      reason === "startup" && !configurationErrorReason()
        ? state.startupProfile
        : undefined;
    if (initialSelection) state.activeProfile = initialSelection;
    if (state.startupProfileErrorReason) {
      surface.setStatus({ slot: "permissions", text: "invalid-permissions" });
      throw new Error(state.startupProfileErrorReason);
    }
    if (
      !(await refresh.refreshOrPreserveConfiguration({
        surface,
        selectionIntent: initialSelection
          ? { kind: "startup", intended: initialSelection }
          : undefined,
      }))
    )
      return;
    if (initialSelection) {
      surface.history.append({
        type: profileEntryType,
        data: { profile: state.activeProfile, timestamp: Date.now() },
      });
    }

    const errorReason = configurationErrorReason();
    if (errorReason) {
      surface.setStatus({ slot: "permissions", text: "invalid-permissions" });
      if (surface.interactive) {
        surface.notify({ level: "error", message: errorReason });
      }
      return;
    }

    await sandbox.refreshSandboxStatus({ surface });
    surface.setStatus({
      slot: "permissions",
      text: adoption.formatProfileStatus({ profile: state.activeProfile }),
    });
    if (
      reason === "new" ||
      (reason === "startup" && surface.history.entries().length === 0)
    ) {
      adoption.appendProfileConflictReminder({
        surface,
        profile: state.activeProfile,
        reason: "session-start",
      });
    }
  };
}
