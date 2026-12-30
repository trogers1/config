const defaultTimeoutMs = 5000;
const pollIntervalMs = 25;

/** The condition did not hold before the deadline. */
class EventuallyTimeoutError extends Error {
  constructor({
    description,
    timeoutMs,
  }: {
    readonly description: string;
    readonly timeoutMs: number;
  }) {
    super(`${description} did not happen within ${timeoutMs} ms`);
    this.name = "EventuallyTimeoutError";
  }
}

/**
 * Poll an async probe until it returns a value, for state that settles
 * after a socket event (a freed connection slot). Bounded: it throws when
 * the deadline passes, so a real failure still fails.
 */
export async function eventually<Value>({
  description,
  probe,
  timeoutMs = defaultTimeoutMs,
}: {
  readonly description: string;
  /** Returns `undefined` while the condition does not hold yet. */
  readonly probe: () => Promise<Value | undefined>;
  readonly timeoutMs?: number;
}): Promise<Value> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline)
      throw new EventuallyTimeoutError({ description, timeoutMs });
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}
