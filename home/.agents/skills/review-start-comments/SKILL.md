---
name: review-start-comments
description: >-
  Review a local branch or GitLab MR and leave each finding as a sidecar
  comment thread on the code, then stage the threads as Thread drafts in
  comments.md for one-at-a-time approval and posting.
disable-model-invocation: true
---

# Start a Sidecar Review

Use this workflow to kick off a full review of a local branch or a GitLab MR.
The output is a set of sidecar comment threads (`<file>.comments`) attached to
the code, not an HTML report. For an MR, the threads are then staged as
`Thread — DRAFT` blocks in `comments.md` so the rest of the existing MR loop
can take over:

1. **`review-start-comments`** (this skill): review, write sidecar threads, and
   stage them for an MR.
2. Taylor adds his own sidecar comments in Neovim whenever he likes. Restaging
   picks them up.
3. **`review-discuss-mr-comments`**: walk through each draft with Taylor and
   record his explicit approval.
4. **`review-post-mr-replies`**: preview, get separate approval, post, and record each
   posted note back on its sidecar thread.

This skill never posts to GitLab, approves drafts, or changes implementation
code. Use the `review-flow` skill instead when Taylor wants the narrative HTML
review.

## Tools and boundaries

- Read and write sidecar threads **only through the `sidecar` CLI**. Follow the
  `local-sidecar-comment-discussion` skill's rules: never edit a `.comments`
  file directly, never move or delete threads or messages, and never copy
  tracking excerpts into messages. `sidecar --help` documents every command.
- Access GitLab only through the read-only scripts in
  `~/.agents/skills/address-comments/scripts`. Do not run `glab` directly. The
  scripts used here are `fetch-mr.sh`, `list-mrs.sh`,
  `refresh-all-comments-md.sh`, `stage-sidecar-threads.sh`, and
  `preview-replies.sh`. Never run
  `post-replies.sh`.
- Never refresh over an existing `comments.md`. Refreshing rewrites the whole
  file and drops Taylor's local notes, drafts, approvals, and posted history.

## 1. Establish what is being reviewed

**Local branch:** compare the current branch with remote `staging` unless
Taylor names another baseline. Review the complete branch diff, not only the
latest commit, plus any uncommitted changes Taylor asks to include.

**GitLab MR:** given an MR URL:

```sh
bash ~/.agents/skills/address-comments/scripts/fetch-mr.sh <mr-url>
```

Check `state` first. If the MR is not `opened`, or its latest notes say it was
replaced or superseded, stop and tell Taylor before reviewing. To find MRs by
author or branch (for example, "all of Rudy's open MRs"), use
`list-mrs.sh <any-project-url> --author <username>` instead of probing MR
numbers.

The review needs `git fetch` to compare against the MR head. If a fetch fails
because the sandbox cannot write `.git` (for example `Operation not
permitted` on `FETCH_HEAD`), stop and ask Taylor to switch to a Git-capable
Guard profile instead of reviewing a stale checkout.

Read the title, description, `source_branch`, `target_branch`, and
`diff_refs`. Review the diff from `diff_refs.base_sha` to the local `HEAD`,
using `origin/<target_branch>` as the baseline when that SHA is not available
locally. Check that local `HEAD` equals `diff_refs.head_sha`. If it does not,
tell Taylor before reviewing and do not check out, pull, or reset anything
without his go-ahead. Threads can still be written, but staging will turn them
into general drafts, because their line numbers may not match the MR diff.

Then export every existing human discussion to a **scratch** file and read it,
so the review builds on what reviewers already said:

```sh
bash ~/.agents/skills/address-comments/scripts/refresh-all-comments-md.sh <mr-url> <scratch-dir>/mr-comments.md
```

**Jira:** when given a ticket key or URL, follow the `review-flow` skill's Jira
section to read the acceptance criteria with the read-only `jira-ticket` CLI.

## 2. Review with two independent reviewers

Read and follow `../review-policy/SKILL.md` for reviewer independence, parallel
dispatch, and finding reconciliation. Use the same review standard as
`review-flow`: its opening red flags (casts outside validation, hard-coded
values that exist elsewhere, returning `undefined` or `continue` instead of
throwing) and the canonical testing standards.

Ask each reviewer to report every finding with:

- the source path and **current working-tree** line or line range,
- a proposed comment for the MR author,
- the evidence, with real code snippets and line references,
- its type (`Finding` or `Simplification`), a severity for findings
  (`Critical`, `Warning`, or `Suggestion`), and the assumptions that would
  weaken it,
- whether the MR introduced the problem or it predates the MR (with the
  `git blame` or base-diff evidence),
- the standing convention it breaks, if any (Taylor's `AGENTS.md` defaults,
  `~/.agents/snippets/tests.md`, or a repo doc), and whether other instances
  of the same pattern exist outside the finding's anchor.

Reconcile the two reports as the review policy requires. Findings both
reviewers agree on and unresolved disagreements both become threads. Mark the
difference in the private evidence message (step 3) so Taylor can decide during
discussion. Skip any finding already raised in an existing MR discussion; list
it with its thread link in the final report instead. Optional simplification
opportunities, reconciled the same way, also become threads (see step 3), so
`review-discuss-mr-comments` can bring them up in a later session.

## 3. Write one sidecar thread per finding

