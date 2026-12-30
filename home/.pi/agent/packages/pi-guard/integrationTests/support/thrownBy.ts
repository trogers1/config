/** Thrown when the code a test expects to throw returns instead. */
class DidNotThrowError extends Error {
  constructor({}: Record<never, never> = {}) {
    super("Expected the call to throw, but it returned");
    this.name = "DidNotThrowError";
  }
}

/**
 * What `run` throws, for assertions on the error's type and fields. A call
 * that returns fails the test instead of yielding `undefined`.
 */
export function thrownBy({ run }: { readonly run: () => unknown }): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new DidNotThrowError();
}
