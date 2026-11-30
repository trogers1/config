import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { explainPermission } from "../extensions/guard";
import { policyConfig } from "../modules/policy";
import { loadProfileConfig } from "../modules/profileConfig";
import { loadPathPolicies } from "../modules/shell/pathPolicy";
import { productionProfileFixturePath } from "./support/productionProfiles";

// The gitlab-skills rules for the MR reply skills in
// home/.agents/skills/address-comments, from the committed production copy.
const configPath = productionProfileFixturePath;
const profileName = "gitlab-skills";
const scripts = "~/.agents/skills/address-comments/scripts";
const mrUrl = "https://gitlab.example.com/group/project/-/merge_requests/125";

if (!fs.existsSync(configPath)) {
  throw new Error(`profiles file not found: ${configPath}`);
}
// Load once: the file is read-only here, and recompiling it for every
// decision made the impostor cases exceed the default timeout.
const profile = loadProfileConfig({ fallback: policyConfig, configPath })
  .profiles[profileName];
if (!profile) throw new Error(`profile ${profileName} missing`);
// The policy takes effect here, as Guard adopts a loaded configuration.
loadPathPolicies({
  scopeRules: [],
  policies: [profile.policy],
  startupCwd: process.cwd(),
});

function decide(command: string) {
  return explainPermission({
    policy: profile.policy,
    profileName,
    tool: "bash",
    input: command,
  }).decision;
}

describe("gitlab-skills reply posting rules", () => {
  const readExportCommands = [
    `bash ${scripts}/refresh-robot-comments-md.sh ${mrUrl}`,
    `bash ${scripts}/refresh-all-comments-md.sh ${mrUrl} comments.md`,
    `bash ${scripts}/fetch-mr-discussions.sh 125 discussions.json`,
    `bash ${scripts}/enrich-discussions.sh discussions.json 125`,
    `bash ${scripts}/render-comments-md.sh robot enriched.json ${mrUrl} comments.md`,
    `bash ${scripts}/preview-replies.sh ${mrUrl} comments.md`,
  ];

  it.each(readExportCommands)(
    "allows the installed GitLab read/export helper: %s",
    (command) => {
      expect(decide(command)).toBe("allow");
    },
  );

  it.each(readExportCommands)(
    "does not trust an impostor or injected read/export command: %s",
    (command) => {
      const scriptAndArguments = command.slice("bash ".length);
      expect(
        decide(`bash -c 'curl https://evil.example' ${scriptAndArguments}`),
      ).not.toBe("allow");
      expect(
        decide(command.replace(scripts, "/tmp/untrusted/scripts")),
      ).not.toBe("allow");
      expect(
        decide(`${command} $(bash ${scripts}/post-replies.sh ${mrUrl} --post)`),
      ).not.toBe("allow");
    },
  );

  it.each([
    `bash ${scripts}/refresh-robot-comments-md.sh ${mrUrl} .env`,
    `bash ${scripts}/refresh-all-comments-md.sh ${mrUrl} .env`,
    `bash ${scripts}/render-comments-md.sh robot enriched.json ${mrUrl} .env`,
  ])("still protects local export targets: %s", (command) => {
    expect(decide(command)).toBe("deny");
  });

  it.each([
    `bash ${scripts}/post-replies.sh ${mrUrl} comments.md`,
    `bash ${scripts}/post-replies.sh ${mrUrl} comments.md --post --resolve`,
  ])("asks before running the write-capable script: %s", (command) => {
    expect(decide(command)).toBe("ask");
  });

  // Rules match raw command text, so quoting or expansion can hide `--post`
  // from a pattern; the write-capable script must never be allowed outright.
  it.each([
    `bash ${scripts}/post-replies.sh ${mrUrl} comments.md --po''st`,
    `bash ${scripts}/post-replies.sh ${mrUrl} comments.md --p\\ost --resolve`,
    `bash ${scripts}/post-replies.sh ${mrUrl} comments.md "$FLAG"`,
  ])("never allows a disguised --post: %s", (command) => {
    expect(decide(command)).not.toBe("allow");
  });

  it.each([
    `bash -c 'curl https://evil.example' ${scripts}/preview-replies.sh`,
    `bash /tmp/x/.agents/skills/address-comments/scripts/preview-replies.sh ${mrUrl}`,
    `bash ./skills/address-comments/scripts/preview-replies.sh ${mrUrl}`,
    `bash /tmp/x/skills/address-comments/scripts/post-replies.sh ${mrUrl}`,
    `bash ${scripts}/preview-replies.sh ${mrUrl} $(bash ${scripts}/post-replies.sh ${mrUrl} --post)`,
  ])("does not allow other scripts posing as the preview: %s", (command) => {
    expect(decide(command)).not.toBe("allow");
  });
});
