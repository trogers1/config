---
name: patterns
description: "Snippet (append): Inspect the subsystem and reuse existing patterns before introducing new ones"
disable-model-invocation: true
---

# Subsystem Pattern Reuse

A change is not acceptable just because it is locally correct. Before writing or
approving a new implementation, inspect the **subsystem**, not only the changed
file or diff. Existing patterns and sources of truth take precedence over a new
helper, schema, required-value list, abstraction, or parallel workflow.

## Discover before designing

- Trace the relevant public entry point through its callers, shared utilities,
  configuration, schemas, and tests. Inspect sibling implementations of the same
  behavior, including across language or directory boundaries (for example, a
  shell CI launcher and its TypeScript preflight).
- Search by responsibility as well as symbol name: environment validation,
  required values, credential isolation, rendering, retries, etc. Read the
  implementations and their call sites; search results alone are not evidence
  that a pattern fits or does not exist.
- Identify the owner of each rule or value and how comparable flows use it.
  Absence from the edited file is NOT evidence that a reusable pattern is absent
  from the subsystem. If required context is inaccessible, report the blocker;
  do not claim no pattern exists or approve a replacement without inspecting it.

## Reuse first; new patterns last

Use this order, and do not skip directly to a new implementation:

1. **Reuse** the existing entry point, schema, configuration, constants, or helper.
2. **Extend** the existing pattern with the smallest compatible change when it
   does not yet cover the requirement. Derive related values and tests from its
   source of truth rather than copying its current contents.
3. **Introduce a new pattern only after demonstrating why reuse and extension
   cannot satisfy the requirement.** Cite the existing candidates and concrete
   incompatibility (behavior, ownership, lifecycle, security, or dependencies).
   Proximity, convenience, a different language, or a wish to fail slightly
   earlier is not sufficient justification by itself. If a genuine trade-off
   needs a user decision, ask before proceeding.

Do not force reuse of unrelated or unsafe code, or turn a focused task into a
subsystem rewrite. A justified exception must explain its boundary and why it
will not create competing sources of truth. Follow repository instructions.

## Look for convergence opportunities

During subsystem discovery, look for overlapping patterns or competing sources
of truth that could be coalesced or simplified, including in unchanged code.
Do not stop at the first reusable implementation: compare relevant alternatives
and identify the canonical owner, or explain when no clear owner exists.
Prefer extending that owner over perpetuating unnecessary variants.

Report concrete paths, meaningful behavioral differences, and a proposed
consolidation boundary, not merely similar-looking code. Similarity alone does
not justify abstraction; preserve intentional lifecycle, security, and ownership
differences. Recommend applying a bounded consolidation by default; recommend
deferring it only when it requires a larger refactor clearly outside the task's
scope or carries a significant tradeoff, and state that reason. Do not block an
otherwise acceptable change solely on cleanup.

## Review evidence, not assurances

Reviewers must independently search the surrounding subsystem, including
unchanged files; do not accept the author's claim that nothing reusable exists.
For each new pattern, report the existing paths inspected and the reuse,
extension, or justified-exception decision. Flag avoidable duplication with the
canonical path and a targeted correction. If discovery is incomplete, say so
rather than approving the change as pattern-compliant. Report convergence
opportunities separately from defects that must be fixed for the current change,
with the inspected paths, expected benefit, relevant differences or risks, and
proposed boundary, plus an apply-or-defer recommendation. The review policy
applies agreed opportunities by default unless there is a compelling reason to
defer.

## Illustrative example

Paths below are fictional.

- **Failure:** An agent adds a required-environment list and custom validation to
  `scripts/ci/run-tests.sh` while fixing environment-variable injection for CI.
- **Missed context:** `tests/support/preflight.ts`—a different file and directory,
  but the same subsystem and responsibility—already validates the test
  environment using `tests/support/environment-schema.ts` and canonical
  configuration definitions.
- **Required approach:** Trace the test-launch workflow before adding validation.
  Reuse or extend the existing preflight rather than maintaining a second list in
  the shell, unless a concrete incompatibility prevents it. Preserve shell-specific
  credential handling and evaluate when the validator's dependencies become
  available.
- **Convergence:** If discovery reveals other overlapping validation
  implementations, propose consolidating them into the existing preflight where
  compatible. Explain meaningful differences and the proposed boundary. Apply
  bounded consolidation by default; defer it, with the reason, only when it would
  become a larger out-of-scope refactor or carry a significant tradeoff.
