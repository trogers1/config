#!/usr/bin/env bash
# Stage local sidecar review threads as `**Thread — DRAFT**` blocks under
# `## New threads` in comments.md, so review-discuss-mr-comments can workshop
# and approve them and review-post-mr-replies can post them. Reads GitLab only; writes
# comments.md and runs `sidecar sync` on each sidecar so locations are current.
#
# Usage: stage-sidecar-threads.sh <mr-url> [comments-file]
#
# The comments file must already exist (create it with
# refresh-all-comments-md.sh), name this MR, and sit at the repository root.
# Every `*.comments` sidecar in the repository is considered, including
# gitignored ones (outside .git and node_modules). A thread is staged once: its
# block header ends with a sidecar reference (format in lib/comments-md.sh) and
# later runs skip that reference, so drafts revised in comments.md are never
# overwritten. Threads are skipped when their first message starts with
# `[local]` or any message already carries GitLab metadata (posted or imported).
# To decline a thread for good, delete it from the sidecar (and its draft from
# comments.md). The first message becomes the draft body.
#
# A line or range thread becomes a positional draft only when local HEAD is the
# MR's head commit, the file has no uncommitted changes, and every line is an
# added or unchanged line in the MR diff; its reference records that head, and
# post-replies.sh refuses it once the MR head moves. Otherwise it becomes a
# general draft that names the file and lines. Whole-file threads are always
# general. Unresolved or lost threads, external first authors, unreferenceable
# sidecar paths, bodies that would break comments.md structure, and MR diff data
# GitLab should not return abort the run before comments.md is written.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/gitlab-read.sh
source "$SCRIPT_DIR/lib/gitlab-read.sh"
# shellcheck source=lib/comments-md.sh
source "$SCRIPT_DIR/lib/comments-md.sh"

US="$COMMENTS_MD_US"

for arg in "$@"; do
  if [[ "$arg" == -* ]]; then
    echo "stage-sidecar-threads.sh takes no flags (got: $arg)" >&2
    exit 1
  fi
done
if [[ "$#" -lt 1 || "$#" -gt 2 ]]; then
  echo "Usage: stage-sidecar-threads.sh <mr-url> [comments-file]" >&2
  exit 1
fi
mr_url="$1"
comments_file="${2:-comments.md}"

gitlab_read_validate_mr_url "$mr_url"
mr_iid="$(gitlab_read_mr_iid_from_url "$mr_url")"
GITLAB_READ_PROJECT_ID="$(gitlab_read_project_id_from_url "$mr_url")"
export GITLAB_READ_PROJECT_ID
mr_url="$(gitlab_read_normalize_mr_url "$mr_url")"

if [[ ! -f "$comments_file" ]]; then
  echo "comments file not found: $comments_file (create it with refresh-all-comments-md.sh $mr_url $comments_file)" >&2
  exit 1
fi
command -v sidecar >/dev/null || {
  echo "sidecar CLI not found" >&2
  exit 1
}

comments_dir="$(cd "$(dirname "$comments_file")" && pwd -P)"
comments_path="$comments_dir/$(basename "$comments_file")"
comments_md_require_repo_root "$comments_dir" "$comments_file"
repo_root="$comments_dir"

work_dir="$(mktemp -d /tmp/stage-sidecar-threads.XXXXXX)"
trap 'rm -rf "$work_dir"' EXIT

checksum() { shasum -a 256 "$comments_path" | cut -d ' ' -f 1; }
original_checksum="$(checksum)"

# Refuse a comments.md post-replies.sh could not read, and collect the sidecar
# references already staged and the `## New threads` section's extent.
mkdir "$work_dir/parsed" "$work_dir/candidate"
comments_md_parse "$comments_path" "$work_dir/parsed"
file_mr_url="$(cat "$work_dir/parsed/file_mr_url")"
if [[ "$file_mr_url" != "$mr_url" ]]; then
  echo "$comments_file was rendered for $file_mr_url, not $mr_url" >&2
  exit 1
fi
read -r new_start new_end <"$work_dir/parsed/new_section"

# Positional anchors are new-side lines of the MR's latest diff, so they only
# match local lines when the checkout is the MR head.
mr_json="$work_dir/mr.json"
diffs_json="$work_dir/diffs.json"
gitlab_read_get "$(gitlab_read_project_endpoint "merge_requests/${mr_iid}")" >"$mr_json"
mr_head="$(jq -r '.diff_refs.head_sha // ""' "$mr_json")"
if [[ ! "$mr_head" =~ ^[0-9a-f]{40}$ ]]; then
  echo "merge request $mr_url has no valid diff_refs.head_sha (got: ${mr_head:-none})" >&2
  exit 1
