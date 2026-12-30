import { invalidPermissionsReason } from "./constants";

/**
 * Why the user's own `!` Bash must not run on this configuration, if it must
 * not. A failed refresh blocks even with no recorded reason: the decision
 * is made on a configuration Guard could not confirm.
 */
export function userBashConfigurationBlock({
  refreshed,
  configurationErrorReason,
}: {
  readonly refreshed: boolean;
  readonly configurationErrorReason: string | undefined;
}): string | undefined {
  if (!refreshed) return configurationErrorReason ?? invalidPermissionsReason;
  if (configurationErrorReason) return configurationErrorReason;
  return undefined;
}
