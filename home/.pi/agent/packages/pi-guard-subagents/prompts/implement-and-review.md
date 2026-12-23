---
description: Worker implements, then review rounds under review-policy until approval or five rounds
---

Before starting, read `~/.agents/skills/review-policy/SKILL.md` in full (expand `~` to the current user's home directory). It governs every review round below: reviewer count and emphasis assignments, the security pass, the frozen change set, reconciliation, and closing against the final version. Execute this workflow with SEPARATE subagent tool calls (not a chain).

1. Call subagent with agent "worker" to implement: $@
   Note the worker's `session: <id>` line and summary from the result.
   If the worker returns before reporting that the plan is fully implemented, start a new worker. Do this iteratively until the worker completes the implementation above.
   If the task can be split up into non-overlapping parts, feel free to call subagent with parallel "worker" agents.
2. **Review round:** freeze the change set (a commit or a captured working-tree diff) and run one review round as `review-policy` requires: two independent full-scope reviewers in parallel with the correctness and reuse emphases, plus a security reviewer when `security.md` triggers match or you are unsure. Give every reviewer the same frozen change, the task "$@", and the worker's summary, but never another reviewer's verdict or reasoning before reconciliation. Note each reviewer's `session: <id>` and verdict.
3. Reconcile the findings as `review-policy` requires. If every reviewer returns `APPROVE` with no agreed findings or agreed suggestions to apply, the workflow is approved.
4. Otherwise, resume the original worker session with the agreed corrections and suggestions verbatim, capture its fix summary, freeze the new change set, and run another review round by resuming the same reviewer sessions against it. Report unresolved disagreements to Taylor instead of implementing them.
5. A round is one set of reviewer verdicts. If the fifth round still has a `REQUEST_CHANGES` verdict, stop without another fix and report `ABORT` with the remaining findings.

Every requested fix must receive a re-review from the reviewers in the round that requested it; never infer approval from worker verification. Report each round's verdicts, reconciliation outcome, and the final outcome. Include cost context: worker and reviewer resumes avoid fresh ramp-up. Report numeric cost when the tool provides it.
