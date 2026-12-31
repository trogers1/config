import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type RuntimeInputs } from "../../modules/core.lib";
import { type BuiltinProfileName } from "../../modules/policyHelpers";
import { builtinPolicyConfig } from "../../modules/profiles.lib";
import { type StoreFiles } from "./auditedStore";

// Where the daemon's store keeps its prompt files, worked out here from the
// documented layout, not by the daemon's own code.

/** The name of a prompt file's text: its sha256, in hex. */
export const promptRevision = ({ content }: { readonly content: string }) =>
  createHash("sha256").update(content).digest("hex");

/** The stored copy of a prompt file with this text. */
export const promptCopyPath = ({
  layout,
  content,
}: {
  readonly layout: Pick<StoreFiles, "promptsDirectory">;
  readonly content: string;
}) => path.join(layout.promptsDirectory, `${promptRevision({ content })}.md`);

/** A profile file in which one profile, `team-<n>`, declares each path. */
export const sourceDeclaring = ({
  paths,
}: {
  readonly paths: readonly string[];
}): string =>
  JSON.stringify({
    profiles: Object.fromEntries(
      paths.map((promptFile, index) => [
        `team-${index}`,
        { description: "Prompted", extends: ["builtin:default"], promptFile },
      ]),
    ),
  });

/** A built-in profile whose prompt file ships with the package. */
export function shippedPromptFile({
  runtime,
}: {
  readonly runtime: RuntimeInputs;
}) {
  const profile = "builtin:tests-only" satisfies BuiltinProfileName;
  const shippedPath = builtinPolicyConfig({ runtime }).profiles[profile].policy
    .promptFile;
  if (typeof shippedPath !== "string")
    throw new Error(`${profile} ships no prompt file`);
  return { profile, shippedPath };
}

/** The prompt index, as it is on disk. */
export const storedPrompts = ({
  layout,
}: {
  readonly layout: Pick<StoreFiles, "promptIndex">;
}): unknown => JSON.parse(fs.readFileSync(layout.promptIndex, "utf8"));
