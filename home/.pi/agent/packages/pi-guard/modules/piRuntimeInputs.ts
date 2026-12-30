import { homedir } from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { defaultStateRoot, guardProtectedPaths } from "./guardLayout";
import { parseRuntimeInputs, type RuntimeInputs } from "./runtimeInputs";

/**
 * The runtime inputs of this Pi process as it stands when this is called:
 * the only place Guard asks Pi for its agent directory or the process for
 * its home and working directory. Guard's extension calls it once, when Pi
 * loads it at startup, so the session root (D18) is the directory Pi
 * started in and every `~` in the session expands under one home.
 */
export function piRuntimeInputs({}: Record<never, never>): RuntimeInputs {
  const home = homedir();
  // An unusable home is reported by parseRuntimeInputs, which names the
  // field; resolving here keeps the layout from failing first.
  const stateRoot = defaultStateRoot({ home: path.resolve(home) });
  return parseRuntimeInputs({
    unverifiedInputs: {
      home,
      agentDir: getAgentDir(),
      sessionRoot: process.cwd(),
      guardPaths: guardProtectedPaths({ stateRoot }),
      // Pi's agent directory is `agentDir` itself: nothing else to report.
      reportedAgentDirs: [],
    },
  });
}
