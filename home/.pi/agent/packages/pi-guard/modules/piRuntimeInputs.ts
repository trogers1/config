import { homedir } from "node:os";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseRuntimeInputs, type RuntimeInputs } from "./runtimeInputs";

/**
 * The runtime inputs of this Pi process, read once when Guard loads: the
 * only place Guard asks Pi for its agent directory.
 */
export const piRuntimeInputs: RuntimeInputs = parseRuntimeInputs({
  unverifiedInputs: { home: homedir(), agentDir: getAgentDir() },
});
