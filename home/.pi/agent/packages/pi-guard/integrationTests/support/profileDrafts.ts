import fs from "node:fs";
import { type PromptContent } from "../../daemon/promptStore";
import { type ProfileAuthoringDraft } from "../../modules/core.lib";
import { guardLayoutFor } from "../../modules/guardLayout";
import { parseOrThrow } from "../../modules/policyHelpers";
import { protocolMethods, type MethodParams } from "../../modules/protocol.lib";
import { type DaemonClient } from "./daemonClient";
import { approverOn, importSource, startApprovingDaemon } from "./devDaemon";
import { ask, openDraftRequest } from "./storeApprover";

// Drafts of profiles over the approver's socket, against a real daemon.

/** Each test resolves several policies in the daemon, about 1 s for the first. */
export const draftTestTimeoutMs = 90_000;

/**
 * A daemon whose store holds `source`, or nothing yet, and an approver on it.
 * Call it inside a test.
 */
export async function storeHolding({
  source,
  prompts,
}: Partial<
  Pick<Parameters<typeof importSource>[0], "source" | "prompts">
> = {}) {
  const target = await startApprovingDaemon();
  const { stateRoot } = target;
  if (source !== undefined) importSource({ stateRoot, source, prompts });
  const files = guardLayoutFor({ stateRoot });
  return {
    target,
    files,
    approver: await approverOn({ target }),
    installed: () => fs.readFileSync(files.profilesFile, "utf8"),
  };
}

/** Open a draft that is expected to open. */
export async function open({
  approver,
  ...params
}: MethodParams<"profile.openDraft"> & { readonly approver: DaemonClient }) {
  const answer = await ask({ approver, message: openDraftRequest(params) });
  return parseOrThrow({
    unverifiedData:
      answer.type === "response" && answer.ok ? answer.result : answer,
    schema: protocolMethods["profile.openDraft"].result,
    message: "a profile.openDraft result",
  });
}

export const draftChange = ({
  draft,
  prompts = [],
}: {
  readonly draft: ProfileAuthoringDraft;
  readonly prompts?: PromptContent[];
}) => ({ kind: "draft", draft, prompts }) as const;
