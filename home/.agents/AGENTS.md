# Taylor's defaults

Always-on preferences for every repository. Project instructions take
precedence. Detailed standards live in the `code`, `types`, `patterns`, and `tests`
snippets; task workflows live in the `testing`, `review-policy`, and `review-flow`
skills.

## Implementation

- Keep code simple, obvious, and derived from the config, schemas, and
  definitions that already exist. Never redefine a value or type that exists
  elsewhere, including in tests; import or derive it.
- Be strict about type safety. Derive types; use `satisfies` to keep related
  shapes in sync. Cast only inside a validation function that checks the data
  first and throws on mismatch.
- Fail loudly. Throw a specific error instead of returning `undefined` or an
  empty value, `continue`-ing past unexpected data, or silently recovering.
- In TypeScript, JavaScript, and Python, give functions we own a single object
  argument with named properties (keyword-only arguments in Python).
- Reuse and centralize existing logic rather than writing a parallel version.

## Shell under pi-guard

- Use `rg`, not `grep`; pass only paths that already exist (no unexpanded
  globs). Avoid `for`/`while` loops and `echo`: run separate commands, and use
  `printf` for separators. Inline values instead of `VAR=...; bash script $VAR`.

## Jira

- Use the `jira-ticket` CLI for every Jira read and write, never `acli`, the
  browser, or another client. Read
  `~/.agents/skills/jira-ticket-management/SKILL.md` before creating or changing
  tickets; writes go through its prepare → approve → execute flow.

## Review delegation

- Before delegating code review, read the `review-policy` skill. Default to two
  independent, read-only reviewers running in parallel over the same frozen
  changes. Resolve findings from both before declaring review complete; repeated
  reviews by one agent do not count as two. If two reviewers are unavailable,
  disclose the limitation and ask before substituting one.
- When a change matches a trigger in `~/.agents/snippets/security.md` (or you
  are unsure), add a third security-emphasis reviewer as `review-policy` describes.

## Testing

- Before writing or reviewing tests, read `~/.agents/snippets/tests.md` in full.
  It owns the testing standards: behavioral public-entry tests, real dependencies
  first, justified test doubles, and explicit limits on what verification proves.
- Before changing or removing a pre-existing test, read
  `~/.agents/snippets/testchanges.md` in full. Every such change needs an obvious
  reason and an answer to why a new test was not added instead.
- Use the `testing` skill for dedicated suite audits and refactors.
