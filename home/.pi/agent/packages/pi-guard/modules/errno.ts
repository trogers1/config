/** True for a Node system error: an `Error` carrying a string `code`. */
export function isErrnoError(
  error: unknown,
): error is Error & { readonly code: string } {
  return (
    error instanceof Error && "code" in error && typeof error.code === "string"
  );
}

/** True for a system error that refused access, whatever refused it. */
export function isPermissionError({
  error,
}: {
  readonly error: unknown;
}): boolean {
  return (
    isErrnoError(error) && (error.code === "EACCES" || error.code === "EPERM")
  );
}
