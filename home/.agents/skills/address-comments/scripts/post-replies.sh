#!/usr/bin/env bash
# Post approved `**Reply — APPROVED**` blocks from comments.md to their GitLab
# MR discussions, and start the approved `**Thread — APPROVED**` blocks under
# `## New threads` as new discussions. Dry-run preview by default; writes only
# with --post. Agents preview through preview-replies.sh, which can never pass
# --post.
#
# Usage: post-replies.sh <mr-url> [comments-file] [--post] [--resolve]
#
#   --post     actually create the reply notes (otherwise preview only)
#   --resolve  also resolve threads whose block is `**Reply — APPROVED, RESOLVE**`
#
# Idempotent: a reply is skipped when the live thread already has a note by the
# current glab user with the same body (whitespace-trimmed), and a new thread is
# skipped when the MR already has a discussion started by that user with the
# same body and anchor. After posting (and resolving, when requested), the
# block header is rewritten to
# `**Reply — POSTED** [note_<id>](<mr-url>#note_<id>) <timestamp>` or
# `**Thread — POSTED** [note_<id>](<mr-url>#note_<id>) <timestamp>`.
#
# A Thread header may end with a sidecar reference (written by
# stage-sidecar-threads.sh; format in lib/comments-md.sh). The reference is
# never posted. A comments file with sidecar references must sit at the
# repository root. A positional sidecar-linked thread must record the MR head it
# was staged against, and is refused once the MR head moves. After the thread
# starts, an agent message carrying the GitLab note metadata is appended to that
# sidecar thread, and the POSTED header keeps the reference.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/gitlab-read.sh
source "$SCRIPT_DIR/lib/gitlab-read.sh"
# shellcheck source=lib/gitlab-write.sh
source "$SCRIPT_DIR/lib/gitlab-write.sh"
# shellcheck source=lib/comments-md.sh
source "$SCRIPT_DIR/lib/comments-md.sh"

US="$COMMENTS_MD_US"

post=0
resolve=0
positional=()
for arg in "$@"; do
  case "$arg" in
    --post) post=1 ;;
    --resolve) resolve=1 ;;
    -*)
      echo "Unknown flag: $arg" >&2
      exit 1
      ;;
    *) positional+=("$arg") ;;
  esac
done

if [[ "${#positional[@]}" -gt 2 ]]; then
  echo "Too many arguments: ${positional[*]}" >&2
  exit 1
fi
mr_url="${positional[0]:?merge request URL required}"
comments_file="${positional[1]:-comments.md}"

if [[ ! -f "$comments_file" ]]; then
  echo "comments file not found: $comments_file" >&2
  exit 1
fi

gitlab_read_validate_mr_url "$mr_url"
mr_iid="$(gitlab_read_mr_iid_from_url "$mr_url")"
GITLAB_READ_PROJECT_ID="$(gitlab_read_project_id_from_url "$mr_url")"
export GITLAB_READ_PROJECT_ID
mr_url="$(gitlab_read_normalize_mr_url "$mr_url")"

comments_dir="$(cd "$(dirname "$comments_file")" && pwd -P)"
work_dir="$(mktemp -d /tmp/post-replies.XXXXXX)"
trap 'rm -rf "$work_dir"' EXIT

manifest="$work_dir/manifest"
comments_md_parse "$comments_file" "$work_dir"

# Refuse to post a comments.md rendered for a different MR.
file_mr_url="$(cat "$work_dir/file_mr_url")"
if [[ "$file_mr_url" != "$mr_url" ]]; then
  echo "$comments_file was rendered for $file_mr_url, not $mr_url" >&2
  exit 1
fi

if [[ ! -s "$manifest" ]]; then
  echo "No **Reply — APPROVED** or **Thread — APPROVED** blocks in $comments_file; nothing to post."
  exit 0
fi

discussions_json="$work_dir/discussions.json"
"$SCRIPT_DIR/fetch-mr-discussions.sh" "$mr_iid" "$discussions_json"
# Only the current user's own notes count as an earlier post of a reply.
me="$(gitlab_read_get user | jq -er '.username')"

