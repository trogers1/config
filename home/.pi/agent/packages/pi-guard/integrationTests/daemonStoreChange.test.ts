import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readAuditLog, type AuditLog } from "../daemon/auditLog";
import { type AuditEvent } from "../daemon/auditRecords";
import { privateFileMode } from "../daemon/durableFiles";
import { type HandlerConnection } from "../daemon/handler";
import {
  handleStoreImport,
  handleStoreRestore,
  storeChangeMessages,
} from "../daemon/storeChange";
import { handleStoreReview } from "../daemon/storeReview";
import { profileSourceRevision } from "../modules/core.lib";
import { type EventMessage, type MethodParams } from "../modules/protocol.lib";
import {
  auditLogFullMessage,
  breakManifest,
  interceptedStore,
  storeChanged,
  usableStatus,
} from "./support/auditedStore";
import { importSource, teamPolicySource } from "./support/devDaemon";
import { failRenameTo, failWriteOf } from "./support/failingFiles";
import { inProcessAdapterConnection } from "./support/inProcessConnection";
import { recordingApprover } from "./support/recordingApprover";
import {
  importRequest,
  restoreRequest,
  reviewRequest,
} from "./support/storeApprover";

// What an approver is answered when an import or a restore fails part way,
// through the real review, import and restore handlers, store and audit log
// in this process. Test doubles: a hook ahead of the audit log's `append`
// fails one record, or breaks the store's files between two of its steps, and
// `fs.writeFileSync` or `fs.renameSync` fails for one file, as a full or
// failing disk would make it.
// None can be timed from outside a daemon process.

const first = teamPolicySource();
const second = `${first}\n`;
const third = `${first}\n\n`;

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

/** An approver's connection to a store at `second`, with `first` its backup. */
async function reviewing() {
  const real = await inProcessAdapterConnection({ directories });
  audits.push(real.audit);
  const { layout, stateRoot } = real;
  for (const source of [first, second]) importSource({ stateRoot, source });
  const { approvers } = real.connection.services;
  const { audit, store, interceptAppend } = interceptedStore({
    stateRoot,
    log: real.audit,
    approvers,
  });
  const events: EventMessage[] = [];
  approvers.connect(recordingApprover({ events }));
  const connection: HandlerConnection = {
    ...real.connection,
    role: "approver",
    services: { ...real.connection.services, audit, store },
  };
  const review = ({
    change,
  }: {
    readonly change: MethodParams<"store.review">["change"];
  }) => {
    const answer = handleStoreReview({
      request: reviewRequest({ change }),
      connection,
    });
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    return answer.result;
  };
  /** Fail the record of `kind`, once. */
  const failRecord = ({ kind }: { readonly kind: AuditEvent["kind"] }) => {
    let failed = false;
    interceptAppend(({ event }) => {
      if (event.kind !== kind || failed) return;
      failed = true;
      throw new Error(auditLogFullMessage);
    });
  };
  return {
    connection,
    layout,
    store,
    events,
    review,
    failRecord,
    interceptAppend,
  };
}

