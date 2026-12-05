/** Own-property readers for untrusted tool input. */

export function readProperty(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

export function readStringProperty(
  value: unknown,
  key: string,
): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const property = readProperty(value, key);
  return typeof property === "string" ? property : undefined;
}
