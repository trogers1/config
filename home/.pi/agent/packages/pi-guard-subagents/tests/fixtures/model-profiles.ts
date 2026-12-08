import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	MODEL_PROFILES_FILE,
	readModelProfiles,
	type ModelProfile,
	type ModelProfiles,
} from "../../extensions/model-profiles.ts";

/** Every tier on one model, for tests that do not exercise profile selection. */
export function singleModelProfile({ model }: { model: string }): ModelProfile {
	return { main: model, default: model, fast: model, review: model, opencode: "unused/opencode" };
}

/** Publish profiles to a Pi agent directory, validated by the production parser. */
export function writeModelProfiles({ agentDir, profiles }: { agentDir: string; profiles: ModelProfiles }): void {
	const file = join(agentDir, MODEL_PROFILES_FILE);
	writeFileSync(file, JSON.stringify(profiles));
	readModelProfiles({ file });
}
