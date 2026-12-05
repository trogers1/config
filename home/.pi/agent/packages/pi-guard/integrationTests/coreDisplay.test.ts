import { describe, expect, it } from "vitest";
import { terminalSafeText } from "../modules/core.lib";

// Phase 3 step 7: display sanitization is a core export, so every renderer
// (Pi's TUI today, the trusted UI later) shows request and rule text as
// inert data on one line.
const unsafe = [
  { name: "newline", character: "\n" },
  { name: "carriage return", character: "\r" },
  { name: "ESC", character: "\u001b" },
  { name: "DEL", character: "\u007f" },
  { name: "C1 CSI", character: "\u009b" },
  { name: "Arabic letter mark", character: "؜" },
  { name: "zero-width space", character: "​" },
  { name: "left-to-right mark", character: "‎" },
  { name: "right-to-left override", character: "‮" },
  { name: "word joiner", character: "⁠" },
  { name: "first strong isolate", character: "⁨" },
  { name: "line separator", character: " " },
  { name: "paragraph separator", character: " " },
  { name: "byte-order mark", character: "﻿" },
];

describe("terminalSafeText", () => {
  it.each(unsafe)("escapes $name as a visible code", ({ character }) => {
    const shown = terminalSafeText({ text: `a${character}b` });
    expect(shown).toBe(
      `a\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}b`,
    );
  });

  it("leaves printable text, tabs aside, unchanged", () => {
    const text = "git commit -m 'fix: naïve café ✓' && ls ~/src/**/*.ts";
    expect(terminalSafeText({ text })).toBe(text);
  });

  it("escapes a terminal sequence so none of it acts", () => {
    const shown = terminalSafeText({ text: "\u001b[2J\u001b]0;title\u0007" });
    expect(shown).toBe("\\u001b[2J\\u001b]0;title\\u0007");
    expect(shown).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
  });

  it("escapes a prefix to a prefix of the escaped whole", () => {
    const text = "safe‮txt.exe\u009b tail";
    for (let end = 0; end <= text.length; end++)
      expect(
        terminalSafeText({ text }).startsWith(
          terminalSafeText({ text: text.slice(0, end) }),
        ),
      ).toBe(true);
  });
});
