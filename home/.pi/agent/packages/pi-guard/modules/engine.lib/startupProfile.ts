import type { PolicyConfig } from "../policyHelpers";
import { invalidSubagentProfilePrefix } from "./constants";
import type { ProfileName } from "./types";

/** The CLI flag a launcher uses to request a startup profile. */
export const startupProfileFlagName = "guard-profile" as const;

/**
 * What a harness reports for the launch flag. The compiler checks that Pi's
 * flag value fits this where guard.ts supplies `readStartupProfileRequest`.
 */
export type StartupProfileRequest = string | boolean | undefined;

/** Why a --guard-profile value is refused. */
export const startupProfileErrors = {
  unknown: ({ profile }: { readonly profile: string }) =>
    `Unknown --${startupProfileFlagName} '${profile}'.`,
  conflict: ({
    profile,
    authoritative,
  }: {
    readonly profile: string;
    readonly authoritative: string;
  }) =>
    `--${startupProfileFlagName} '${profile}' conflicts with authoritative PI_SUBAGENT_PROFILE '${authoritative}'.`,
} as const;

/** Validate the launch request against the exact snapshot adopted by the guard. */
export function resolveStartupProfile({
  profile,
  config,
  subagentProfile,
}: {
  readonly profile: StartupProfileRequest;
  readonly config: PolicyConfig;
  readonly subagentProfile?: string;
}): ProfileName | undefined {
  if (profile === undefined) return undefined;
  if (typeof profile !== "string" || !profile || profile !== profile.trim())
    throw new Error(
      `--${startupProfileFlagName} requires a nonempty exact profile name.`,
    );
  if (!Object.hasOwn(config.profiles, profile))
    throw new Error(
      `${startupProfileErrors.unknown({ profile })} Available: ${Object.keys(config.profiles).join(", ")}`,
    );
  const authoritative = subagentProfile?.trim();
  if (authoritative && !Object.hasOwn(config.profiles, authoritative))
    throw new Error(
      invalidSubagentProfilePrefix({
        profile: authoritative,
        available: Object.keys(config.profiles),
      }),
    );
  if (authoritative && authoritative !== profile)
    throw new Error(startupProfileErrors.conflict({ profile, authoritative }));
  return profile;
}
