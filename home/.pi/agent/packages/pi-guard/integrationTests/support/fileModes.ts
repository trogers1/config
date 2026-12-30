/** No access for anyone, its owner included. */
export const noAccessMode = 0;
/** A file readable by its group and others: what a private file must refuse. */
export const groupReadableMode = 0o644;
/** A directory searchable by its group and others: what a private one must refuse. */
export const groupReadableDirectoryMode = 0o755;
/** A private directory its owner cannot write: no entry can be created in it. */
export const readOnlyDirectoryMode = 0o500;
