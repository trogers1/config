import { type GuardStore, type ReviewedStore } from "../../daemon/guardStore";
import { piRuntimeInputs } from "../../modules/piRuntimeInputs";
import { methodSamples } from "./protocolSamples";

// An import and a restore through the store's own reviewed replacement, as an
// approver who reviewed the store makes them.

export const { attestation } = methodSamples["store.import"].params;

/** Import `source` over the store as `reviewed`: by default, as it is now. */
export function importInto({
  store,
  source,
  reviewed = store.reviewed(),
}: {
  readonly store: GuardStore;
  readonly source: string;
  readonly reviewed?: ReviewedStore;
}): void {
  store.replaceFromImport({
    source,
    runtimeInputs: piRuntimeInputs({}),
    reviewed,
    attestation,
  });
}

/** Restore the backup over the store, both as they are now by default. */
export function restoreInto({
  store,
  reviewed = store.reviewed(),
  backupRevision = store.backup().revision,
}: {
  readonly store: GuardStore;
  readonly reviewed?: ReviewedStore;
  readonly backupRevision?: string;
}): void {
  store.restoreBackup({
    runtimeInputs: piRuntimeInputs({}),
    reviewed,
    expectedBackupRevision: backupRevision,
    attestation,
  });
}
