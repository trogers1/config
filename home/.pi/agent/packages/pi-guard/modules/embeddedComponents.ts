import { type Editor, Input } from "@earendil-works/pi-tui";

/** Parent rows render the selection indicator, so embedded Inputs need none. */
const embeddedInputOptions = { prompt: "" } as const;

/**
 * pi-tui's `Input.setValue` and `Editor.setText` record the replaced content
 * as an undo step, and neither component exposes a way to reset its history;
 * check the private undo stack's shape, clear it, and confirm it is empty.
 * Call this after prefilling, so undo never reverts past the prefilled value.
 */
export function clearUndoHistory({
  component,
}: {
  readonly component: Input | Editor;
}): void {
  const undoStack: unknown = Reflect.get(component, "undoStack");
  if (typeof undoStack !== "object" || undoStack === null)
    throw new Error("pi-tui component no longer exposes an undo stack");
  const clear: unknown = Reflect.get(undoStack, "clear");
  if (
    typeof clear !== "function" ||
    typeof Reflect.get(undoStack, "length") !== "number"
  )
    throw new Error("pi-tui undo stack no longer exposes clear and length");
  Reflect.apply(clear, undoStack, []);
  if (Reflect.get(undoStack, "length") !== 0)
    throw new Error("pi-tui undo stack did not clear");
}

/**
 * An embedded Input prefilled with `value`. Undo reverts the user's own edits
 * back to that value but never past it to an empty field.
 */
export function newEmbeddedInput({ value }: { readonly value: string }): Input {
  const input = new Input(embeddedInputOptions);
  input.setValue(value);
  clearUndoHistory({ component: input });
  return input;
}