describe("a store change that fails part way", () => {
  it("answers store_change_unrecorded when the manifest cannot be written, leaving a failed store and no review", async () => {
    const { connection, layout, store, events, review, interceptAppend } =
      await reviewing();
    const reviewed = review({ change: { kind: "import", source: third } });
    interceptAppend(({ event }) => {
      if (event.kind === "store.imported") breakManifest({ layout });
    });
    const request = importRequest({ review: reviewed });

    expect(handleStoreImport({ request, connection })).toMatchObject({
      ok: false,
      error: {
        code: "store_change_unrecorded",
        message: storeChangeMessages.unrecorded,
      },
    });

    const failed = { status: "failed", code: "manifest_invalid" } as const;
    expect(store.state()).toStrictEqual(failed);
    expect(events).toStrictEqual([storeChanged({ store: failed })]);
    expect(handleStoreImport({ request, connection })).toMatchObject({
      ok: false,
      error: { code: "unknown_review" },
    });
  });

  it("writes nothing and keeps the review when the change cannot be recorded", async () => {
    const { connection, layout, review, failRecord } = await reviewing();
    const reviewed = review({ change: { kind: "import", source: third } });
    failRecord({ kind: "store.imported" });
    const request = importRequest({ review: reviewed });

    expect(handleStoreImport({ request, connection })).toMatchObject({
      ok: false,
      error: { code: "internal_error" },
    });

    expect(fs.readFileSync(layout.profilesFile, "utf8")).toBe(second);
    expect(fs.readFileSync(layout.profilesBackup, "utf8")).toBe(first);
    expect(handleStoreImport({ request, connection })).toMatchObject({
      ok: true,
      result: { revision: reviewed.candidateRevision },
    });
  });

  it("keeps the backup and the review when a restore's source cannot be written", async () => {
    const { connection, layout, store, events, review } = await reviewing();
    const reviewed = review({ change: { kind: "restore" } });
    const full = failWriteOf({ content: first });
    const request = restoreRequest({ review: reviewed });

    expect(handleStoreRestore({ request, connection })).toMatchObject({
      ok: false,
      error: { code: "internal_error" },
    });

    expect(fs.readFileSync(layout.profilesBackup, "utf8")).toBe(first);
    expect(store.state()).toStrictEqual(usableStatus({ source: second }));
    expect(events).toStrictEqual([]);
    full.mockRestore();
    expect(handleStoreRestore({ request, connection })).toMatchObject({
      ok: true,
      result: { revision: reviewed.candidateRevision },
    });
  });

  it("warns that a restore which failed part way made the replaced source the backup", async () => {
    const { connection, layout, review, interceptAppend } = await reviewing();
    const reviewed = review({ change: { kind: "restore" } });
    interceptAppend(({ event }) => {
      if (event.kind === "store.restored") breakManifest({ layout });
    });

    expect(
      handleStoreRestore({
        request: restoreRequest({ review: reviewed }),
        connection,
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "store_change_unrecorded",
        message: storeChangeMessages.unrecordedRestore,
      },
    });

    // Until the directory is moved by hand, nothing can be reviewed.
    fs.rmdirSync(layout.storeManifest);
    // The obvious retry would install what the restore was to replace.
    expect(review({ change: { kind: "restore" } }).candidateRevision).toBe(
      profileSourceRevision({ source: second }),
    );
  });

  it("asks for a restart when only the recovery could not be recorded", async () => {
    const { connection, layout, review, failRecord } = await reviewing();
    fs.appendFileSync(layout.profilesFile, "\n");
    const reviewed = review({ change: { kind: "import", source: first } });
    failRecord({ kind: "store.recovered" });

    expect(
      handleStoreImport({
        request: importRequest({ review: reviewed }),
        connection,
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "store_change_unrecorded",
        message: storeChangeMessages.recoveryUnrecorded,
      },
    });
    expect(fs.readFileSync(layout.profilesFile, "utf8")).toBe(first);
  });

  it("drops the review of an unreadable source it moved and put back, and says so", async () => {
    const { connection, layout, review } = await reviewing();
    fs.rmSync(layout.profilesFile);
    fs.symlinkSync(layout.profilesBackup, layout.profilesFile);
    const change = { kind: "import", source: third } as const;
    const request = importRequest({ review: review({ change }) });
    failRenameTo({ filePath: layout.profilesFile, firstOnly: true });

    expect(handleStoreImport({ request, connection })).toMatchObject({
      ok: false,
      error: {
        code: "internal_error",
        message: storeChangeMessages.notInstalledReviewAgain,
      },
    });

    expect(fs.readlinkSync(layout.profilesFile)).toBe(layout.profilesBackup);
    expect(handleStoreImport({ request, connection })).toMatchObject({
      ok: false,
      error: { code: "unknown_review" },
    });
    expect(
      handleStoreImport({
        request: importRequest({ review: review({ change }) }),
        connection,
      }),
    ).toMatchObject({ ok: true });
  });
});

describe("a directory in the manifest's place", () => {
  it("is named by a review and by both commits, which write nothing", async () => {
    const { connection, layout, review } = await reviewing();
    const reviewAnswer = () =>
      handleStoreReview({
        request: reviewRequest({ change: { kind: "import", source: third } }),
        connection,
      });
    const answers = [
      () => {
        const request = importRequest({
          review: review({ change: { kind: "import", source: third } }),
        });
        return () => handleStoreImport({ request, connection });
      },
      () => {
        const request = restoreRequest({
          review: review({ change: { kind: "restore" } }),
        });
        return () => handleStoreRestore({ request, connection });
      },
      () => reviewAnswer,
    ];
    for (const prepare of answers) {
      const answer = prepare();
      const manifest = fs.readFileSync(layout.storeManifest);
      breakManifest({ layout });
      const message: unknown = expect.stringContaining(layout.storeManifest);

      expect(answer()).toMatchObject({
        ok: false,
        error: { code: "internal_error", message },
      });

      expect(fs.readFileSync(layout.profilesFile, "utf8")).toBe(second);
      expect(fs.readFileSync(layout.profilesBackup, "utf8")).toBe(first);
      expect(fs.readdirSync(layout.storeManifest)).toEqual([]);
      fs.rmdirSync(layout.storeManifest);
      fs.writeFileSync(layout.storeManifest, manifest, {
        mode: privateFileMode,
      });
    }
    // The store's failures and recoveries are recorded, and no change is.
    const { records } = readAuditLog({ directory: layout.auditDirectory });
    expect(
      records.filter(
        ({ kind }) =>
          kind === "store.imported" ||
          kind === "store.restored" ||
          kind === "store.change_undone",
      ),
    ).toEqual([]);
    expect(reviewAnswer()).toMatchObject({ ok: true });
  });
});

describe("a restore whose backup went away after its review", () => {
  it("answers backup_unavailable, and keeps the review for the backup's return", async () => {
    const { connection, layout, review } = await reviewing();
    const request = restoreRequest({
      review: review({ change: { kind: "restore" } }),
    });
    fs.rmSync(layout.profilesBackup);

    expect(handleStoreRestore({ request, connection })).toMatchObject({
      ok: false,
      error: { code: "backup_unavailable" },
    });

    expect(fs.readFileSync(layout.profilesFile, "utf8")).toBe(second);
    fs.writeFileSync(layout.profilesBackup, first, { mode: privateFileMode });
    expect(handleStoreRestore({ request, connection })).toMatchObject({
      ok: true,
    });
  });
});
