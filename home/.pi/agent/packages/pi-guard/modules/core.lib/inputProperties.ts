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

/**
 * Whether any object in untrusted input has an own "__proto__" property.
 * JSON.parse creates one as a data property; copying it onto another object
 * would change that object's prototype, so no Guard boundary accepts one.
 * Iterative, so even pathologically deep input yields an answer, not a
 * RangeError.
 */
export function hasOwnProtoKey({
  value,
}: {
  readonly value: unknown;
}): boolean {
  const seen = new Set<object>();
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null || seen.has(current))
      continue;
    seen.add(current);
    if (Object.hasOwn(current, "__proto__")) return true;
    // Push one at a time: spreading a very wide array can overflow the stack.
    const children: unknown[] = Object.values(current);
    for (const child of children) pending.push(child);
  }
  return false;
}
