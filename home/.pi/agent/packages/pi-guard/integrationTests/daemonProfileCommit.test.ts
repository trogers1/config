import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AuditLog } from "../daemon/auditLog";
import { type HandlerConnection } from "../daemon/handler";
import {
  handleProfileCommit,
  storeChangeMessages,
} from "../daemon/storeChange";
import { handleStoreReview } from "../daemon/storeReview";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import {
  auditLogFullMessage,
  breakManifest,
  interceptedStore,
  usableStatus,
} from "./support/auditedStore";
import {
  importSource,
  teamPolicySource,
  teamProfile,
} from "./support/devDaemon";
import { failWriteOf } from "./support/failingFiles";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { promptCopyPath, storedPrompts } from "./support/promptFiles";
import { commitRequest, reviewRequest } from "./support/storeApprover";

// What an approver is answered when the commit of a draft fails part way, and
// what is left, through the real handlers, store and audit log in this
// process. Test doubles: a hook ahead of the audit log's `append` fails one
// record or breaks the store's files, and `fs.writeFileSync` fails for one
// text, as a full disk would make it. None can be timed from outside.

const { defaultProfile } = builtinPolicyConfig({
  runtime: piRuntimeInputs({}),
});
const declaredPath = "/declared/team.md";
const source = teamPolicySource({ promptFile: declaredPath });
const oldText = "The old guidance.";
const newText = "The new guidance.";

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

/** A reviewed draft that renames the team's profile and changes its prompt. */
async function reviewedDraft() {
  const real = await inProcessAdapterConnection({ directories });
  audits.push(real.audit);
  const { layout, stateRoot } = real;
  importSource({
    stateRoot,
    source,
    prompts: [{ declaredPath, content: oldText }],
  });
  const { audit, store, interceptAppend } = interceptedStore({
    stateRoot,
    log: real.audit,
    approvers: real.connection.services.approvers,
  });
  const connection: HandlerConnection = {
    ...real.connection,
    role: "approver",
    services: { ...real.connection.services, audit, store },
  };
  const reviewed = handleStoreReview({
    request: reviewRequest({
      change: {
        kind: "draft",
        draft: {
          mode: "edit",
          originalName: teamProfile,
          name: "crew",
          definition: {
            description: "Crew",
            extends: [defaultProfile],
            promptFile: declaredPath,
          },
        },
        prompts: [{ declaredPath, content: newText }],
      },
    }),
    connection,
  });
  if (!reviewed.ok) throw new Error(JSON.stringify(reviewed));
  const request = commitRequest({ review: reviewed.result });
  const promptsBefore = storedPrompts({ layout });
  return {
    layout,
    store,
    interceptAppend,
    commit: () => handleProfileCommit({ request, connection }),
    expectOldState: () => {
      expect(fs.readFileSync(layout.profilesFile, "utf8")).toBe(source);
      expect(storedPrompts({ layout })).toEqual(promptsBefore);
      expect(
        fs.readFileSync(promptCopyPath({ layout, content: oldText }), "utf8"),
      ).toBe(oldText);
      expect(store.state()).toStrictEqual(usableStatus({ source }));
    },
  };
}

describe("a draft's commit that fails part way", () => {
  it("leaves the old source and prompt text, and the review, when it cannot be recorded", async () => {
    const { interceptAppend, commit, expectOldState } = await reviewedDraft();
    interceptAppend(({ event }) => {
      if (event.kind === "store.committed")
        throw new Error(auditLogFullMessage);
    });

    expect(commit()).toMatchObject({
      ok: false,
      error: { code: "internal_error" },
    });

    expectOldState();
    interceptAppend(() => undefined);
    expect(commit()).toMatchObject({ ok: true });
  });

  it("leaves the old source and prompt text, and the review, when the new text cannot be written", async () => {
    const { commit, expectOldState } = await reviewedDraft();
    const full = failWriteOf({ content: newText });

    expect(commit()).toMatchObject({
      ok: false,
      error: { code: "internal_error" },
    });

    expectOldState();
    full.mockRestore();
    expect(commit()).toMatchObject({ ok: true });
  });

  it("answers store_change_unrecorded when the manifest cannot be written, and spends the review", async () => {
    const { layout, store, interceptAppend, commit } = await reviewedDraft();
    interceptAppend(({ event }) => {
      if (event.kind === "store.committed") breakManifest({ layout });
    });

    expect(commit()).toMatchObject({
      ok: false,
      error: {
        code: "store_change_unrecorded",
        message: storeChangeMessages.unrecorded,
      },
    });

    expect(store.state()).toMatchObject({ status: "failed" });
    expect(commit()).toMatchObject({
      ok: false,
      error: { code: "unknown_review" },
    });
  });
});
