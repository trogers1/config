import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { type AuditLog } from "../daemon/auditLog";
import { askSeparatorBytes, pendingAskViewBudget } from "../daemon/limits";
import {
  UnsafeDirectoryError,
  privateDirectoryMode,
} from "../daemon/runDirectory";
import { ProfileSourceReplacedError } from "../modules/core.lib";
import {
  encodeFrame,
  storeFailureCodes,
  type EventData,
  sandboxFailureCodes,
  type EventMessage,
  type SandboxStatus,
  type StoreFailureCode,
  type StoreStatus,
} from "../modules/protocol.lib";
import {
  auditLogFullMessage,
  auditedStore,
  breakManifest,
  storeChanged,
  usableStatus,
  type StoreFiles,
} from "./support/auditedStore";
import { teamPolicySource, teamProfile } from "./support/devDaemon";
import {
  groupReadableDirectoryMode,
  noAccessMode,
  readOnlyDirectoryMode,
} from "./support/fileModes";
import { eventMessage } from "./support/protocolSamples";
import { recordingApprover } from "./support/recordingApprover";
import { plantSocket } from "./support/socketFile";
import { importInto, restoreInto } from "./support/storeReplacement";
import { thrownBy } from "./support/thrownBy";

// When the store tells approvers of a change, around failures that cannot be
// timed from outside a daemon process: the real store, files, audit log and
// approver hub in this process. Test doubles: the approver sink, and the
// hook `interceptAppend` sets, which runs ahead of the real audit log's
// `append` to fail one record or to break the store's files between two of
// its steps. Clearing the hook models a log that takes records again, as the
// real one does after refusing an oversize record; after a failed write it
// stays failed until the daemon restarts.
// daemonStoreStatus.process.test.ts covers the daemon's wiring.

const teamSource = teamPolicySource();
const externalEdit = `${teamSource}\n// edited outside Guard\n`;

const directories: string[] = [];
const audits: AuditLog[] = [];