# Sidecar-linked threads need the sidecar CLI, a comments file at the
# repository root, the numeric project id for the note metadata written back to
# the sidecar thread, and the MR head for staged positional anchors.
project_id="" mr_head=""
if cut -d "$US" -f 12 "$manifest" | grep -q .; then
  command -v sidecar >/dev/null || {
    echo "sidecar CLI not found; it is required for Thread blocks with a sidecar reference" >&2
    exit 1
  }
  comments_md_require_repo_root "$comments_dir" "$comments_file"
  gitlab_read_get "$(gitlab_read_project_endpoint "merge_requests/${mr_iid}")" >"$work_dir/mr.json"
  project_id="$(jq -er '.project_id' "$work_dir/mr.json")"
  mr_head="$(jq -er '.diff_refs.head_sha' "$work_dir/mr.json")"
fi

# Print the sidecar thread JSON for a `<path>.comments#<id>` reference, or fail.
sidecar_thread() {
  local ref="$1" file="${2:-}"
  if [[ -z "$file" ]]; then file="$(comments_md_sidecar_file "$comments_dir" "$ref")"; fi
  sidecar --output json thread get --file "$file" --id "${ref#*#}" | jq -e '.result.thread' || {
    echo "sidecar thread $ref (relative to $comments_dir) could not be read" >&2
    exit 1
  }
}

# Append the posted note's metadata to the sidecar thread, unless an earlier run
# already did.
sidecar_write_back() {
  local ref="$1" note="$2" discussion="$3" file thread_json recorded=0
  file="$(comments_md_sidecar_file "$comments_dir" "$ref")"
  # Read in this shell so a failed read stops the script instead of reading as
  # "not recorded yet".
  thread_json="$(sidecar_thread "$ref" "$file")"
  jq -e --argjson n "$note" 'any(.messages[]; .gitlab.kind == "note" and .gitlab.note_id == $n)' <<<"$thread_json" >/dev/null || recorded="$?"
  case "$recorded" in
    0)
      echo "  sidecar: $ref already records note_$note"
      return
      ;;
    1) ;;
    *)
      echo "sidecar thread $ref: could not check for note_$note (jq exit $recorded)" >&2
      exit 1
      ;;
  esac
  jq -n --argjson p "$project_id" --arg d "$discussion" --argjson n "$note" \
    '{kind: "note", project_id: $p, discussion_id: $d, note_id: $n}' >"$work_dir/gitlab.json"
  printf 'Posted to GitLab: %s#note_%s\n' "$mr_url" "$note" |
    sidecar --output none message add --file "$file" --thread "${ref#*#}" \
      --author-kind agent --author-name "$COMMENTS_MD_SIDECAR_POST_AUTHOR" --gitlab-json "$work_dir/gitlab.json" --body-file -
  echo "  sidecar: recorded note_$note on $ref"
}

