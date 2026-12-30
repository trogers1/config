import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  AuditLogError,
  openAuditLog,
  readAuditLog,
  type AuditLog,
} from "../daemon/auditLog";
import { openGuardStore } from "../daemon/guardStore";
import { defaultLimits } from "../daemon/limits";
import { ensurePrivateDirectory } from "../daemon/runDirectory";
import {
  applyProfileRuleChanges,
  profileSourceRevision,
} from "../modules/core.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { newEpoch } from "../modules/protocol.lib";
import { makeStateRoot } from "./support/devDaemon";
import { thrownBy } from "./support/thrownBy";

// D21, D31: the store records its own transitions in the audit log. Real
// files and a real audit log; nothing is substituted. What it does not show
// is the daemon wiring (daemonAuditLifecycle.process.test.ts covers that).

const builder = "builder";
const importedSource = `{
  "defaultProfile": "${builder}",
  "profiles": {
    "${builder}": { "description": "Builds the project", "extends": ["builtin:default"] }
  }
}
`;
const externalEdit = `${importedSource}// edited outside Guard\n`;
const runtimeInputs = piRuntimeInputs({});

const stateRoots: string[] = [];
const logs: AuditLog[] = [];

afterEach(() => {
  for (const log of logs.splice(0)) log.close();
  for (const stateRoot of stateRoots.splice(0))
    fs.rmSync(stateRoot, { recursive: true, force: true });
});

function newStore() {
  const stateRoot = makeStateRoot();
  stateRoots.push(stateRoot);
  const layout = guardLayoutFor({ stateRoot });
  for (const directory of [
    layout.storeDirectory,
    layout.stateDirectory,
    layout.auditDirectory,
  ])
    ensurePrivateDirectory({ directory });
  const audit = openAuditLog({
    directory: layout.auditDirectory,
    epoch: newEpoch(),
    segmentBytes: defaultLimits.auditSegmentBytes,
    segmentCount: defaultLimits.auditSegments,
  });
  logs.push(audit);
  const store = openGuardStore({ stateRoot, limits: defaultLimits, audit });
  /** The records so far. */
  const records = () => {
    const read = readAuditLog({ directory: layout.auditDirectory });
    expect(read.problems).toEqual([]);
    return read.records;
  };
  const importSource = ({ source }: { readonly source: string }) =>
    store.replaceFromImport({
      source,
      runtimeInputs,
      expectedState: store.state(),
    });
  /** Commit a bash rule through the store's real commit path. */
  const commitRule = ({ pattern }: { readonly pattern: string }) =>
    store.commit({
      apply: ({ configPath, writer }) =>
        applyProfileRuleChanges({
          writer,
          runtimeInputs,
          configPath,
          target: { mode: "update", profile: builder },
          changes: [{ kind: "bash", pattern, decision: "allow" }],
        }),
    });
  return { layout, store, audit, records, importSource, commitRule };
}

type StoreFiles = ReturnType<typeof newStore>["layout"];

/** The source, backup and manifest as bytes, so a change shows. */
function filesOf({ layout }: { readonly layout: StoreFiles }) {
  return [layout.profilesFile, layout.profilesBackup, layout.storeManifest].map(
    (filePath) => fs.readFileSync(filePath, "utf8"),
  );
}

describe("a store whose audit log cannot be written", () => {
  it("applies no commit: the error surfaces and the files are unchanged", () => {
    const { layout, audit, importSource, commitRule } = newStore();
    importSource({ source: importedSource });
    commitRule({ pattern: "echo first" });
    const before = filesOf({ layout });
    audit.close();

    expect(
      thrownBy({ run: () => commitRule({ pattern: "echo second" }) }),
    ).toBeInstanceOf(AuditLogError);
    expect(filesOf({ layout })).toEqual(before);
  });

  it("applies no import: the error surfaces and the files are unchanged", () => {
    const { layout, audit, importSource, commitRule } = newStore();
    importSource({ source: importedSource });
    commitRule({ pattern: "echo first" });
    const before = filesOf({ layout });
    audit.close();

    expect(
      thrownBy({ run: () => importSource({ source: externalEdit }) }),
    ).toBeInstanceOf(AuditLogError);
    expect(filesOf({ layout })).toEqual(before);
  });
});

describe("store audit records", () => {
  it("records an import and a commit, each with the revision it produced", () => {
    const { layout, importSource, commitRule, records } = newStore();
    importSource({ source: importedSource });
    commitRule({ pattern: "echo audited" });
    expect(records()).toMatchObject([
      {
        kind: "store.imported",
        revision: profileSourceRevision({ source: importedSource }),
      },
      {
        kind: "store.committed",
        revision: profileSourceRevision({
          source: fs.readFileSync(layout.profilesFile, "utf8"),
        }),
      },
    ]);
  });

  it("records a failure once, however often the failed store is used", () => {
    const { layout, store, importSource, records } = newStore();
    importSource({ source: importedSource });
    fs.writeFileSync(layout.profilesFile, externalEdit);
    store.state();
    store.state();
    const namesSource: unknown = expect.stringContaining(layout.profilesFile);
    expect(
      records().filter(({ kind }) => kind === "store.failed"),
    ).toMatchObject([
      {
        kind: "store.failed",
        code: "source_changed",
        message: namesSource,
      },
    ]);
  });

  it("records a recovery after an import replaces a failed source", () => {
    const { layout, store, importSource, records } = newStore();
    importSource({ source: importedSource });
    fs.writeFileSync(layout.profilesFile, externalEdit);
    store.state();
    importSource({ source: externalEdit });
    expect(records().map(({ kind }) => kind)).toEqual([
      "store.imported",
      "store.failed",
      "store.imported",
      "store.recovered",
    ]);
  });

  it("records a recovery when an outside fix makes the source match again", () => {
    const { layout, store, importSource, records } = newStore();
    importSource({ source: importedSource });
    fs.writeFileSync(layout.profilesFile, externalEdit);
    store.state();
    fs.writeFileSync(layout.profilesFile, importedSource);
    expect(store.state().status).toBe("usable");
    expect(records().at(-1)).toMatchObject({
      kind: "store.recovered",
      revision: profileSourceRevision({ source: importedSource }),
    });
  });

  it("records a backup restore as a restore, not an import", () => {
    const { store, importSource, records } = newStore();
    importSource({ source: importedSource });
    importSource({ source: externalEdit });
    store.restoreBackup({
      runtimeInputs,
      expectedState: store.state(),
    });
    expect(records().at(-1)).toMatchObject({
      kind: "store.restored",
      revision: profileSourceRevision({ source: importedSource }),
    });
  });
});
