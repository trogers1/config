---
name: review-discuss-mr-comments
description: >-
  Walk through comments.md one unapproved MR thread at a time with Taylor:
  propose the exact draft comment first, then present code evidence and
  assumptions for scrutiny, workshop the response, and record local approval.
disable-model-invocation: true
---

# Discuss MR Comments

Use this interactive, local-only step between `export-mr-comments`,
`address-comments`, `review-flow`, or `review-start-comments` and
`review-post-mr-replies`. Discuss **one thread at a time** with Taylor, not a batch
review or an autonomous fix pass.

Only edit the selected local comments file (default: `comments.md`) and, for
sidecar-linked drafts, add messages to their sidecar threads or, after Taylor
confirms a rejection, delete that thread. Do not change
implementation, tests, or other artifacts; commit; post to GitLab; or resolve
remote threads. Code fixes and posting are separate workflows.

## Open or resume the queue

1. Read the entire comments file, including reviewer text, Robot notes, Reply
   blocks, and `## New threads`. Read the `review-post-mr-replies` skill for the exact
   block syntax and approval rules; reuse those formats, not a new status system.
2. If the file is missing, ask for the MR URL if needed, then use the
   `export-mr-comments` read-only refresh script to create it. If it exists,
   **never refresh or re-render it**: that would discard local discussion and
   approvals. Check its `Merge request:` link against any supplied URL; stop and
   ask on a mismatch or missing identity rather than replacing the file.
