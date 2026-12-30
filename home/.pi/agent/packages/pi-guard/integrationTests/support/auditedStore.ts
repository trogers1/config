import fs from "node:fs";
import { expect } from "vitest";
import { createApproverHub, type ApproverHub } from "../../daemon/approverHub";
import {
  openAuditLog,
  readAuditLog,
  type AuditLog,
} from "../../daemon/auditLog";
import { type AuditEvent } from "../../daemon/auditRecords";
import { openGuardStore } from "../../daemon/guardStore";
import { defaultLimits } from "../../daemon/limits";
import { ensurePrivateDirectory } from "../../daemon/runDirectory";
import { storeChangeReporter } from "../../daemon/storeChangeReporter";
import {
  applyProfileRuleChanges,
  profileSourceRevision,
} from "../../modules/core.lib";
import { guardLayoutFor } from "../../modules/guardLayout";
import { piRuntimeInputs } from "../../modules/piRuntimeInputs";
import {
  newEpoch,
  type EventMessage,
  type StoreStatus,
} from "../../modules/protocol.lib";
import { makeStateRoot } from "./devDaemon";
import { importInto } from "./storeReplacement";

// The daemon's profile store with its real audit log and approver hub, in
// this process, and the status approvers are expected to be told. The
// expected values are built here from the protocol's types, not by the
// daemon's own code.

export type StoreFiles = ReturnType<typeof guardLayoutFor>;

/** What an audit log that cannot take a record throws, in these tests. */
export const auditLogFullMessage = "The audit log is full";

/**
 * A new state root with the store's and the audit log's directories, and its
 * audit log open. The state root is pushed onto `directories` for cleanup;
 * the caller closes `audit`.
 */
export function auditedStateRoot({
  directories,
}: {
  readonly directories: string[];
}) {
  const stateRoot = makeStateRoot();
  directories.push(stateRoot);
  const layout = guardLayoutFor({ stateRoot });
  for (const directory of [
    layout.storeDirectory,
    layout.stateDirectory,
    layout.auditDirectory,
  ])
    ensurePrivateDirectory({ directory });
  const epoch = newEpoch();
  const audit = openAuditLog({
    directory: layout.auditDirectory,
    epoch,
    segmentBytes: defaultLimits.auditSegmentBytes,
    segmentCount: defaultLimits.auditSegments,
  });
  return { stateRoot, layout, epoch, audit };
}

/** Runs ahead of the real audit log's `append`, which a throw prevents. */
type BeforeAppend = ({ event }: { readonly event: AuditEvent }) => void;

/**
 * The store at `stateRoot`, reporting to `approvers` and to `log` as the
 * daemon's does. `interceptAppend` sets what runs ahead of every later
 * record, those written through the returned `audit` included: a test fails
 * one record with it, or breaks the store's files between two of its steps.
 */
export function interceptedStore({
  stateRoot,
  log,
  approvers,
}: {
  readonly stateRoot: string;
  readonly log: Pick<AuditLog, "append">;
  readonly approvers: Pick<ApproverHub, "broadcast">;
}) {
  let beforeAppend: BeforeAppend = () => undefined;
  const audit: Pick<AuditLog, "append"> = {
    append: ({ event }) => {
      beforeAppend({ event });
      return log.append({ event });
    },
  };
  const store = openGuardStore({
    stateRoot,
    limits: defaultLimits,
    reporting: { audit, onStateChange: storeChangeReporter({ approvers }) },
  });
  return {
    store,
    audit,
    interceptAppend: (hook: BeforeAppend) => {
      beforeAppend = hook;
    },
  };
}

/**
 * An `interceptedStore` on a new state root, with what tests do to it.
 * The state root is pushed onto `directories`, and its log onto `audits`,
 * for cleanup.
 */
export function auditedStore({
  directories,
  audits,
  profile,
}: {
  readonly directories: string[];
  readonly audits: AuditLog[];
  /** The profile `commitRule` adds its rule to. */
  readonly profile: string;
}) {
  const { stateRoot, layout, audit } = auditedStateRoot({ directories });
  audits.push(audit);
  const approvers = createApproverHub();
  const { store, interceptAppend } = interceptedStore({
    stateRoot,
    log: audit,
    approvers,
  });
  const runtimeInputs = piRuntimeInputs({});
  return {
    layout,
    store,
    audit,
    approvers,
    interceptAppend,
    /** The records so far. */
    records: () => {
      const read = readAuditLog({ directory: layout.auditDirectory });
      expect(read.problems).toEqual([]);
      return read.records;
    },
    importSource: ({ source }: { readonly source: string }) =>
      importInto({ store, source }),
    /** Commit a Bash rule through the store's real commit path. */
    commitRule: ({ pattern }: { readonly pattern: string }) =>
      store.commit({
        apply: ({ configPath, writer }) =>
          applyProfileRuleChanges({
            writer,
            runtimeInputs,
            configPath,
            target: { mode: "update", profile },
            changes: [{ kind: "bash", pattern, decision: "allow" }],
          }),
      }),
  };
}

/**
 * Put a directory in the manifest's place: the next write replaces the
 * source, then its manifest write fails, for real.
 */
export function breakManifest({ layout }: { readonly layout: StoreFiles }) {
  fs.rmSync(layout.storeManifest);
  fs.mkdirSync(layout.storeManifest);
}

/** The status of a store serving `source`; `undefined` before any import. */
export function usableStatus({
  source,
}: {
  readonly source: string | undefined;
}): StoreStatus {
  return { status: "usable", revision: profileSourceRevision({ source }) };
}

/** The whole `store.changed` an approver is sent for `store`. */
export function storeChanged({
  store,
}: {
  readonly store: StoreStatus;
}): EventMessage<"store.changed"> {
  return { type: "event", event: "store.changed", data: { store } };
}
