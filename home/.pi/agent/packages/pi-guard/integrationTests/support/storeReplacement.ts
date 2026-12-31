import { type GuardStore, type ReviewedStore } from "../../daemon/guardStore";
import {
  type PromptContent,
  type StoredPrompt,
} from "../../daemon/promptStore";
import { piRuntimeInputs } from "../../modules/piRuntimeInputs";
import { methodSamples } from "./protocolSamples";

// An import and a restore through the store's own reviewed replacement, as an
// approver who reviewed the store makes them.

export const { attestation } = methodSamples["store.import"].params;

/** Import `source` over the store as `reviewed`: by default, as it is now. */
export function importInto({
  store,
  source,
  prompts = [],
  reviewed = store.reviewed(),
}: {
  readonly store: GuardStore;
  readonly source: string;
  /** The text of each prompt file `source` declares; none by default. */
  readonly prompts?: readonly PromptContent[];
  readonly reviewed?: ReviewedStore;
}): void {
  store.replaceFromImport({
    source,
    prompts,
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
  backupPrompts = store.backup().prompts,
}: {
  readonly store: GuardStore;
  readonly reviewed?: ReviewedStore;
  readonly backupRevision?: string;
  readonly backupPrompts?: readonly StoredPrompt[];
}): void {
  store.restoreBackup({
    runtimeInputs: piRuntimeInputs({}),
    reviewed,
    expectedBackupRevision: backupRevision,
    expectedBackupPrompts: backupPrompts,
    attestation,
  });
}
