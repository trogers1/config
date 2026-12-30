/** A cache that keeps at most `limit` entries, evicting the least recently used. */
export type LruCache<Value> = {
  /** The cached value, now the most recently used, or the one `create` makes. */
  readonly getOrCreate: ({
    key,
    create,
  }: {
    readonly key: string;
    readonly create: () => Value;
  }) => Value;
};

export function createLruCache<Value>({
  limit,
}: {
  readonly limit: number;
}): LruCache<Value> {
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError("An LRU cache limit must be a positive integer");
  // A Map iterates in insertion order, so the first key is the least recently
  // used once every hit re-inserts its entry. Entries are boxed so a cached
  // value may itself be `undefined`.
  const entries = new Map<string, { readonly value: Value }>();
  return {
    getOrCreate: ({ key, create }) => {
      const existing = entries.get(key);
      if (existing !== undefined) {
        entries.delete(key);
        entries.set(key, existing);
        return existing.value;
      }
      const created = create();
      entries.set(key, { value: created });
      if (entries.size > limit) {
        const [oldest] = entries.keys();
        entries.delete(oldest);
      }
      return created;
    },
  };
}
