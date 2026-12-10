import { Input } from "@earendil-works/pi-tui";

/** Parent rows render the selection indicator, so embedded Inputs need none. */
const embeddedInputOptions = { prompt: "" } as const;

/**
 * pi-tui's `Input.setValue` records the replaced value as an undo step and
 * Input exposes no way to reset its history; check the private undo stack's
 * shape, clear it, and confirm it is empty.
 */
function clearInputUndoHistory({ input }: { readonly input: Input }): void {
  const undoStack: unknown = Reflect.get(input, "undoStack");
  if (typeof undoStack !== "object" || undoStack === null)
    throw new Error("pi-tui Input no longer exposes an undo stack");
  const clear: unknown = Reflect.get(undoStack, "clear");
  if (typeof clear !== "function")
    throw new Error("pi-tui Input undo stack can no longer be cleared");
  Reflect.apply(clear, undoStack, []);
  if (Reflect.get(undoStack, "length") !== 0)
    throw new Error("pi-tui Input undo stack did not clear");
}

/**
 * An embedded Input prefilled with `value`. Undo reverts the user's own edits
 * back to that value but never past it to an empty field.
 */
export function newEmbeddedInput({ value }: { readonly value: string }): Input {
  const input = new Input(embeddedInputOptions);
  input.setValue(value);
  clearInputUndoHistory({ input });
  return input;
}
