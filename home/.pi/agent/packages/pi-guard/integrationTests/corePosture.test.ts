import { describe, expect, it } from "vitest";
import { stricterPosture } from "../modules/core.lib";

// D14: a child session never loosens its parent's posture. `stricterPosture`
// is the one place that orders postures; `session.register` (and later
// `posture.set`) rely on it. Test doubles: none.

describe("stricterPosture", () => {
  // Strictest first: deny refuses remaining ASKs, no posture prompts for
  // them, allow approves them.
  it.each([
    { a: "deny", b: "deny", stricter: "deny" },
    { a: "deny", b: null, stricter: "deny" },
    { a: "deny", b: "allow", stricter: "deny" },
    { a: null, b: null, stricter: null },
    { a: null, b: "allow", stricter: null },
    { a: "allow", b: "allow", stricter: "allow" },
  ] as const)(
    "chooses $stricter from $a and $b, in either order",
    ({ a, b, stricter }) => {
      expect(stricterPosture({ a, b })).toBe(stricter);
      expect(stricterPosture({ a: b, b: a })).toBe(stricter);
    },
  );
});
