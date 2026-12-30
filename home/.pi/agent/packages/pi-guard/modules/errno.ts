/** True for a Node system error: an `Error` carrying a string `code`. */
export function isErrnoError(
  error: unknown,
): error is Error & { readonly code: string } {
  return (
    error instanceof Error && "code" in error && typeof error.code === "string"
  );
}