Before writing, list existing threads on each target file
(`sidecar --output json thread list --file <path>.comments`) so you do not
duplicate one of Taylor's comments. If he already raised the same point, add
your evidence as a reply to his thread instead of starting a new one.

Each thread is created on `<source path>.comments` with
`--author-kind agent --author-name review` and has two messages:

1. **The outbound comment.** This is exactly what staging copies into the
   draft and what would eventually be posted. Write it for the MR author as
   standalone GitLab Markdown. Do not include Robot framing, local-only links,
   reviewer-status labels, or line numbers (the anchor supplies them). Outside
   code fences it must not contain a bare `---` line, a `## ` heading, or a
   line starting with `**Thread` or `**Reply`; staging refuses such bodies.
   Never start it with `[local]`.
   - When the problem predates the MR, say so plainly ("This predates the
     MR, but ...") so the author knows why it is being raised.
   - When the finding breaks a standing convention, name the convention in
     a sentence (for example, derive values from existing config and
     constants instead of redefining them; prefer behavioral tests through
     the public entry point). If other instances exist, add "This isn't the
     only instance; I'd recommend a pass to look for others."
   - Do not label comments as optional or non-blocking. Taylor marks one as a
     `nit:` during approval in `review-discuss-mr-comments`; do not add it
     here.
2. **Private evidence** for Taylor, never posted. Include the real code
   snippets with paths and lines, the reasoning, and either
   `Reviewers: agreed` or `Reviewers: disputed` with each reviewer's position.
   Add a `Type: Finding` or `Type: Simplification` line, a `Severity:` line
   for findings (`Critical`, `Warning`, or `Suggestion`), and the assumptions
   or holes to poke. When the reviewers gave different types or severities,
   record each one; discussion uses the higher.

For a simplification opportunity, anchor the thread at its main location, even
when that is in a file the MR does not change. Write the outbound comment as a
plain proposal, with no `Optional simplification:` prefix or "doesn't block
the MR" disclaimer. In the private evidence message, use `Type: Simplification` with no severity, and
include the concrete paths, expected benefit, risks, and bounded proposal that the review
policy requires.

Locations:

- One line: `line:<N>`.
- Lines S through E: `range:<S>:1-<E+1>:1`. If E is the file's last line, use
  `range:<S>:1-<E>:<C>` instead, where C is one more than the byte length of
  line E. Sidecar columns are 1-based UTF-8 bytes, and the end is exclusive.
- A finding about a whole file, or the MR as a whole: `file`, on the most
  relevant file.

Pass bodies on stdin with a quoted heredoc so Markdown survives:

```sh
thread_id="$(sidecar --output json thread create \
  --file src/app.ts.comments --location range:12:1-15:1 \
  --author-kind agent --author-name review --body-file - <<'EOF' | jq -er '.result.thread.id'
This retry limit duplicates `MAX_RETRIES` from `config.ts`. Can we import it instead?
EOF
)"
sidecar --output json message add \
  --file src/app.ts.comments --thread "$thread_id" \
  --author-kind agent --author-name review --body-file - <<'EOF'
Evidence: ...

Reviewers: agreed
EOF
```

Run `sidecar validate --file <path>.comments` for every sidecar you wrote. If
the CLI rejects a file, stop and tell Taylor which file and why; do not repair
it by hand.

## 4. Stage the threads for the MR

Skip this step for a local branch without an MR. Staging can run later, once an
MR exists.

- If `comments.md` does not exist at the repository root, create it with
  `refresh-all-comments-md.sh <mr-url> comments.md`. If it exists, check that
  its `Merge request:` line is this MR, and stop and ask if it is missing or
  names another MR.
- Stage every sidecar thread in the repository that has not been staged yet:

  ```sh
  bash ~/.agents/skills/address-comments/scripts/stage-sidecar-threads.sh <mr-url>
  ```

  This includes Taylor's own threads. Threads whose first message starts with
  `[local]`, and threads already linked to a GitLab note, are skipped. Staging
  runs `sidecar sync` first so locations follow recent edits, and appends one
  `Thread — DRAFT` block per new thread under `## New threads`. It never changes
  existing blocks, so rerunning it after Taylor adds comments is safe. A
  thread deleted from the sidecar is never staged again; that is how Taylor
  declines one (also delete its draft from `comments.md`). If staging refuses a
  thread (lost or unresolved location, external author, a path that cannot be
  referenced, or a body that would break `comments.md`), report the reason;
  fixing it is Taylor's call. If it aborts on MR diff data, report the error;
  do not work around it.
- Run `bash ~/.agents/skills/address-comments/scripts/preview-replies.sh <mr-url> comments.md`
  to confirm the file still parses. Drafts are not posted.

## 5. Report

Summarize:

- each thread created (`path:line`, a one-line summary, agreed or disputed),
- findings skipped because an MR discussion already covers them, with links,
- the staging result: positional versus general drafts, and why any thread
  fell back to general,
- simplification threads created, listed separately from findings,
- what was verified and what was not run. Review by inspection is not test
  execution.

State that nothing was approved or posted. Next steps: Taylor can add sidecar
comments of his own (rerun staging afterwards), then use
`review-discuss-mr-comments` to approve drafts and `review-post-mr-replies` to post
them.