fi
local_head="$(git -C "$repo_root" rev-parse HEAD)"
if [[ "$local_head" == "$mr_head" ]]; then
  gitlab_read_get_all "merge_requests/${mr_iid}/diffs" >"$diffs_json"
else
  echo "Local HEAD $local_head is not the MR head $mr_head; staging every thread as a general draft."
fi

# Why path lines start..end cannot be a positional anchor ("" when they can).
# Fails on MR diff data GitLab should not return, rather than hiding it in a
# general draft.
anchor_problem() {
  local path="$1" start="$2" end="$3" status=0 dirty=0
  if [[ ! -f "$diffs_json" ]]; then
    echo "local HEAD is not the MR head"
    return
  fi
  if ! git -C "$repo_root" ls-files --error-unmatch -- "$path" >/dev/null 2>&1; then
    echo "$path is not tracked"
    return
  fi
  git -C "$repo_root" diff --quiet HEAD -- "$path" || dirty="$?"
  if [[ "$dirty" -eq 1 ]]; then
    echo "$path has uncommitted changes"
  elif [[ "$dirty" -ne 0 ]]; then
    echo "git diff failed for $path (exit $dirty)" >&2
    return 1
  else
    (gitlab_read_diff_position_in "$mr_json" "$diffs_json" "$path" "$start" "$end") >/dev/null 2>"$work_dir/why" || status="$?"
    case "$status" in
      0) ;;
      3) cat "$work_dir/why" ;;
      *)
        echo "cannot read the MR diff for $path:" >&2
        cat "$work_dir/why" >&2
        return 1
        ;;
    esac
  fi
}

