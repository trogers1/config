import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The launching session id buildChildCommand tests pass. */
export const parentSessionId = "parent-session";

export function makeTmpDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}
