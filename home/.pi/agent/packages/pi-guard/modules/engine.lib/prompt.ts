import type { RuntimeInputs } from "../core.lib/index";
import type { ProfilePolicy } from "../policyHelpers";
import { readRuntimePromptFile } from "../profilePromptFile";
import { guardPromptLines } from "./constants";
import type { createProfileAdoption, createProfileRefresh } from "./profiles";
import type {
  createSandboxSession,
  PreparedSandboxSummary,
  SandboxResolution,
} from "./sandbox";
import type { SessionState } from "./state";
import type { ProfileName, SessionSurface } from "./types";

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
  readonly home: RuntimeInputs["home"];
}) {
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
      packageRoot,
      home,
    });
  };
}

function composePromptSection<TPrepared extends PreparedSandboxSummary>({
  headerProfile,
  policy,
  resolution,
  packageRoot,
  home,
}: {
  readonly headerProfile: ProfileName;
  readonly policy: ProfilePolicy;
  readonly resolution: SandboxResolution<TPrepared>;
  readonly packageRoot: string;
  readonly home: RuntimeInputs["home"];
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
      readRuntimePromptFile({
        profile: headerProfile,
        declaredPath: policy.promptFile,
        allowPackageRelative: true,
        packageRoot,
        home,
      }),
    );
  }

  return promptSections.join("\n\n");
}