# Fail on a body line that comments.md or post-replies.sh would read as
# structure (it would truncate or corrupt the block); prints the problem.
body_problem() {
  awk -v us="$US" "$COMMENTS_MD_AWK_DEFS"'
    {
      line = $0
      if (index(line, us)) { print "contains a 0x1f control character"; exit }
      if (index(line, "<!-- reviewer-comments:")) { print "contains a reserved <!-- reviewer-comments: marker"; exit }
      f = fence_of(line)
      if (fence != "") {
        if (closes_fence(line, fence)) fence = ""
        next
      }
      if (f != "") { fence = f; next }
      if (line ~ /^---[[:space:]]*$/) { print "has a bare --- line outside a code fence (line " NR ")"; exit }
      if (line ~ /^## /) { print "has a ## heading outside a code fence (line " NR ")"; exit }
      if (line ~ /^\*\*(Thread|Reply)/) { print "starts a line with **Thread or **Reply outside a code fence (line " NR ")"; exit }
    }
    END { if (fence != "") print "has an unterminated code fence" }
  ' "$1"
}

blocks="$work_dir/blocks"
: >"$blocks"
errors=()
staged=0 skipped_staged=0 skipped_local=0 skipped_linked=0

(cd "$repo_root" && find . \( -name .git -o -name node_modules \) -prune -o -type f -name '?*.comments' -print) |
  sed 's#^\./##' | LC_ALL=C sort >"$work_dir/sidecars"

while IFS= read -r -u 3 sidecar_path; do
  source_path="${sidecar_path%.comments}"
  sidecar --output none sync --file "$repo_root/$sidecar_path" || {
    echo "sidecar sync failed for $sidecar_path" >&2
    exit 1
  }
  sidecar --output json thread list --file "$repo_root/$sidecar_path" >"$work_dir/list.json"
  # One row per thread, whole-file threads first, then by line.
  jq -r --arg us "$US" '
    def span:
      if .kind == "line" then [.line, .line]
      elif .kind == "range" then [.start_line, (if .end_column == 1 and .end_line > .start_line then .end_line - 1 else .end_line end)]
      else ["", ""] end;
    .result.threads | to_entries
    | sort_by(.value.location | [(.line // .start_line // 0)])
    | .[]
    | (.value.location | span) as [$start, $end]
    | [
        (.key | tostring), .value.id, .value.location.kind, ($start | tostring), ($end | tostring),
        .value.messages[0].author.kind,
        (if any(.value.messages[]; .gitlab != null) then "linked" else "" end),
        (if (.value.messages[0].body | startswith("[local]")) then "local" else "" end)
      ]
    | join($us)
  ' "$work_dir/list.json" >"$work_dir/rows"

  while IFS="$US" read -r -u 4 index thread_id location_kind start end first_author linked local_only; do
    ref="$sidecar_path#$thread_id"
    if grep -Fxq -- "$ref" "$work_dir/parsed/sidecar_refs"; then
      skipped_staged=$((skipped_staged + 1))
      continue
    fi
    if [[ -n "$linked" ]]; then
      skipped_linked=$((skipped_linked + 1))
      continue
    fi
    if [[ -n "$local_only" ]]; then
      skipped_local=$((skipped_local + 1))
      continue
    fi
    ref_problem="$(comments_md_sidecar_ref_problem "$ref")"
    if [[ -n "$ref_problem" ]]; then
      errors+=("$ref: cannot be referenced from comments.md: $ref_problem")
      continue
    fi
    if [[ "$first_author" == external ]]; then
      errors+=("$ref: the first message is from an external author; only local human or agent threads are staged")
      continue
    fi
    case "$location_kind" in
      line | range | file) ;;
      *)
        errors+=("$ref: location is $location_kind; re-anchor the thread, or start its first message with [local], before staging")
        continue
        ;;
    esac

    jq -r --argjson i "$index" '.result.threads[$i].messages[0].body' "$work_dir/list.json" >"$work_dir/body"
    problem="$(body_problem "$work_dir/body")"
    if [[ -n "$problem" ]]; then
      errors+=("$ref: the first message $problem")
      continue
    fi

    prefix="" head_note=""
    if [[ "$location_kind" == file ]]; then
      anchor="general"
      prefix="On \`$source_path\`:"
    else
      reason="$(anchor_problem "$source_path" "$start" "$end")"
      if [[ -z "$reason" ]]; then
        anchor="positional $source_path L$start-L$end"
        head_note=" head:$mr_head"
      else
        anchor="general"
        if [[ "$start" == "$end" ]]; then
          prefix="On \`$source_path\` line $start:"
        else
          prefix="On \`$source_path\` lines ${start}–${end}:"
        fi
        echo "General draft for $ref ($source_path L$start-L$end): $reason"
      fi
    fi

    {
      printf -- '\n---\n**Thread — DRAFT** %s <!-- sidecar: %s%s -->\n\n' "$anchor" "$ref" "$head_note"
      if [[ -n "$prefix" ]]; then printf '%s\n\n' "$prefix"; fi
      cat "$work_dir/body"
    } >>"$blocks"
    echo "Staged $ref as $anchor"
    staged=$((staged + 1))
  done 4<"$work_dir/rows"
done 3<"$work_dir/sidecars"

summary="skipped: $skipped_staged already staged, $skipped_local [local], $skipped_linked already on GitLab"
if [[ "${#errors[@]}" -gt 0 ]]; then
  printf 'Not staging anything; fix these sidecar threads first:\n' >&2
  printf '  %s\n' "${errors[@]}" >&2
  exit 1
fi
if [[ "$staged" -eq 0 ]]; then
  echo "No new sidecar threads to stage ($summary)."
  exit 0
fi

if [[ "$(checksum)" != "$original_checksum" ]]; then
  echo "$comments_file changed while staging; rerun to stage against its current contents" >&2
  exit 1
fi
tmp="$(mktemp "$comments_path.XXXXXX")"
if [[ "$new_start" -eq 0 ]]; then
  { cat "$comments_path"; printf '\n## New threads\n'; cat "$blocks"; } >"$tmp"
else
  # Each block starts with a blank line; insert after the section's last
  # non-blank line so the file keeps its spacing.
  awk -v n="$new_end" -v blocks="$blocks" '
    { print }
    NR == n { while ((getline l < blocks) > 0) print l }
  ' "$comments_path" >"$tmp"
fi
# The staged file must still be one post-replies.sh can read.
if ! comments_md_parse "$tmp" "$work_dir/candidate"; then
  rm -f "$tmp"
  echo "internal error: staging produced a comments.md post-replies.sh cannot read; $comments_file is unchanged" >&2
  exit 1
fi
chmod 644 "$tmp"
mv "$tmp" "$comments_path"
echo "Staged $staged sidecar thread(s) in $comments_file ($summary)."