afterEach(() => {
  for (const audit of audits.splice(0)) audit.close();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

/** A store that serves `teamSource`, with one approver listening since. */
function importedStore() {
  const store = auditedStore({ directories, audits, profile: teamProfile });
  store.importSource({ source: teamSource });
  const events: EventMessage[] = [];
  store.approvers.connect(recordingApprover({ events }));
  return {
    ...store,
    events,
    commitRule: () => store.commitRule({ pattern: "echo status" }),
  };
}

const usable = ({ source }: { readonly source: string }) =>
  storeChanged({ store: usableStatus({ source }) });

const failed = ({ code }: { readonly code: StoreFailureCode }) =>
  storeChanged({ store: { status: "failed", code } });

/** Where a test moves a directory it puts something else in the place of. */
const movedPath = ({ directory }: { readonly directory: string }) =>
  `${directory}.moved`;

function putBackStateRoot({ layout }: { readonly layout: StoreFiles }): void {
  fs.rmSync(layout.stateRoot);
  fs.renameSync(movedPath({ directory: layout.stateRoot }), layout.stateRoot);
}

describe("a store that changes", () => {
  it("tells of a commit at once, and of nothing more at the next use", () => {
    const { layout, store, events, commitRule } = importedStore();

    commitRule();

    const told = [
      usable({ source: fs.readFileSync(layout.profilesFile, "utf8") }),
    ];
    expect(events).toStrictEqual(told);
    store.state();
    expect(events).toStrictEqual(told);
  });

  it("tells of each failure code once, then of the import that recovers it, recorded once", () => {
    const { layout, store, events, importSource, records } = importedStore();

    fs.writeFileSync(layout.profilesFile, externalEdit);
    store.state();
    store.state();
    fs.rmSync(layout.profilesFile);
    store.state();
    importSource({ source: externalEdit });
    const told = [
      failed({ code: "source_changed" }),
      failed({ code: "source_missing" }),
      usable({ source: externalEdit }),
    ];
    expect(events).toStrictEqual(told);
    store.state();

    expect(events).toStrictEqual(told);
    expect(records().map(({ kind }) => kind)).toEqual([
      "store.imported",
      "store.failed",
      "store.failed",
      "store.imported",
      "store.recovered",
    ]);
  });

  it.each<{
    readonly label: string;
    readonly code: StoreFailureCode;
    readonly spoil: ({
      layout,
    }: {
      readonly layout: StoreFiles;
    }) => void | Promise<void>;
    /** What the audit log's reader and the cleanup need undone. */
    readonly repair?: ({ layout }: { readonly layout: StoreFiles }) => void;
  }>([
    {
      label: "a source it has no permission to read",
      code: "source_unreadable",
      spoil: ({ layout }) => fs.chmodSync(layout.profilesFile, noAccessMode),
    },
    {
      label: "a manifest it has no permission to read",
      code: "manifest_invalid",
      spoil: ({ layout }) => fs.chmodSync(layout.storeManifest, noAccessMode),
    },
    {
      label: "a state directory that is not private",
      code: "manifest_invalid",
      spoil: ({ layout }) =>
        fs.chmodSync(layout.stateDirectory, groupReadableDirectoryMode),
    },
    {
      label: "a state root it has no permission to search",
      code: "manifest_invalid",
      spoil: ({ layout }) => fs.chmodSync(layout.stateRoot, noAccessMode),
      repair: ({ layout }) =>
        fs.chmodSync(layout.stateRoot, privateDirectoryMode),
    },
    {
      label: "a state root replaced by a file",
      code: "manifest_invalid",
      spoil: ({ layout: { stateRoot } }) => {
        fs.renameSync(stateRoot, movedPath({ directory: stateRoot }));
        fs.writeFileSync(stateRoot, "");
      },
      repair: putBackStateRoot,
    },
    {
      label: "a state root replaced by a symlink to itself",
      code: "manifest_invalid",
      spoil: ({ layout: { stateRoot } }) => {
        fs.renameSync(stateRoot, movedPath({ directory: stateRoot }));
        fs.symlinkSync(stateRoot, stateRoot);
      },
      repair: putBackStateRoot,
    },
    {
      label: "a state root replaced by a symlink to it",
      code: "manifest_invalid",
      spoil: ({ layout: { stateRoot } }) => {
        const moved = movedPath({ directory: stateRoot });
        fs.renameSync(stateRoot, moved);
        fs.symlinkSync(moved, stateRoot);
      },
      repair: putBackStateRoot,
    },
    {
      label: "a state root that is not private",
      code: "manifest_invalid",
      spoil: ({ layout }) =>
        fs.chmodSync(layout.stateRoot, groupReadableDirectoryMode),
      repair: ({ layout }) =>
        fs.chmodSync(layout.stateRoot, privateDirectoryMode),
    },
    {
      label: "a store directory it cannot write to",
      code: "source_unreadable",
      spoil: ({ layout }) =>
        fs.chmodSync(layout.storeDirectory, readOnlyDirectoryMode),
      repair: ({ layout }) =>
        fs.chmodSync(layout.storeDirectory, privateDirectoryMode),
    },
    {
      label: "a store directory replaced by a symlink to it",
      code: "source_unreadable",
      spoil: ({ layout: { storeDirectory } }) => {
        const moved = movedPath({ directory: storeDirectory });
        fs.renameSync(storeDirectory, moved);
        fs.symlinkSync(moved, storeDirectory);
      },
    },
    {
      label: "a store directory replaced by a file",
      code: "source_unreadable",
      spoil: ({ layout: { storeDirectory } }) => {
        fs.renameSync(storeDirectory, movedPath({ directory: storeDirectory }));
        fs.writeFileSync(storeDirectory, "");
      },
    },
    {
      label: "a source replaced by a socket",
      code: "source_unreadable",
      spoil: ({ layout }) => plantSocket({ filePath: layout.profilesFile }),
    },
    {
      label: "a manifest replaced by a socket",
      code: "manifest_invalid",
      spoil: ({ layout }) => plantSocket({ filePath: layout.storeManifest }),
    },
  ])("records and tells of $label, once", async ({ code, spoil, repair }) => {
    const { layout, store, events, records } = importedStore();

    try {
      await spoil({ layout });

      expect(store.state()).toStrictEqual({ status: "failed", code });
      expect(store.state()).toStrictEqual({ status: "failed", code });
    } finally {
      repair?.({ layout });
    }

    expect(events).toStrictEqual([failed({ code })]);
    expect(records()).toMatchObject([
      { kind: "store.imported" },
      { kind: "store.failed", code },
    ]);
  });

  it("tells of the import that replaces a source it had no permission to read", () => {
    const { layout, store, events, importSource } = importedStore();
    fs.chmodSync(layout.profilesFile, noAccessMode);

    importSource({ source: externalEdit });

    expect(store.verifiedSource().source).toBe(externalEdit);
    expect(events).toStrictEqual([
      failed({ code: "source_unreadable" }),
      usable({ source: externalEdit }),
    ]);
  });

  it("tells of a restored backup at once", () => {
    const { store, events, importSource } = importedStore();
    importSource({ source: externalEdit });

    restoreInto({ store });

    expect(events).toStrictEqual([
      usable({ source: externalEdit }),
      usable({ source: teamSource }),
    ]);
  });
});

describe("replacing the source while a store directory is unsafe", () => {
  type Replacement = Required<Parameters<typeof restoreInto>[0]>;
  const importTeamSource = ({ store, reviewed }: Replacement) =>
    importInto({ store, source: teamSource, reviewed });

  it.each([
    {
      label: "an import with a state directory that is not private",
      directory: "stateDirectory",
      mode: groupReadableDirectoryMode,
      code: "manifest_invalid",
      replace: importTeamSource,
    },
    {
      label: "a restore with a state directory that is not private",
      directory: "stateDirectory",
      mode: groupReadableDirectoryMode,
      code: "manifest_invalid",
      replace: restoreInto,
    },
    {
      label: "an import with a store directory it cannot search",
      directory: "storeDirectory",
      mode: noAccessMode,
      code: "source_unreadable",
      replace: importTeamSource,
    },
    {
      label: "a restore with a store directory it cannot search",
      directory: "storeDirectory",
      mode: noAccessMode,
      code: "source_unreadable",
      replace: restoreInto,
    },
  ] as const)(
    "refuses $label, changing no file and recording no replacement",
    ({ directory, mode, code, replace }) => {
      const { layout, store, events, importSource, records } = importedStore();
      importSource({ source: externalEdit });
      // Reviewed while they were private, so it is the replacement that refuses.
      const reviewed = store.reviewed();
      const { revision: backupRevision, prompts: backupPrompts } =
        store.backup();
      const files = () =>
        [layout.profilesFile, layout.profilesBackup, layout.storeManifest].map(
          (filePath) => fs.readFileSync(filePath, "utf8"),
        );
      const before = files();

      let error: unknown;
      try {
        fs.chmodSync(layout[directory], mode);
        error = thrownBy({
          run: () =>
            replace({ store, reviewed, backupRevision, backupPrompts }),
        });
      } finally {
        fs.chmodSync(layout[directory], privateDirectoryMode);
      }

      expect(error).toBeInstanceOf(UnsafeDirectoryError);
      expect(files()).toEqual(before);
      // Repaired by hand, it serves what it served before.
      expect(store.verifiedSource().source).toBe(externalEdit);
      expect(events).toStrictEqual([
        usable({ source: externalEdit }),
        failed({ code }),
        usable({ source: externalEdit }),
      ]);
      expect(records().map(({ kind }) => kind)).toEqual([
        "store.imported",
        "store.imported",
        "store.failed",
        "store.recovered",
      ]);
    },
  );
});

describe("a store change that cannot be recorded", () => {
  it.each([
    {
      kind: "store.failed",
      before: undefined,
      after: externalEdit,
      event: failed({ code: "source_changed" }),
    },
    {
      kind: "store.recovered",
      before: externalEdit,
      after: teamSource,
      event: usable({ source: teamSource }),
    },
  ] as const)(
    "fails the use and tells nobody until $kind is recorded",
    ({ kind, before, after, event: told }) => {
      const { layout, store, events, interceptAppend } = importedStore();
      if (before !== undefined) {
        fs.writeFileSync(layout.profilesFile, before);
        store.state();
        events.splice(0);
      }
      const failure = new Error(auditLogFullMessage);
      interceptAppend(({ event }) => {
        if (event.kind === kind) throw failure;
      });
      fs.writeFileSync(layout.profilesFile, after);

      expect(thrownBy({ run: () => store.state() })).toBe(failure);
      expect(events).toStrictEqual([]);

      interceptAppend(() => undefined);
      store.state();
      expect(events).toStrictEqual([told]);
    },
  );
});

describe("a commit that replaces the source and then fails", () => {
  it("tells that the store is failed, and throws the commit's error", () => {
    const { layout, events, interceptAppend, commitRule } = importedStore();
    interceptAppend(({ event }) => {
      if (event.kind === "store.committed") breakManifest({ layout });
    });

    expect(thrownBy({ run: commitRule })).toBeInstanceOf(
      ProfileSourceReplacedError,
    );

    expect(events).toStrictEqual([failed({ code: "manifest_invalid" })]);
  });

  it("still throws the commit's error, and tells nobody yet, when the failure cannot be recorded", () => {
    const { layout, store, events, interceptAppend, commitRule } =
      importedStore();
    interceptAppend(({ event }) => {
      if (event.kind === "store.committed") breakManifest({ layout });
      if (event.kind === "store.failed") throw new Error(auditLogFullMessage);
    });

    expect(thrownBy({ run: commitRule })).toBeInstanceOf(
      ProfileSourceReplacedError,
    );
    expect(events).toStrictEqual([]);

    interceptAppend(() => undefined);
    store.state();
    expect(events).toStrictEqual([failed({ code: "manifest_invalid" })]);
  });
});

describe("an import whose recovery cannot be recorded", () => {
  it("says the source was replaced, and tells of the recovery once it is recorded", () => {
    const { layout, store, events, importSource, interceptAppend } =
      importedStore();
    fs.writeFileSync(layout.profilesFile, externalEdit);
    store.state();
    events.splice(0);
    interceptAppend(({ event }) => {
      if (event.kind === "store.recovered")
        throw new Error(auditLogFullMessage);
    });

    expect(
      thrownBy({ run: () => importSource({ source: teamSource }) }),
    ).toBeInstanceOf(ProfileSourceReplacedError);
    expect(events).toStrictEqual([]);

    interceptAppend(() => undefined);
    store.state();
    expect(events).toStrictEqual([usable({ source: teamSource })]);
  });
});

describe("the ASK view budget", () => {
  it.each<StoreStatus>([
    usableStatus({ source: teamSource }),
    ...storeFailureCodes.map((code) => ({
      status: "failed" as const,
      code,
    })),
  ])("leaves room in a snapshot for the store status %j", (store) => {
    const longestSandbox: SandboxStatus = {
      status: "failed",
      code: sandboxFailureCodes.reduce((longest, code) =>
        code.length > longest.length ? code : longest,
      ),
    };
    const { ask } = eventMessage({ event: "ask.added" }).data;
    if (ask.subject.kind !== "call")
      throw new Error("The sample ASK is not a call's");
    const { subject } = ask;
    const askOf = ({ message }: { readonly message: string }) =>
      ({
        ...ask,
        subject: { ...subject, message },
      }) satisfies EventData<"ask.added">["ask"];
    // One view that takes the whole budget, in a daemon with no session.
    const viewBytes =
      pendingAskViewBudget({ limits: { requestConnections: 0 } }) -
      askSeparatorBytes;
    const view = askOf({
      message: "x".repeat(
        viewBytes - Buffer.byteLength(JSON.stringify(askOf({ message: "" }))),
      ),
    });
    const snapshot: EventMessage<"approver.snapshot"> = {
      type: "event",
      event: "approver.snapshot",
      data: { asks: [view], sessions: [], store, sandbox: longestSandbox },
    };

    expect(() => encodeFrame({ message: snapshot })).not.toThrow();
  });
});
