# Plan: survive SDK MCP dispatch mismatches from escaped text

Status: planned, not started.

## Problem

A turn dies with `pi-claude: SDK MCP dispatch does not match the streamed tool
batch` and Pi must be reloaded. The check is `match()` in
`extensions/mcp.ts:104-110` (and the early-dispatch path at `:172-175`):
pi-claude keeps the tool arguments it parsed from the model's stream and
requires them to be deep-equal to the arguments the Claude CLI later sends over
MCP. Any difference throws, which fails the whole tool batch.

## Evidence so far

From the 2026-12-08 config session log
(`~/.pi/agent/sessions/--Users-taylor.rogers-Code-config--/2026-12-08T23-20-47-571Z_*.jsonl`):

- All three failed assistant turns contained, inside a string argument, the
  six-character text "backslash, u, 0, 0, a, 0" (a JavaScript Unicode escape
  written as source text). Two were `edit` calls on a test file, one a `bash`
  heredoc. A `bash` call batched with one of them failed with it.
- Every other tool call in the session passed, and none contained that text.
- Writing the character as `String.fromCharCode(0xa0)` instead stopped the
  crashes.

Hypothesis (unproven): the CLI decodes a literal backslash-u escape inside a
JSON string value once more than the streamed parse does, so its copy holds the
real character while pi-claude's holds the six characters. The error does not
say what differed, so this is inferred.

## Steps

1. **Diagnostic error.** When `match()` fails, include the tool name, the JSON
   path of the first differing value, and a short `JSON.stringify` excerpt of
   each side (bounded length, no full arguments). Same for an unexpected early
   ID. This alone makes the next occurrence self-explaining.
2. **Reproduce once, on purpose.** Run a harmless `echo` whose argument holds a
   literal backslash-u escape of a plain ASCII letter. It will kill that turn;
   reload Pi. Record the exact transformation from the new error.
3. **Regression test.** In `tests/` (fake SDK in `tests/fixtures/fake-sdk.ts`),
   dispatch MCP arguments transformed exactly as observed and assert the
   intended behavior. Follow `~/.agents/snippets/tests.md`: drive through the
   public provider entry, and mutation-check the new branch.
4. **Narrow tolerance.** Pi executes its own streamed arguments, and pi-guard
   gated those; the CLI copy only feeds Claude's transcript. So accept a
   mismatch only when the two values are equal after applying the observed
   decoding to string leaves of the streamed side (same keys, same structure,
   same tool name and ID). Log a warning when that path is taken. Any other
   difference keeps failing loudly.
5. **Docs.** Note the behavior in `README.md` near the MCP dispatch section.
6. **Review.** Two independent read-only reviewers on a frozen diff per
   `~/.agents/skills/review-policy/SKILL.md`; high severity blocks, the rest
   are follow-ups.

## Open questions

- Is the decoding applied by the CLI or by the SDK's MCP transport? Step 2's
  error should tell; if it is the SDK, check whether a newer SDK fixes it before
  adding tolerance.
- Should a mismatch fail only the affected call instead of the whole batch?
  Out of scope unless step 4 cannot cover the observed case.

## Until fixed

Avoid literal backslash-u escapes in tool inputs; build such characters at
runtime (`String.fromCharCode`) or write them with the file tool in a separate
call.
