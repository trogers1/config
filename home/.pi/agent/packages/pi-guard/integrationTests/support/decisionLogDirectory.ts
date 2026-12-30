import os from "node:os";
import path from "node:path";
import { setDecisionLogDirectoryForTesting } from "../../modules/decisionLog";

/**
 * This test process's own directory, never the user's real decision log. The
 * process id keeps it the same across module reloads and separate per test
 * file, because Vitest's `forks` pool runs one file at a time per process.
 */
export const decisionLogTestParent = path.join(
  os.tmpdir(),
  `pi-guard-decisions-${process.pid}`,
);

// Applied on load, not once per process: `vi.resetModules()` gives a test a
// fresh decision log, and the extension harness reloads this file with it.
setDecisionLogDirectoryForTesting({
  directory: path.join(decisionLogTestParent, "decisions"),
});
