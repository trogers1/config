import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadProfileConfigSnapshot } from "./profileConfig";
import { piRuntimeInputs } from "./piRuntimeInputs";
import {
  resolveStartupProfile,
  startupProfileErrors,
  startupProfileFlagName,
} from "./engine.lib";

export { resolveStartupProfile, startupProfileErrors };

export const startupProfileFlag = {
  name: startupProfileFlagName,
  options: {
    type: "string",
    description: "Initial pi-guard profile (switchable with /profile-select)",
  },
} satisfies {
  name: string;
  options: Parameters<ExtensionAPI["registerFlag"]>[1];
};

/** Read-only launcher preflight. Does not load extensions, models, or sessions. */
export function validateStartupProfile({
  profile,
  configPath = process.env.PI_GUARD_PROFILE_CONFIG?.trim() || undefined,
  subagentProfile = process.env.PI_SUBAGENT_PROFILE,
}: {
  readonly profile: string;
  readonly configPath?: string;
  readonly subagentProfile?: string;
}): string {
  const { config } = loadProfileConfigSnapshot({
    runtimeInputs: piRuntimeInputs({}),
    configPath,
    lintConflicts: false,
  });
  const selected = resolveStartupProfile({ profile, config, subagentProfile });
  if (selected === undefined)
    throw new Error("Startup profile is required for preflight.");
  return selected;
}
