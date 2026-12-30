import path from "node:path";

// The harnesses this daemon serves. `session.register`'s `harness` is a
// client-sent label, so it only selects an entry here: whatever the harness
// would otherwise claim about its own directories steers policy (its agent
// directory is read-allowed and its credentials denied), so the daemon
// derives them from the home it was configured with, never from the client.

type AgentDirectory = ({ home }: { readonly home: string }) => string;

const agentDirectories = {
  /**
   * Pi's default agent directory. A Pi that uses `PI_CODING_AGENT_DIR`
   * reports that directory in `session.register`'s `agentDir`, which only
   * adds its credential deny (P-1); the read allows stay on this default.
   */
  pi: ({ home }) => path.join(home, ".pi", "agent"),
} as const satisfies Record<string, AgentDirectory>;

type HarnessName = keyof typeof agentDirectories;

/** The `harness` label has no entry in this daemon. */
export class HarnessUnsupportedError extends Error {
  readonly harness: string;

  constructor({ harness }: { readonly harness: string }) {
    super(
      `The daemon has no mapping for harness '${harness}' (supported: ${Object.keys(agentDirectories).join(", ")})`,
    );
    this.name = "HarnessUnsupportedError";
    this.harness = harness;
  }
}

function isHarnessName(candidate: {
  readonly harness: string;
}): candidate is { readonly harness: HarnessName } {
  return Object.hasOwn(agentDirectories, candidate.harness);
}

/** The harness's agent directory under `home`, or `HarnessUnsupportedError`. */
export function agentDirectoryFor({
  harness,
  home,
}: {
  readonly harness: string;
  readonly home: string;
}): string {
  const candidate = { harness };
  if (!isHarnessName(candidate)) throw new HarnessUnsupportedError({ harness });
  return agentDirectories[candidate.harness]({ home });
}
