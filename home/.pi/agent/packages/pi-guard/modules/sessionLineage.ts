/**
 * Environment the subagent launcher and pi-guard share. Kept dependency-free
 * so the launcher can import it.
 */

/** The child's own session id, set by the launcher. */
export const subagentSessionEnvironmentVariable = "PI_SUBAGENT_SESSION_ID";

/** Names the launching session in a child's decision-log records. */
export const parentSessionEnvironmentVariable = "PI_SUBAGENT_PARENT_SESSION_ID";

/**
 * Test-only override of the decision-log directory. The launcher removes it
 * from every child, which would otherwise inherit it from the tmux server.
 */
export const decisionLogDirectoryEnvironmentVariable =
  "PI_GUARD_DECISION_LOG_DIR";
