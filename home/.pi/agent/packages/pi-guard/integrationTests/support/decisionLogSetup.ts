import fs from "node:fs";
import { afterAll } from "vitest";
import { decisionLogTestParent } from "./decisionLogDirectory";

// Every test file records decisions into its own private directory. A killed
// run with the same process id may have left one behind.
fs.rmSync(decisionLogTestParent, { recursive: true, force: true });
fs.mkdirSync(decisionLogTestParent, { mode: 0o700 });

afterAll(() => {
  fs.rmSync(decisionLogTestParent, { recursive: true, force: true });
});
