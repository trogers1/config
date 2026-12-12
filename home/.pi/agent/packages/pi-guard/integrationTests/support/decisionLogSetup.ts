import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { decisionLogDirectoryEnvironmentVariable } from "../../modules/sessionLineage";

// Every test file records decisions into its own private directory, never the
// user's real ~/.pi/agent/pi-guard-decisions.
const parent = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-decisions-"));
process.env[decisionLogDirectoryEnvironmentVariable] = path.join(
  parent,
  "decisions",
);

afterAll(() => {
  fs.rmSync(parent, { recursive: true, force: true });
});
