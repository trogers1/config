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

/** pi-tui keeps Input's cursor private; read it, or fail rather than guess. */
export function inputCursor({ input }: { readonly input: Input }): number {
  const cursor: unknown = Reflect.get(input, "cursor");
  if (
    typeof cursor !== "number" ||
    !Number.isInteger(cursor) ||
    cursor < 0 ||
    cursor > input.getValue().length
  )
    throw new Error("pi-tui Input no longer exposes a usable cursor");
  return cursor;
}

/**
 * pi-tui's `Input.setValue` puts the cursor after the value and Input exposes
 * no cursor setter; check the private field `inputCursor` reads, then set it.
 */
export function placeInputCursor({
  input,
  cursor,
}: {
  readonly input: Input;
  readonly cursor: number;
}): void {
  if (
    !Number.isInteger(cursor) ||
    cursor < 0 ||
    cursor > input.getValue().length
  )
    throw new Error("Invalid embedded Input cursor");
  inputCursor({ input });
  if (!Reflect.set(input, "cursor", cursor))
    throw new Error("pi-tui Input cursor is no longer writable");
}

/** The SDK exposes a cursor reader but no setter; validate its state boundary. */
export function placeGuidanceCursor({
  editor,
  line,
  col,
}: {
  readonly editor: Editor;
  readonly line: number;
  readonly col: number;
}): void {
  const text = editor.getLines()[line];
  if (
    text === undefined ||
    !Number.isInteger(col) ||
    col < 0 ||
    col > text.length
  )
    throw new Error("Invalid mapped guidance cursor");
  const state: unknown = Reflect.get(editor, "state");
  if (
    typeof state !== "object" ||
    state === null ||
    typeof Reflect.get(state, "cursorLine") !== "number" ||
    typeof Reflect.get(state, "cursorCol") !== "number"
  )
    throw new Error("pi-tui Editor no longer exposes a usable cursor state");
  if (
    !Reflect.set(state, "cursorLine", line) ||
    !Reflect.set(state, "cursorCol", col)
  )
    throw new Error("pi-tui Editor cursor state is no longer writable");
}
