import type { RuntimeInputs } from "../core.lib/index";
import {
  isUserDeclaredPath,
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
  ReadPromptFile,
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
 * prompt-file error messages. The source revision is taken with them, so a
 * refresh during the resolve cannot pair the path with another source's file.
 */
export function createPromptSection<TPrepared extends PreparedSandboxSummary>({
  state,
  adoption,
  refresh,
  sandbox,
  sessionRoot,
  packageRoot,
  readPromptFile,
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
  /** See `SessionEngineOptions.readPromptFile`. */
  readonly readPromptFile: ReadPromptFile | undefined;
  /** See `SessionEngineOptions.onPromptFileFailure`. */
  readonly onPromptFileFailure: PromptFileFailurePolicy;
  readonly home: RuntimeInputs["home"];
}) {
  const promptFileSection = createPromptFileSection({
    packageRoot,
    readPromptFile,
    onPromptFileFailure,
    home,
  });
  let fileUnavailable = false;
  async function promptSection({
    surface,
  }: {
    readonly surface: SessionSurface;
  }): Promise<string | undefined> {
    if (!(await refresh.refreshOrPreserveConfiguration({ surface })))
      return undefined;
    const headerProfile = state.activeProfile;
    const policy = adoption.activePolicy({ profile: headerProfile });
    const sourceRevision = state.profileConfigRevision;
    const resolution = await sandbox.resolveActiveSandbox({
      cwd: surface.cwd ?? sessionRoot,
    });
    const promptFile = policy.promptFile
      ? promptFileSection({
          profile: headerProfile,
          declaredPath: policy.promptFile,
          sourceRevision,
        })
      : undefined;
    fileUnavailable = promptFile?.available === false;
    return composePromptSection({
      headerProfile,
      resolution,
      promptFileText: promptFile?.text,
    });
  }
  return {
    promptSection,
    /**
     * Whether the last section composed says its profile's prompt file is
     * unavailable; `false` before the first.
     */
    isPromptFileUnavailable: () => fileUnavailable,
  };
}

/** A prompt file to read, and the source loaded when its path was read. */
type DeclaredPromptFile = Omit<
  Parameters<ReadPromptFile>[0],
  "sourceRevision"
> & {
  readonly sourceRevision: SessionState["profileConfigRevision"];
};

/**
 * One session's reader of prompt files: the file's text, or what the host's
 * policy makes of a failure. A failure is reported once, however many prompts
 * meet it, until a prompt file is read again or the failure's message
 * changes. A turn under a profile with no prompt file reads none, so it does
 * not end the episode.
 */
function createPromptFileSection({
  packageRoot,
  readPromptFile,
  onPromptFileFailure,
  home,
}: {
  readonly packageRoot: string;
  readonly readPromptFile: ReadPromptFile | undefined;
  readonly onPromptFileFailure: PromptFileFailurePolicy;
  readonly home: RuntimeInputs["home"];
}): (declared: DeclaredPromptFile) => {
  readonly text: string;
  readonly available: boolean;
} {
  let lastReported: string | undefined;
  const read = ({
    profile,
    declaredPath,
    sourceRevision,
  }: DeclaredPromptFile): string => {
    if (readPromptFile === undefined || !isUserDeclaredPath({ declaredPath }))
      return readRuntimePromptFile({
        profile,
        declaredPath,
        allowPackageRelative: true,
        packageRoot,
        home,
      });
    if (sourceRevision === undefined)
      throw new Error(
        `The prompt file of profile '${profile}' was declared by no profile source the engine loaded`,
      );
    return readPromptFile({ profile, declaredPath, sourceRevision }).trim();
  };
  return (declared) => {
    try {
      const text = read(declared);
      lastReported = undefined;
      return { text, available: true };
    } catch (error) {
      if (
        onPromptFileFailure.kind === "fail" ||
        !(error instanceof ProfilePromptFileError)
      )
        throw error;
      if (error.message !== lastReported) onPromptFileFailure.report({ error });
      lastReported = error.message;
      return { text: guardPromptLines.promptFileUnavailable, available: false };
    }
  };
}

function composePromptSection<TPrepared extends PreparedSandboxSummary>({
  headerProfile,
  resolution,
  promptFileText,
}: {
  readonly headerProfile: ProfileName;
  readonly resolution: SandboxResolution<TPrepared>;
  /** `undefined` when the profile declares no prompt file. */
  readonly promptFileText: string | undefined;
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

  if (promptFileText !== undefined) promptSections.push(promptFileText);

  return promptSections.join("\n\n");
}