3. Build the queue from every unapproved item (see "Order by type and
   severity" for the order). An existing discussion needs attention when it has no
   `Reply — APPROVED`, `Reply — APPROVED, RESOLVE`, or `Reply — POSTED` block.
   A `Thread — DRAFT` block under `## New threads` is also a queue item;
   approved or posted Thread blocks are skipped. `address-comments` supplies
   Reply drafts by default; `review-flow` and `review-start-comments` supply
   new-thread drafts. Discuss their validity and outbound wording the same way.
   Neither a draft nor a Robot resolution note is approval.
   If the repository has `*.comments` sidecar files and the MR URL is known,
   first run
   `bash ~/.agents/skills/address-comments/scripts/stage-sidecar-threads.sh <mr-url> <comments-file>`
   so new sidecar threads, including Taylor's own, join the queue. It only
   appends drafts and never changes existing blocks.
4. Do not use GitLab's resolved status, a Robot resolution note, or a `:robot:`
   reaction as an approval signal or a filter. A locally unapproved thread still
   needs discussion even if a previous agent considers the issue resolved.
5. Briefly report the queue size and how many items are in each group, then
   select the first unapproved item in that order, unless Taylor names another. Any question about
   which item to take, skip, or defer follows "Self-contained briefings" below.
   On resume, trust the file's current state, not remembered session progress,
   and rebuild the order from it. If structure or status headers are malformed or ambiguous,
   stop and ask rather than guessing or silently skipping them.

### Order by type and severity

Every item has a type:

- **Finding:** a problem with the change. Findings also have a severity from
  the reviewer scale: **Critical** (must fix), **Warning** (should fix), or
  **Suggestion** (consider).
- **Simplification:** an optional simplification opportunity, possibly in code
  the MR does not change. It has no severity. It stays separate from findings,
  and approving one for posting does not authorize implementing it; that still
  needs Taylor's explicit go-ahead, as the review policy requires. Its
  outbound text carries no "optional" or "doesn't block" label; if a draft
  has one, remove it while workshopping. Taylor marks a comment as minor with
  the **Approve as a `nit:`** option (step 3).
- **Informational:** no change requested, such as a passed bot scan or an FYI.

Discuss items in this order, not in file order: Critical findings, Warning
findings, simplifications, Suggestion findings, then informational items.
Within one group, keep file order.

- Take the type and severity from the linked sidecar thread's private evidence
  message (`Type:` and `Severity:` lines) when it has them. For existing
  discussions and items without them, assess them yourself after reading the
  comment and the code.
- When sources disagree, use the higher one. This covers two reviewers who
  rated it differently, a `Reviewers: disputed` finding, a recorded rating
  that differs from your assessment, and a rating in Taylor's notes. A type
  disagreement counts too: if one source calls it a finding and another a
  simplification, treat it as a finding at the higher severity given.
- If Taylor sets a type or severity during discussion, his rating wins. Reorder
  the remaining queue if it changes.
- State each item's type, severity, their source, and any disagreement in the
  briefing.

### Sidecar-linked drafts

A Thread header ending in `<!-- sidecar: <path>.comments#<thread-id> … -->` was
staged from that sidecar thread (the path is relative to the comments file).
Keep the reference unchanged when editing the header or approving it; posting
uses it to record the posted note on the thread. A positional header's
`head:<sha>` is the MR head it was staged against; posting refuses it once the
MR moves on.

- If Taylor rejects a sidecar-linked draft, remove its block from `comments.md`
  and delete the thread with
  `sidecar thread delete --file <path>.comments --id <thread-id>`, so restaging
  does not bring it back. Confirm with Taylor before deleting, since the thread's
  later messages go with it.

- Read the thread with
  `sidecar --output json thread get --file <path>.comments --id <thread-id>`
  as part of the evidence. Messages after the first may hold a reviewer's
  private evidence, its agreed/disputed status, or Taylor's notes from Neovim.
  Treat them as leads, as with Robot notes, and verify against the code.
- Record the agreed reasoning and open questions as an `agent` message on that
  sidecar thread instead of in chat, following `local-sidecar-comment-discussion`
  (add messages only; use `--if-last-author-kind`). Never put local reasoning
  inside the outbound Thread body.
- The outbound text lives only in the comments-file draft. Revise it there;
  do not edit the sidecar thread's first message to match.

If current GitLab context is needed, fetch through the `address-comments`
read-only scripts into a separate scratch file and compare it with the local
thread. Never fetch over the working comments file, run raw GitLab CLI commands,
use the write-capable posting script, or silently replace reviewer text. Surface
new remote comments or changed context before seeking approval.

## Self-contained briefings

Assume Taylor has not seen the comment, the code it points at, or earlier
threads in the chat. Before every question about an item, the chat message
must contain everything needed to decide from that message alone. This includes
queue questions such as skipping a bot comment or choosing where to start, and
the approval question. For a thread, that is the full briefing from "Present the
draft first, then its proof" (Where, Draft, What it's about, Proof, Holes), plus:

- **What each option would do:** the exact reply text, the proposed code change
  as a diff, or pseudo-code when the change is not written yet. Label pseudo-code
  as pseudo-code; never present it as actual code.
- **Recommendation:** which option you recommend and why, in one or two
  sentences.

A follow-up question in the same thread may reference the briefing above it
instead of repeating it, as long as anything that changed (revised text, new
evidence) is shown in that message.

Keep the question tool's `details` to a brief summary: one or two lines naming
the item (file and line, type and severity) and what is being decided. Do not
put the briefing, snippets, or full comment text in `details`; they belong in
the chat.

Option labels and descriptions name the concrete outcome, for example "No reply:
leave it unapproved and report it as deferred", not a bare identifier such as a
file and line. If an option leads to another item, summarize that item in the
chat too.

## The per-thread loop

### 1. Present the draft first, then its proof

Read the full thread and the actual referenced code, including the surrounding
function, relevant callers, configuration/schema definitions, and tests needed
to assess the claim. Existing Robot notes and `flow.md` are leads, not evidence
on their own. Trace the behavior rather than judging from the diff fragment.

After queue progress, present the briefing in chat in this order. Do not lead
with a long analysis before showing the draft. Give every section its own
label; none is optional.

1. **Where** — one short block: the item's author (or bot), file and line,
   thread link, and type and severity (with their source and any disagreement).
2. **Draft comment** — show the exact proposed outbound text first, clearly
   labeled DRAFT. For an existing discussion, this is the proposed reply; for a
   new thread, it is the proposed review comment. Save it in the item's existing
   DRAFT block, or create a Reply draft if needed, following the rules below.
   A tentative draft is a starting point for scrutiny, not a verdict.
3. **What it's about** — for an existing discussion, quote the reviewer's
   comment in full (for very long bot output, quote the relevant part and say
   what was left out), then explain the claim or request in plain words. For a
   new thread, say in plain words what behavior is affected and why it matters,
   without repeating the draft. For example: "The server reads the export from
   a bucket that terraform sets. The CI job writes to whatever bucket a CI
   variable holds. Nothing checks that the two are the same."
4. **Proof / evidence** — provide short, real code snippets in fenced blocks
   with file paths and line ranges; line references alone are not enough. Show
   at least one snippet of the referenced code as it is on the branch now. Then
   trace how they support the draft's specific claims. Include
   the caller, schema/config, or test when that relationship determines validity.
   Separate observed facts from inference, current code from proposed changes,
   and tests actually run from tests merely read. Never invent snippets or
   present pseudocode as actual code. Existing Robot notes are not proof.
5. **Assumptions and holes to poke** — state the strongest counterargument,
   relevant guards or alternate paths, missing context, and what would falsify
   or weaken the draft. Distinguish correctness defects from preferences and
   tradeoffs. Flag outdated anchors or branch/MR differences rather than assuming
   local code is what the reviewer saw. If evidence is insufficient, say so and
   make the draft appropriately tentative instead of dressing uncertainty as proof.

Then invite Taylor to question the proof and poke holes in the draft with
**one focused question** that follows "Self-contained briefings": the briefing
is in the chat message, and the question's `details` is only a brief summary.
Ask something such as "What would you like to challenge or clarify
in this draft and its evidence?", and wait. Use the question interaction tool
when available. Because the exact draft is already in the chat, include
**Approve this exact text** and **Approve as a `nit:`** as options alongside
the revision options, so
Taylor can approve an unchanged draft in one step (step 3 applies). Never offer
an intermediate "looks right, move on to approving" option. Do not present the
next thread or dump proposed responses for the whole queue.

### 2. Discuss validity and workshop a response

Stay on this thread across as many turns as needed. Let Taylor interrogate the
proof, ask questions, and challenge assumptions before seeking approval.
Investigate by reading more code and checking evidence. Do not defend the draft
merely because you wrote it, or assume either the reviewer or Taylor is right.
Explain disagreements and revise or withdraw unsupported claims. When revising,
show the updated exact draft first, then the new or changed supporting evidence.

Record the agreed reasoning and outstanding questions in a local Robot note
below the discussion's reviewer end marker. Follow `address-comments`' Robot
note format: `RESOLVED` only when the question is answered without code changes
or the issue is demonstrably already addressed; `UNRESOLVED` when fixes,
verification, or decisions are still outstanding. Approval of wording is not
resolution of the underlying issue. For a new-thread draft, keep local reasoning
out of its outbound body: record it on the linked sidecar thread when there is
one, otherwise keep it in chat.

Keep a running list of every change Taylor has requested for the item. Before
showing a revised draft, check it against the whole list, not only the latest
request, and never drop an earlier request without saying so. If the problem predates the
MR and the draft does not say so, propose adding it.

Workshop the exact outbound text with Taylor. This skill invocation authorizes
local drafting, so create or revise the discussion's `**Reply — DRAFT**` block;
for a new finding, revise its existing `**Thread — DRAFT** <anchor>` block.
Keep one current draft per item instead of accumulating alternative reply
blocks. Preserve any existing posted reply as history; do not rewrite it.

Write for the reviewer/MR author in GitLab Markdown, without local Robot framing
or local-only links. Ground the reply in the agreed evidence. Never say a fix
was made or tests passed unless that has actually happened. When code changes
are still needed, say so honestly; do not implement them in this workflow.

### 3. Obtain explicit approval and save it

Show the **exact final text** in chat and ask whether Taylor approves that text
for this specific thread. The approval question also follows "Self-contained
briefings": the chat message shows the final text and anything that changed
since the briefing, and `details` only summarizes. Discussion, agreement that the issue is valid, a
request to revise wording, or "next" is not approval of a reply. If the final
text has not been shown, show it before asking for approval.

Always offer two approval options: **Approve this exact text** and **Approve
as a `nit:`**. The second approves the shown text with `nit: ` prepended to
its first line and nothing else changed; it counts as explicit approval of
that prefixed text. Omit it when the text already starts with `nit:`.

Only after explicit approval of that text:

- Change `**Reply — DRAFT**` to `**Reply — APPROVED**`, or
  `**Thread — DRAFT** <anchor>` to `**Thread — APPROVED** <anchor>`.
- Use `**Reply — APPROVED, RESOLVE**` only when Taylor explicitly asks for the
  eventual remote resolution too. Never infer this from reply approval.
- For **Approve as a `nit:`**, prepend `nit: ` to the body's first line in
  the same edit, and show the saved first line when confirming.
- Preserve the approved body exactly. If Taylor later requests a substantive
  revision, return it to DRAFT and obtain approval of the revised text.
- Confirm the save and the remaining count, then present the next unapproved item
  in queue order's draft first and proof second, and pause for discussion. Do not require
  a separate "next" after approval.

If Taylor defers or skips an item, leave it unapproved and move on only at his
request. Track deferrals for this session so the loop does not immediately
revisit them; they remain eligible on a later resume. Stop when asked. Do not
force an approval just to finish the queue.

## File editing and handoff

- Use targeted file edits, not an ad-hoc script or a whole-file rewrite.
- Preserve the MR link, discussion headings, `Thread:` links, reviewer markers,
  all text between reviewer markers, unrelated notes, anchors, and other items'
  drafts/approvals. Reply blocks belong below `<!-- reviewer-comments:end -->`.
- Re-read the current item before saving; if its text or approval state changed
  during discussion, reconcile it with Taylor rather than overwriting it.
- Approval is per item. Never approve related threads in bulk merely because
  their issues overlap; cross-reference them while still discussing each.
- Do not invent an approved "no reply" block or empty reply to remove an item
  from the queue. If Taylor wants no response, leave it unapproved and report
  that decision as a deferral; the posting workflow needs real outbound text.
- At completion or pause, summarize approved items, deferred/unapproved items,
  and outstanding fixes. State explicitly that nothing was posted and no code
  was changed. `comments.md` remains an uncommitted local working file.

Use `review-post-mr-replies` later to validate, preview, and publish approved blocks.
Local approval here is **not** permission to post: that skill must show a fresh
preview and obtain separate explicit approval in chat before any remote write.
