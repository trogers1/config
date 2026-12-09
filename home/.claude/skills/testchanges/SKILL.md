---
name: testchanges
description: "Snippet (append): Changed, removed, or loosened pre-existing tests are red flags until justified"
disable-model-invocation: true
---

# Changes to Pre-existing Tests

Treat every change to a pre-existing test as a red flag until it is justified.
Existing tests encode behavior callers already rely on. Editing an assertion,
expected value, fixture, or setup so that a change passes is how regressions get
through review. This includes deleting or renaming a test and loosening what it
checks: partial instead of exact matches, removed assertions, wider tolerances, or
added skips or retries. It also includes generated cases that disappear because
shared data, a registry, or a parameter list changed, even when no test file did.

## Two questions every change must answer

Every changed, removed, or loosened pre-existing test must answer both questions:

1. **Why did it change?** The reason should be obvious from the diff. Examples: an
   intended change to the public contract, a renamed entry point, or a fixture
   moved onto its canonical schema. If the reason is not obvious, it is a review
   finding. The author must give a reason that holds up in review and then make it
   visible in the code through naming, derived expectations, or structure. Use a
   comment only as a last resort.
2. **Why not a new test?** A new edge case, input, or branch gets its own test
   next to the existing one, not folded into it. Change an existing test only when
   its original expectation is now wrong or its setup no longer matches the real
   contract. When a test is removed, the test that now covers its behavior should
   be identifiable in the diff.

These reasons are not enough on their own: the implementation changed, the new
output differs, or the edit was convenient during a refactor. Updating an expected
value requires explaining why the old value was wrong.

## Derived inputs should not require test edits

Inputs, supported values, and contract constants that are derived from their
canonical source should not need editing in tests when those values change. If a
test must be edited because an input, enum member, configured value, or fixture
shape changed, that shows it duplicated something it should have derived. Fix it
by deriving the value from the canonical owner (see "Contract fidelity and
independent expectations" in `~/.agents/snippets/tests.md`), not by updating the
copied literal. Deriving inputs does not permit deriving expected outcomes from
the logic under test. Expectations stay independent, so a changed expectation
still needs its own justification under the questions above.

## Reviewers identify these changes

Reviewers identify these changes themselves. Inspect the test-file diff, and when
the repository provides tooling that lists collected test names, compare its
output on the base and head revisions so that removed or renamed generated cases
are caught. Raise a finding for each change that lacks a satisfactory answer to
both questions.
