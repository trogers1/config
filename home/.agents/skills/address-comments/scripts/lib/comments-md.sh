#!/usr/bin/env bash
# The comments.md format, shared by every script that reads it: structure
# parsing, the sidecar reference carried on Thread headers, and where those
# references may point. Makes no GitLab requests.
#
# A Thread header may end with
#   <!-- sidecar: <path>.comments#<thread-id> [head:<sha>] -->
# <path> is relative to the comments file's directory (the repository root),
# with no whitespace, control characters, `#`, leading `/`, or empty, `.` or
# `..` segments; <thread-id> is lowercase hex and dashes. head:<sha> records the
# MR head commit a positional draft was staged against.

# Field separator for manifest rows. Unlike tab, a non-whitespace IFS character
# never collapses empty fields in `read`.
# shellcheck disable=SC2034 # used by the scripts that source this file
COMMENTS_MD_US=$'\x1f'

# Author name of the message post-replies.sh adds to a sidecar thread after
# posting it.
# shellcheck disable=SC2034 # used by the scripts that source this file
COMMENTS_MD_SIDECAR_POST_AUTHOR=review-post-mr-replies

# awk functions prepended to every program that reads comments.md text.
# shellcheck disable=SC2016 # awk source, not shell
COMMENTS_MD_AWK_DEFS='
  # The opening fence (``` or ~~~ run) of a line, or "".
  function fence_of(line,   s) {
    if (match(line, /^ *(```+|~~~+)/)) { s = substr(line, RSTART, RLENGTH); sub(/^ +/, "", s); return s }
    return ""
  }
  # Whether line closes fence: same character, at least as long, nothing after it.
  function closes_fence(line, fence,   f) {
    f = fence_of(line)
    return f != "" && substr(f, 1, 1) == substr(fence, 1, 1) && length(f) >= length(fence) && line ~ /^ *(```+|~~~+) *$/
  }
  # Why ref is not a valid <path>.comments#<thread-id> reference, or "".
  function sidecar_ref_problem(ref,   i, n, path, id, segs, rest) {
    i = index(ref, "#")
    if (!i) return "expected <path>.comments#<thread-id>"
    path = substr(ref, 1, i - 1); id = substr(ref, i + 1)
    if (index(id, "#")) return "the path must not contain #"
    if (id !~ /^[0-9a-f-]+$/) return "the thread id must be lowercase hex digits and dashes"
    if (path !~ /[^\/]\.comments$/) return "the path must name a <file>.comments sidecar"
    if (path ~ /^\//) return "the path must be relative to the comments file directory"
    if (path ~ /[[:space:][:cntrl:]]/) return "the path must not contain whitespace or control characters"
    n = split(path, segs, "/")
    for (i = 1; i <= n; i++) if (segs[i] == "" || segs[i] == "." || segs[i] == "..") return "the path must not contain empty, . or .. segments"
    return ""
  }
  # Split a Thread header into sc_hdr (without the sidecar comment), sc_ref and
  # sc_head. Returns why the sidecar comment is malformed, or "".
  function parse_sidecar_comment(line,   c, n, parts, p) {
    sc_hdr = line; sc_ref = ""; sc_head = ""
    if (!index(line, "<!-- sidecar:")) return ""
    if (!match(line, / <!-- sidecar: [^ ]+( head:[^ ]+)? -->[[:space:]]*$/))
      return "malformed sidecar reference (expected a trailing `<!-- sidecar: <path>.comments#<thread-id> [head:<sha>] -->`)"
    c = substr(line, RSTART); sc_hdr = substr(line, 1, RSTART - 1)
    sub(/^ <!-- sidecar: /, "", c); sub(/ -->[[:space:]]*$/, "", c)
    n = split(c, parts, " ")
    sc_ref = parts[1]
    p = sidecar_ref_problem(sc_ref)
    if (p != "") return "malformed sidecar reference " sc_ref ": " p
    if (n == 2) {
      sc_head = parts[2]; sub(/^head:/, "", sc_head)
      if (sc_head !~ /^[0-9a-f]+$/ || length(sc_head) != 40) return "malformed head in sidecar reference (expected head:<40-hex sha>): " parts[2]
    }
    return ""
  }
'

# Print why ref is not a valid sidecar reference, or nothing.
comments_md_sidecar_ref_problem() {
  COMMENTS_MD_REF="$1" awk "$COMMENTS_MD_AWK_DEFS"'
    BEGIN { p = sidecar_ref_problem(ENVIRON["COMMENTS_MD_REF"]); if (p != "") print p }'
}

# Fail unless dir (already resolved with pwd -P) is its repository's root.
comments_md_require_repo_root() {
  local dir="$1" label="$2" root
  root="$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" || {
    echo "$label must be at the root of a git repository: sidecar references and diff paths are root-relative" >&2
    exit 1
  }
  root="$(cd "$root" && pwd -P)"
  if [[ "$dir" != "$root" ]]; then
    echo "$label must be at the repository root ($root): sidecar references and diff paths are root-relative" >&2
    exit 1
  fi
}

# Print the absolute sidecar file for ref, relative to dir (resolved with
# pwd -P). Fails on a malformed reference, a symlinked sidecar, or a file that
# resolves outside dir.
comments_md_sidecar_file() {
  local dir="$1" ref="$2" problem path parent
  problem="$(comments_md_sidecar_ref_problem "$ref")"
  if [[ -n "$problem" ]]; then
    echo "malformed sidecar reference $ref: $problem" >&2
    exit 1
  fi
  path="${ref%%#*}"
  parent="$(cd "$dir/$(dirname "$path")" 2>/dev/null && pwd -P)" || {
    echo "sidecar reference $ref: directory $(dirname "$path") not found under $dir" >&2
    exit 1
  }
  if [[ "$parent" != "$dir" && "$parent" != "$dir/"* ]]; then
    echo "sidecar reference $ref resolves outside $dir" >&2
    exit 1
  fi
  if [[ -L "$parent/$(basename "$path")" ]]; then
    echo "sidecar reference $ref is a symlink; refusing to follow it" >&2
    exit 1
  fi
  printf '%s\n' "$parent/$(basename "$path")"
}

# Parse comments.md into out_dir. Fails (exit 2, message on stderr) on any
# structure post-replies.sh cannot post from.
#
# render-comments-md.sh wraps each discussion's reviewer notes in
# `<!-- reviewer-comments:begin/end -->` and refuses notes containing those
# markers, so everything between them is reviewer text and is never parsed as
# structure. A discussion is a `## ` heading whose first non-blank line is its
# `Thread:` link; Reply blocks count only after that discussion's end marker. A
# block's body runs from the line after its header to the next bare `---`
# outside a code fence, the next `## ` heading, or EOF. New threads are
# `**Thread — …**` blocks under a single `## New threads` heading, which has no
# Thread: link and holds no Reply blocks.
#
# Writes to out_dir:
#   file_mr_url   the `Merge request:` link
#   manifest      one row per APPROVED block, fields separated by
#                 $COMMENTS_MD_US: seq, kind (reply or thread), heading, thread
#                 note id, header line number, header text, resolve, thread
#                 type, path, start line, end line, sidecar reference, sidecar
#                 head
#   body.<seq>    each APPROVED block's body, trimmed
#   sidecar_refs  the sidecar reference of every Thread block, any state
#   new_section   "<start> <end>": the `## New threads` heading line and its
#                 last non-blank line, or "0 0" when there is none
comments_md_parse() {
  local comments_file="$1" out_dir="$2"
  awk -v work_dir="$out_dir" -v us="$COMMENTS_MD_US" "$COMMENTS_MD_AWK_DEFS"'
  function fail(msg) { print FILENAME ":" NR ": " msg > "/dev/stderr"; failed = 1; exit 2 }
  function close_block() {
    if (!in_block) return
    in_block = 0
    if (body_lines == 0) fail("empty Reply body for " heading)
    close(body_file)
  }
  BEGIN {
    seq = 0; in_block = 0; fence = ""; heading = ""; note_id = ""; mr_line = ""
    new_start = 0; new_end = 0
    begin_marker = "<!-- reviewer-comments:begin -->"
    end_marker = "<!-- reviewer-comments:end -->"
    # preamble: before the first heading; head: awaiting the Thread: line;
    # pre: between Thread: and the begin marker; comments: reviewer text;
    # local: after the end marker; orphan: a heading with no Thread: line;
    # new: the `## New threads` section.
    phase = "preamble"
    printf "" > (work_dir "/manifest")
    printf "" > (work_dir "/sidecar_refs")
  }
  {
    line = $0
    if (index(line, us)) fail("unexpected control character (0x1f)")
    if (phase == "new" && line !~ /^[[:space:]]*$/ && !(fence == "" && line ~ /^## /)) new_end = NR
    if (phase == "comments") {
      if (line == end_marker) phase = "local"
      else if (line == begin_marker) fail("nested " begin_marker " in " heading)
      next
    }
    if (phase == "head") {
      if (line ~ /^[[:space:]]*$/) next
      if (line ~ /^Thread: \[![0-9]+\]\([^)]*#note_[0-9]+\)$/) {
        match(line, /#note_[0-9]+\)$/)
        note_id = substr(line, RSTART + 6, RLENGTH - 7)
        phase = "pre"
        next
      }
      phase = "orphan"
    }
    f = fence_of(line)
    if (fence != "") {
      if (closes_fence(line, fence)) fence = ""
    } else if (f != "") {
      fence = f
    } else {
      if (line == "## New threads") {
        close_block()
        if (new_start) fail("more than one ## New threads section")
        new_start = NR; new_end = NR
        heading = "New threads"; note_id = ""; phase = "new"
        next
      }
      if (line ~ /^## /) {
        close_block()
        heading = substr(line, 4); note_id = ""; approved_here = 0; phase = "head"
        next
      }
      if (phase == "preamble" && mr_line == "" && line ~ /^Merge request: \[![0-9]+\]\([^)]+\)$/) {
        mr_line = line
        sub(/^Merge request: \[![0-9]+\]\(/, "", mr_line); sub(/\)$/, "", mr_line)
        next
      }
      if (line == begin_marker) {
        if (phase != "pre") fail(begin_marker " outside a discussion header in " heading)
        phase = "comments"
        next
      }
      if (line == end_marker) fail(end_marker " without a matching begin marker in " heading)
      if (line ~ /^---[[:space:]]*$/ && in_block) { close_block(); next }
      if (line ~ /^\*\*Thread/) {
        close_block()
        if (phase != "new") fail("Thread block outside the ## New threads section (under " heading ")")
        problem = parse_sidecar_comment(line)
        if (problem != "") fail(problem ": " line)
        if (sc_ref != "") print sc_ref > (work_dir "/sidecar_refs")
        if (line ~ /^\*\*Thread — (DRAFT|POSTED)\*\*/) next
        hdr = sc_hdr
        n = split(hdr, parts, " ")
        if (hdr ~ /^\*\*Thread — APPROVED\*\* general[[:space:]]*$/) {
          thread_type = "general"; path = ""; start_line = ""; end_line = ""
        } else if (hdr ~ /^\*\*Thread — APPROVED\*\* positional [^ ]+ L[0-9]+-L[0-9]+[[:space:]]*$/) {
          thread_type = "positional"; path = parts[5]
          range = parts[6]; sub(/^L/, "", range); split(range, ends, "-L")
          start_line = ends[1]; end_line = ends[2]
        } else {
          fail("unrecognized Thread header (expected DRAFT, POSTED, `APPROVED** general`, or `APPROVED** positional <path> L<start>-L<end>`, optionally followed by `<!-- sidecar: <path>.comments#<id> [head:<sha>] -->`): " line)
        }
        seq++
        in_block = 1; body_lines = 0; pending_blank = 0
        body_file = work_dir "/body." seq
        printf "" > body_file
        printf "%d%sthread%s%s%s%s%d%s%s%s0%s%s%s%s%s%s%s%s%s%s%s%s\n", seq, us, us, heading, us, us, NR, us, line, us, us, thread_type, us, path, us, start_line, us, end_line, us, sc_ref, us, sc_head > (work_dir "/manifest")
        next
      }
      if (line ~ /^\*\*Reply/) {
        close_block()
        if (phase == "new") fail("Reply block in ## New threads; replies go under their discussion")
        if (phase == "pre") fail("Reply block before the reviewer comments of " heading " (comments.md predates the reviewer-comments markers; re-render it)")
        if (line ~ /^\*\*Reply — (DRAFT|POSTED)\*\*/) next
        if (line ~ /^\*\*Reply — APPROVED(, RESOLVE)?\*\*[[:space:]]*$/) {
          if (note_id == "") fail("APPROVED Reply outside a discussion with a Thread: link")
          if (approved_here) fail("more than one APPROVED Reply in " heading)
          approved_here = 1
          seq++
          in_block = 1; body_lines = 0; pending_blank = 0
          body_file = work_dir "/body." seq
          printf "" > body_file
          printf "%d%sreply%s%s%s%s%s%d%s%s%s%d%s%s%s%s%s%s\n", seq, us, us, heading, us, note_id, us, NR, us, line, us, (line ~ /RESOLVE/), us, us, us, us, us, us > (work_dir "/manifest")
          next
        }
        fail("unrecognized Reply header (expected DRAFT, APPROVED, APPROVED, RESOLVE, or POSTED): " line)
      }
    }
    if (in_block) {
      # Drop leading blank lines; buffer interior ones so trailing blanks are trimmed.
      if (line ~ /^[[:space:]]*$/) { if (body_lines > 0) pending_blank++; next }
      while (pending_blank > 0) { print "" > body_file; pending_blank--; body_lines++ }
      print line > body_file
      body_lines++
    }
  }
  END {
    if (failed) exit 2
    close_block()
    if (fence != "") { print FILENAME ": unterminated code fence" > "/dev/stderr"; exit 2 }
    if (phase == "comments") { print FILENAME ": unterminated reviewer comments in " heading > "/dev/stderr"; exit 2 }
    if (mr_line == "") { print FILENAME ": no `Merge request: [!<iid>](<url>)` line before the first discussion" > "/dev/stderr"; exit 2 }
    print mr_line > (work_dir "/file_mr_url")
    print new_start " " new_end > (work_dir "/new_section")
  }
' "$comments_file"
}