# Plan every block against live GitLab before writing anything.
plan="$work_dir/plan"
: >"$plan"
seen_discussions=" "
seen_threads=" "
while IFS="$US" read -r -u 3 seq kind heading note_id header_line header_text wants_resolve thread_type path start_line end_line sidecar_ref sidecar_head; do
  discussion_id="" resolvable="" state=""
  case "$kind" in
    reply)
      gitlab_read_validate_note_id "$note_id"
      jq -er --argjson nid "$note_id" --arg me "$me" --arg us "$US" --rawfile body "$work_dir/body.$seq" '
        def norm: gsub("\r"; "") | sub("^\\s+"; "") | sub("\\s+$"; "");
        first(.[] | select(any(.notes[]; .id == $nid))) as $d
        | [
            $d.id,
            (if ($d.notes[0].resolvable // false) then "resolvable" else "not-resolvable" end),
            (if ([$d.notes[] | select(.resolvable // false)] | all(.resolved // false)) then "resolved" else "unresolved" end),
            ([$d.notes[] | select(.system == false and .author.username == $me and (.body | norm) == ($body | norm)) | .id][0] // "" | tostring)
          ]
        | join($us)
      ' "$discussions_json" >"$work_dir/row" || {
        echo "Thread note_$note_id ($heading) not found on $mr_url" >&2
        exit 1
      }
      IFS="$US" read -r discussion_id resolvable state existing_note <"$work_dir/row"
      gitlab_write_validate_discussion_id "$discussion_id"
      if [[ "$seen_discussions" == *" $discussion_id "* ]]; then
        echo "More than one APPROVED Reply targets discussion $discussion_id (latest: $heading, note_$note_id)" >&2
        exit 1
      fi
      seen_discussions+="$discussion_id "
      ;;
    thread)
      if [[ -n "$sidecar_ref" ]]; then
        # A missing sidecar thread fails before any write.
        sidecar_thread "$sidecar_ref" >/dev/null
        # Sidecar lines are the working tree's lines at staging time; they
        # match the MR diff only while the MR head has not moved.
        if [[ "$thread_type" == positional && "$sidecar_head" != "$mr_head" ]]; then
          echo "$comments_file:$header_line: positional thread for $sidecar_ref was staged against MR head ${sidecar_head:-(not recorded)}, but the MR head is now $mr_head; its lines may have moved. Restage it from an up-to-date checkout, or change the header to general." >&2
          exit 1
        fi
      fi
      if [[ "$thread_type" == positional ]]; then
        # Builds the diff position now so a line outside the diff fails before any write.
        gitlab_read_diff_position "$mr_iid" "$path" "$start_line" "$end_line" >/dev/null
      fi
      thread_key="$thread_type:$path:$start_line:$end_line:$(shasum -a 1 <"$work_dir/body.$seq" | cut -d ' ' -f 1)"
      if [[ "$seen_threads" == *" $thread_key "* ]]; then
        echo "Two APPROVED Thread blocks have the same anchor and body (latest at $comments_file:$header_line)" >&2
        exit 1
      fi
      seen_threads+="$thread_key "
      existing="$(jq -er --arg me "$me" --arg type "$thread_type" --arg path "$path" --arg us "$US" \
        --arg start "$start_line" --arg end "$end_line" --rawfile body "$work_dir/body.$seq" '
        def norm: gsub("\r"; "") | sub("^\\s+"; "") | sub("\\s+$"; "");
        def anchored:
          (.position // null) as $p
          | if $type == "general" then $p == null
            else $p != null and $p.new_path == $path
              and (($p.line_range.start.new_line // $p.new_line) == ($start | tonumber))
              and (($p.line_range.end.new_line // $p.new_line) == ($end | tonumber))
            end;
        [.[] | select(.notes[0] | .system == false and .author.username == $me and (.body | norm) == ($body | norm) and anchored)
          | "\(.notes[0].id)\($us)\(.id)"][0]
        // $us
      ' "$discussions_json")"
      existing_note="${existing%%"$US"*}"
      discussion_id="${existing#*"$US"}"
      ;;
    *)
      echo "internal error: unknown manifest kind: $kind" >&2
      exit 1
      ;;
  esac
  printf '%s\n' "$seq$US$kind$US$heading$US$note_id$US$header_line$US$header_text$US$wants_resolve$US$discussion_id$US$resolvable$US$state$US$existing_note$US$thread_type$US$path$US$start_line$US$end_line$US$sidecar_ref$US$sidecar_head" >>"$plan"
done 3<"$manifest"

# Decide whether a block's thread should be resolved; prints the reason when not.
resolve_action() {
  local wants_resolve="$1" resolvable="$2" state="$3"
  if [[ "$wants_resolve" -ne 1 ]]; then
    echo "no"
  elif [[ "$resolvable" != "resolvable" ]]; then
    echo "skip (thread is not resolvable)"
  elif [[ "$state" == "resolved" ]]; then
    echo "skip (already resolved)"
  elif [[ "$resolve" -ne 1 ]]; then
    echo "skip (RESOLVE tagged but --resolve not passed)"
  else
    echo "yes"
  fi
}

total="$(wc -l <"$plan" | tr -d ' ')"
echo "Merge request: $mr_url"
echo "Comments file: $comments_file"
echo "Mode: $(if [[ "$post" -eq 1 ]]; then echo POST; else echo "DRY RUN"; fi)"
echo
while IFS="$US" read -r -u 3 seq kind heading note_id _ _ wants_resolve discussion_id resolvable state existing_note thread_type path start_line end_line sidecar_ref _; do
  if [[ "$kind" == thread ]]; then
    anchor="$thread_type"
    if [[ "$thread_type" == positional ]]; then anchor+=" $path L$start_line-L$end_line"; fi
    echo "[$seq/$total] New thread ($anchor)"
    if [[ -n "$existing_note" ]]; then
      echo "  thread: skip (already started as note_$existing_note)"
    else
      echo "  thread: start"
    fi
    if [[ -n "$sidecar_ref" ]]; then
      echo "  sidecar: record the posted note on $sidecar_ref"
    fi
  else
    echo "[$seq/$total] $heading — $mr_url#note_$note_id"
    echo "  discussion: $discussion_id ($state)"
    if [[ -n "$existing_note" ]]; then
      echo "  reply: skip (already posted as note_$existing_note)"
    else
      echo "  reply: post"
    fi
    echo "  resolve: $(resolve_action "$wants_resolve" "$resolvable" "$state")"
  fi
  if [[ -z "$existing_note" ]]; then
    echo "  ----- body (posted verbatim) -----"
    cat "$work_dir/body.$seq"
    echo "  ---------------------------------"
  fi
  echo
done 3<"$plan"

if [[ "$post" -ne 1 ]]; then
  echo "Dry run only. Rerun post-replies.sh with --post to apply$(if [[ "$resolve" -ne 1 ]]; then echo " (add --resolve to resolve RESOLVE-tagged threads)"; fi)."
  exit 0
fi

# Replace one header line of comments.md in place, re-reading the file so edits
# made since planning are kept. Fails if that line no longer holds the header
# read at planning time (the file was edited underneath us).
rewrite_header() {
  local line_no="$1"
  local expected="$2"
  local text="$3"
  local tmp
  tmp="$(mktemp "$comments_file.XXXXXX")"
  if ! awk -v n="$line_no" -v expected="$expected" -v text="$text" '
    NR == n { found = 1; if ($0 != expected) exit 3; print text; next }
    { print }
    END { if (!found) exit 3 }
  ' "$comments_file" >"$tmp"; then
    rm -f "$tmp"
    echo "$comments_file:$line_no no longer reads '$expected'; the file changed during posting. Not rewriting it — set this header by hand to: $text" >&2
    exit 1
  fi
  chmod 644 "$tmp"
  mv "$tmp" "$comments_file"
}

while IFS="$US" read -r -u 3 seq kind _ _ header_line header_text wants_resolve discussion_id resolvable state existing_note thread_type path start_line end_line sidecar_ref sidecar_head; do
  if [[ "$kind" == thread ]]; then
    if [[ -n "$existing_note" ]]; then
      posted_note="$existing_note"
      echo "[$seq/$total] already started as note_$posted_note"
    else
      thread_args=(--type "$thread_type")
      if [[ "$thread_type" == positional ]]; then
        thread_args+=(--path "$path" --start-line "$start_line" --end-line "$end_line")
      fi
      gitlab_write_start_thread "${thread_args[@]}" "$mr_iid" "$work_dir/body.$seq" >"$work_dir/started.json"
      posted_note="$(jq -r '.notes[0].id' "$work_dir/started.json")"
      discussion_id="$(jq -r '.id' "$work_dir/started.json")"
      gitlab_read_validate_note_id "$posted_note"
      echo "[$seq/$total] started thread $mr_url#note_$posted_note"
    fi
    header="**Thread — POSTED** [note_$posted_note]($mr_url#note_$posted_note) $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    # Record on the sidecar before marking POSTED: if that fails the header
    # stays APPROVED, and a rerun finds the started thread and retries it.
    if [[ -n "$sidecar_ref" ]]; then
      gitlab_write_validate_discussion_id "$discussion_id"
      sidecar_write_back "$sidecar_ref" "$posted_note" "$discussion_id"
      header+=" <!-- sidecar: $sidecar_ref${sidecar_head:+ head:$sidecar_head} -->"
    fi
    rewrite_header "$header_line" "$header_text" "$header"
    continue
  fi

  if [[ -n "$existing_note" ]]; then
    posted_note="$existing_note"
    echo "[$seq/$total] already posted as note_$posted_note"
  else
    posted_note="$(gitlab_write_reply "$mr_iid" "$discussion_id" "$work_dir/body.$seq" | jq -r '.id')"
    gitlab_read_validate_note_id "$posted_note"
    echo "[$seq/$total] posted $mr_url#note_$posted_note"
  fi
  header="**Reply — POSTED** [note_$posted_note]($mr_url#note_$posted_note) $(date -u +%Y-%m-%dT%H:%M:%SZ)"

  # Resolve before marking POSTED: if resolving fails the header keeps its
  # RESOLVE tag, and a rerun skips the duplicate post and retries the resolve.
  if [[ "$(resolve_action "$wants_resolve" "$resolvable" "$state")" == "yes" ]]; then
    gitlab_write_resolve "$mr_iid" "$discussion_id" >/dev/null
    header+=" (thread resolved)"
    echo "[$seq/$total] resolved discussion $discussion_id"
  fi
  rewrite_header "$header_line" "$header_text" "$header"
done 3<"$plan"

echo "Updated $comments_file"
