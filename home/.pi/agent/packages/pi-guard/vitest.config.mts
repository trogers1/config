import { defineConfig } from "vitest/config";
import { postureEnvironmentVariable } from "./modules/posture";

export default defineConfig({
  test: {
    // A session posture is inherited by every child process, including a
    // test run started from a postured session; tests must start without one.
    // An inherited CDPATH makes Guard treat every bare relative `cd` as
    // unknown; tests that need it set it themselves. Bash ignores an empty one.
    env: { [postureEnvironmentVariable]: "", CDPATH: "" },
    // Many tests start real processes, sandboxes and harness sessions. The
    // 5 s / 10 s defaults fail them at random on a loaded machine; a real
    // hang still fails, only later.
    testTimeout: 30_000,
    setupFiles: ["./integrationTests/support/decisionLogSetup.ts"],
    hookTimeout: 60_000,
  },
});
