import type { RuntimeInputs } from "../core.lib/index";
import type { ProfilePolicy } from "../policyHelpers";
import {
  ProfilePromptFileError,
  readRuntimePromptFile,
} from "../profilePromptFile";
import { guardPromptLines } from "./constants";
import type { createProfileAdoption, createProfileRefresh } from "./profiles";
import type {
  createSandboxSession,
  PreparedSandboxSummary,
  SandboxResolution,
} from "./sandbox";
import type { SessionState } from "./state";
import type {
  ProfileName,
  PromptFileFailurePolicy,
  SessionSurface,
} from "./types";

/**
 * Guard's system-prompt section for the next turn: refresh the
 * configuration (no section if that fails), then compose the active
 * profile, what the sandbox did for it, and the profile's prompt file. The
 * host delivers the text its harness's way.
 *
 * The header and the prompt file's label both name the profile active
 * before the sandbox resolve, the one whose policy the section composes,
 * so a switch during the resolve cannot pair the new profile's name with
 * the old profile's prompt-file path (D-a). The label appears only in
 * prompt-file error messages.
 */
export function createPromptSection<TPrepared extends PreparedSandboxSummary>({
  state,
  adoption,
  refresh,
  sandbox,
  sessionRoot,
  packageRoot,
  onPromptFileFailure,
  home,
}: {
  readonly state: SessionState;
  readonly adoption: Pick<
    ReturnType<typeof createProfileAdoption>,
    "activePolicy"
  >;
  readonly refresh: Pick<
    ReturnType<typeof createProfileRefresh>,
    "refreshOrPreserveConfiguration"
  >;
  readonly sandbox: Pick<
    ReturnType<typeof createSandboxSession<TPrepared>>,
    "resolveActiveSandbox"
  >;
  readonly sessionRoot: string;
  readonly packageRoot: string;
  /** See `SessionEngineOptions.onPromptFileFailure`. */
  readonly onPromptFileFailure: PromptFileFailurePolicy;
  readonly home: RuntimeInputs["home"];
}) {
  const promptFileSection = createPromptFileSection({
    packageRoot,
    onPromptFileFailure,
    home,
  });
  return async function promptSection({
    surface,
  }: {
    readonly surface: SessionSurface;
  }): Promise<string | undefined> {
    if (!(await refresh.refreshOrPreserveConfiguration({ surface })))
      return undefined;
    const headerProfile = state.activeProfile;
    const policy = adoption.activePolicy({ profile: headerProfile });
    const resolution = await sandbox.resolveActiveSandbox({
      cwd: surface.cwd ?? sessionRoot,
    });
    return composePromptSection({
      headerProfile,
      policy,
      resolution,
      promptFileSection,
    });
  };
}

type PromptFileSection = ({
  profile,
  declaredPath,
}: Pick<
  Parameters<typeof readRuntimePromptFile>[0],
  "profile" | "declaredPath"
>) => string;

/**
 * One session's reader of prompt files: the file's text, or what the host's
 * policy makes of a failure. A failure is reported once, however many prompts
 * meet it, until a prompt file is read again or the failure's message
 * changes. A turn under a profile with no prompt file reads none, so it does
 * not end the episode.
 */
function createPromptFileSection({
  packageRoot,
  onPromptFileFailure,
  home,
}: {
  readonly packageRoot: string;
  readonly onPromptFileFailure: PromptFileFailurePolicy;
  readonly home: RuntimeInputs["home"];
}): PromptFileSection {
  let lastReported: string | undefined;
  return ({ profile, declaredPath }) => {
    try {
      const text = readRuntimePromptFile({
        profile,
        declaredPath,
        allowPackageRelative: true,
        packageRoot,
        home,
      });
      lastReported = undefined;
      return text;
    } catch (error) {
      if (
        onPromptFileFailure.kind === "fail" ||
        !(error instanceof ProfilePromptFileError)
      )
        throw error;
      if (error.message !== lastReported) onPromptFileFailure.report({ error });
      lastReported = error.message;
      return guardPromptLines.promptFileUnavailable;
    }
  };
}

function composePromptSection<TPrepared extends PreparedSandboxSummary>({
  headerProfile,
  policy,
  resolution,
  promptFileSection,
}: {
  readonly headerProfile: ProfileName;
  readonly policy: ProfilePolicy;
  readonly resolution: SandboxResolution<TPrepared>;
  readonly promptFileSection: PromptFileSection;
}): string {
  const promptSections = [
    guardPromptLines.activeProfile({ profile: headerProfile }),
    guardPromptLines.searchTool,
  ];

  if (resolution.kind === "none") {
    promptSections.push(guardPromptLines.sandboxDisabled);
  } else if (resolution.kind === "active") {
    promptSections.push(
      guardPromptLines.sandboxActive({
        backend: resolution.prepared.backend,
        network: resolution.spec.network,
      }),
    );
  } else if (resolution.kind === "unavailable") {
    promptSections.push(
      resolution.onUnavailable === "warn"
        ? guardPromptLines.sandboxUnavailableFallback
        : guardPromptLines.sandboxUnavailableBlocked,
    );
  }

  if (policy.promptFile) {
    promptSections.push(
      promptFileSection({
        profile: headerProfile,
        declaredPath: policy.promptFile,
      }),
    );
  }

  return promptSections.join("\n\n");
}
