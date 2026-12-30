import {
  decideBashCommand as decideBashCommandIn,
  emptyPathPolicyState,
} from "../../modules/core.lib";

/**
 * The Bash command-rule stage alone, for a test whose rules expand no `~`:
 * the state no session loaded, so a `~` rule `cwd` throws instead of
 * resolving under some other session's home.
 */
export function decideBashCommand(
  request: Omit<Parameters<typeof decideBashCommandIn>[0], "pathState">,
): ReturnType<typeof decideBashCommandIn> {
  return decideBashCommandIn({ pathState: emptyPathPolicyState(), ...request });
}
