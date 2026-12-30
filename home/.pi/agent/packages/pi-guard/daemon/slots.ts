/**
 * A fixed number of connection slots on one socket. A connection takes a
 * slot after its peer is authorized and gives it back when it closes, so
 * refused connections never count.
 */
export class ConnectionSlots {
  readonly #limit: number;
  #taken = 0;

  constructor({ limit }: { readonly limit: number }) {
    this.#limit = limit;
  }

  /** A function that frees the slot (once), or `undefined` when none is free. */
  acquire(): (() => void) | undefined {
    if (this.#taken >= this.#limit) return undefined;
    this.#taken += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#taken -= 1;
    };
  }
}
