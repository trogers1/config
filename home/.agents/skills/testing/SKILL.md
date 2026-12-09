---
name: testing
description: >-
  Reviews and refactors test design toward behavioral, production-like tests.
  Use when auditing a repo's test suite, planning a test rewrite, or deciding
  whether existing tests should be lifted to the public entry point, dropped to
  a lower level, or reshaped to survive implementation changes.
---

# Test Design Review & Refactor

Use this skill when Taylor asks you to review how tests are *designed* (not just
whether they pass) or to refactor a suite. This skill owns the review/refactor
workflow, not a separate set of testing standards.

## Required guidance

Before inspecting or changing tests, read `~/.agents/snippets/tests.md` (Testing
Standards) and `~/.agents/snippets/testchanges.md` (Pre-existing Test Changes)
in full and apply them subject to repository instructions. Expand `~`
to the current user's home directory for file tools; this canonical installed
path does not depend on the skill's symlink location. Do not rely on snippet
activation or inherited context. If either cannot be read, report the blocker rather
than completing the task without it.

For delegated code review, also read and follow `../review-policy/SKILL.md`.

## Review workflow

1. **Map the suite.** Group test files by the layer they target: public entry
   point, internal modules, helpers, or pure functions. Identify the repository's
   actual verification commands and test-environment setup.
2. **Trace the real flow.** Follow callers through the public entry point to
   configuration, transformations, and dependencies. Identify which boundaries
   tests actually exercise and which they replace or bypass.
3. **Evaluate against the testing snippet.** Record concrete evidence of
   behavioral coverage, implementation coupling, fragmented flows, duplicated
   logic, and justified or unjustified lower-level tests. Inventory test doubles,
   their reasons, and what real behavior each leaves unverified. Assess whether
   isolated real dependencies or authorized test-service calls can replace them.
4. **Check drift exposure.** Inspect canonical boundary schemas, fixture
   provenance, and checks against real dependencies. Distinguish structural
   validation from evidence of behavioral fidelity; identify unverified
   assumptions rather than treating schema-valid fixtures as proof.
5. **Propose a bounded target design.** Specify which tests lift to the public
   entry point, which remain low-level and why, which are redundant, and which
   substitutions should be removed or retained with justification. Identify
   existing schema owners to reuse or extend and remaining integration gaps.
   Do not turn the recommendation into a rewrite-all-at-once plan.

## Refactor workflow

When authorized to refactor:

1. Establish the relevant baseline using the repository's real verification
   commands in an isolated test environment. Report unavailable dependencies or
   credentials; do not silently replace them or access live systems.
2. Make one bounded change at a time against the proposed design. Trace fixture
   setup through existing entry points and reuse existing test infrastructure
   before introducing another harness or service substitute.
3. Run the narrowest check that exercises each changed behavior, then the
   relevant broader checks. Distinguish checks run against real dependencies
   from checks run against substitutes, and record checks not run.
4. Keep changes incremental and suitable for atomic commits; do not rewrite the
   suite in bulk unless explicitly asked.

## Output

For a review, deliver:

- A short layer map and dependency/substitution inventory.
- Concrete issues mapped to the canonical testing standards, with paths.
- A bounded target design, including justified exceptions and unverified gaps.
- An ordered change plan with the verification command for each step.

For a refactor, additionally summarize changes made, verification results,
remaining assumptions, and checks not run. Do not claim real-integration coverage
for paths verified only against substitutes.
