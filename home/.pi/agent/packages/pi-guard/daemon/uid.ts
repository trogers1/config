/** The daemon's effective uid, which every peer's uid must equal. */
export function effectiveUid(): number {
  if (process.geteuid === undefined)
    throw new Error("This platform has no effective uid; pi-guard needs macOS");
  return process.geteuid();
}
