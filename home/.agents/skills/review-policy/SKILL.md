---
name: review-policy
description: >-
  Governs code-review delegation, independent parallel reviewers, finding
  reconciliation, and review completion. Use before requesting reviewer
  subagents, including focused fixes, reviews during implementation, and
  comprehensive branch reviews. Does not require HTML review artifacts or
  a multi-worker implementation workflow.
---

# Review policy

This is the shared review policy for routine implementation reviews,
`orchestrate`, and `review-flow`. It governs the parent coordinating the review;
each reviewer remains responsible for independently inspecting the change.

## Required reviewer guidance

Every reviewer must read these canonical snippets in full before inspecting
code, and apply them subject to repository instructions:

- `~/.agents/snippets/code.md` (Code Style)
- `~/.agents/snippets/types.md` (Typesafety and Casting)
- `~/.agents/snippets/patterns.md` (Subsystem Pattern Reuse)
- `~/.agents/snippets/tests.md` (Testing Standards)
- `~/.agents/snippets/testchanges.md` (Pre-existing Test Changes)
- `~/.agents/snippets/security.md` (Security Review)

Inspect the surrounding subsystem, including unchanged implementations and their
call sites, for existing patterns before approving a new one. Require the reuse,
extension, or justified-exception evidence specified in `patterns.md` in each
reviewer's report; a diff-only inspection is insufficient.

Include these requirements in each delegated review task, even when using an agent other than the shared
`reviewer` agent. Expand `~` to the current user's home directory for file tools;
these canonical shared paths do not depend on the agent's prompt or skill symlink
location. Do not rely on slash commands, snippet toggles, or the parent's context
being inherited. If any required file cannot be read, report the blocker and do not
mark the review complete.

## Two independent parallel reviewers

By default, delegate each review to **two independent, read-only reviewer
agents running in parallel** over the same frozen change set, acceptance
criteria, and comparison baseline. Give both the same repository instructions
and review constraints. Use two instances of the shared `reviewer` agent rather
than separate agent definitions per theme. Assign one reviewer each emphasis
below, and include its assignment explicitly in the delegated task:

- **Correctness emphasis:** trace behavior, error paths, security boundaries,
  subsystem integration, and regression coverage, including justification for
  every changed, removed, or loosened pre-existing test (see `testchanges.md`).
- **Reuse emphasis:** independently discover existing subsystem patterns and
  inspect canonical definitions, configuration, schemas, type derivation, and
  code-style consistency. Check whether new code should reuse or extend an
  existing owner instead. This reviewer is responsible for a complete
  **Type-Safety Ledger** (see the `reviewer` output format and `types.md`).

These are priorities, not ownership boundaries: **both reviewers inspect the
full change and apply all required snippets**. Neither may skip correctness,
pattern discovery, testing standards, or type/style checks because the other has
that emphasis; the correctness reviewer still checks types and reports its own
ledger entries.
Keep these assignments in this shared policy; review and orchestration skills
should reference it rather than duplicate reviewer definitions or launch rules.
If another agent is used for a review, include the same full-scope requirements
and emphasis assignment in its task.

Add a specialist reviewer when the change warrants domain expertise (for example,
infrastructure, migrations, or concurrency). A specialist
supplements the two full-scope reviewers; it does not replace either. Apply the
same required guidance and finding-reconciliation rules to specialist reviews.

## Security pass

Before launching reviewers, check the change against the triggers in
`security.md`. If any trigger matches, or you are unsure, launch a third
reviewer in parallel with the **security emphasis**: trace every trust boundary
the change touches and apply the full security checklist in `security.md`. Use
the shared `reviewer` agent, as for the other two. It is a specialist, so it
supplements the two full-scope reviewers rather than replacing either.

If a full-scope reviewer reports that a security pass is needed and none ran,
run one against the same frozen change before closing the review. Its findings
follow the same reconciliation rules: a security finding is implemented only
when both full-scope reviewers also agree with it after seeing the attack
description. Report findings with no agreement to Taylor rather than dropping
them.

Identify the reviewed version with a commit or captured working-tree diff. If
that version changes during review, disclose the change and have both reviewers
inspect the affected final changes before closing the review. Repeated reports,
resumes, or approvals from one reviewer do not constitute two independent reviews.
If two reviewers are unavailable, report that limitation and ask before
substituting a single review.

For Pi reviewer launches, omit the `writes` field entirely, including on parallel
`tasks` entries; do not pass `writes: []`. Keep the `builtin:read-only` profile to
enforce read-only access. As a temporary workaround for the current scope coupling,
omitting `writes` avoids exporting an empty `PI_SUBAGENT_PERMISSIBLE_GLOBS`, which
also blocks contextual reads and searches. Do not broaden the reviewer profile or
supply a write scope merely to enable review access.

Reviewers do not edit the implementation or shared review artifacts. The parent
owns integration and artifacts such as `flow.json` and `flow.html`, when requested.
An ordinary review does not require those artifacts or an orchestration ledger.

## Reconcile findings before correcting them

Collect both independent reports before sharing findings for reconciliation.
Have each reviewer assess findings raised only by the other, using concrete code
paths and evidence. Implement a review-requested change **only when both reviewers
explicitly agree on the finding and the proposed correction**, and the change is
within the user's authorized scope. Silence, omission, or matching severity labels
are not agreement.

Keep corrections targeted; agreement on a defect does not authorize unrelated
refactoring or additional features. Review consensus alone does not authorize
implementation during a review-only request or bypass human approval gates.

If reviewers disagree or cannot agree on a correction, present the finding,
evidence, and disagreement to Taylor; do not implement it unilaterally. Report
agreed findings and unresolved disagreements separately.

## Apply suggestions and simplifications by default

Reviewers report non-blocking suggestions and simplification opportunities
discovered in the relevant subsystem, including unchanged files. Include concrete
paths, expected benefit, meaningful differences or risks, and a bounded proposal.
Do not expand discovery into an unrelated repository-wide audit. Keep them
separate from current-change defects and do not block approval solely on them.

Apply the same independent reconciliation; distinguish agreed items from
unresolved disagreements rather than presenting one reviewer's suggestion as
consensus. Taylor's standing preference is that **agreed suggestions and
simplifications are implemented by default** alongside agreed defect
corrections, without asking first. Defer an agreed item only for a compelling
reason, such as:

- it requires a larger refactor clearly outside the task's scope (for example,
  touching many unrelated call sites or another subsystem's ownership);
- it carries a significant tradeoff Taylor has not accepted (behavior or API
  changes, compatibility, performance, security, or meaningful added risk); or
- the request is review-only or behind a human approval gate.

"Optional" or "nice to have" is not by itself a reason to defer. Have each
reviewer recommend **apply** or **defer** per item, and state the specific reason
for any deferral. Report applied items in the final report, and list deferred
items under **Deferred Suggestions** with their reasons so Taylor can choose to
authorize them.

## Verify and close against the final version

Verify authorized, agreed corrections and applied suggestions with the relevant bounded checks. Have both
reviewers inspect the corrections against the final version before marking their
findings resolved. Confirm reports refer to current code rather than a cached or
superseded diff; a stale approval does not cover subsequent changes.

The final report should distinguish review findings, unresolved disagreements,
and verification results. State who ran the checks and which checks were not run;
inspection-only reviewer approval is not independent test execution. Do not
represent one reviewer's repeated completion notifications as additional review
coverage.
