#!/usr/bin/env bash
# Shared read-only GitLab API helpers for MR comment skills.
# Sourced by other scripts in this directory — not executed directly.
set -euo pipefail

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  echo "gitlab-read.sh is a library; source it from another script." >&2
  exit 1
fi

gitlab_read_validate_iid() {
  local iid="$1"
  if [[ ! "$iid" =~ ^[0-9]+$ ]]; then
    echo "Invalid merge request IID (expected digits): $iid" >&2
    exit 1
  fi
}

gitlab_read_validate_mr_url() {
  local url="$1"
  if [[ ! "$url" =~ ^https?://.+/-/merge_requests/[0-9]+([/?#].*)?$ ]]; then
    echo "Invalid merge request URL: $url" >&2
    exit 1
  fi
}

gitlab_read_project_id_from_url() {
  local url="$1"
  local project_path
  gitlab_read_validate_mr_url "$url"
  project_path="$(sed -E 's#^https?://[^/]+/(.+)/-/merge_requests/[0-9]+([/?#].*)?$#\1#' <<<"$url")"
  jq -rn --arg path "$project_path" '$path | @uri'
}

# Project ID from any URL inside the project: the project page, an MR, a
# compare page, etc. GitLab puts project sub-pages after a `/-/` segment.
gitlab_read_project_id_from_project_url() {
  local url="$1"
  local project_path
  if [[ ! "$url" =~ ^https?://[^/]+/[^?#]+ ]]; then
    echo "Invalid project URL: $url" >&2
    exit 1
  fi
  project_path="$(sed -E 's|^https?://[^/]+/||; s|[?#].*$||; s|/-(/.*)?$||; s|/+$||' <<<"$url")"
  if [[ -z "$project_path" || "$project_path" != */* ]]; then
    echo "Invalid project URL (expected <host>/<group>/<project>): $url" >&2
    exit 1
  fi
  jq -rn --arg path "$project_path" '$path | @uri'
}

gitlab_read_validate_username() {
  local username="$1"
  if [[ ! "$username" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "Invalid GitLab username: $username" >&2
    exit 1
  fi
}

gitlab_read_mr_iid_from_url() {
  local url="$1"
  gitlab_read_validate_mr_url "$url"
  sed -E 's#^https?://.+/-/merge_requests/([0-9]+)([/?#].*)?$#\1#' <<<"$url"
}

gitlab_read_normalize_mr_url() {
  local url="$1"
  gitlab_read_validate_mr_url "$url"
  sed -E 's#([?#]).*$##' <<<"$url"
}

gitlab_read_validate_note_id() {
  local note_id="$1"
  if [[ ! "$note_id" =~ ^[0-9]+$ ]]; then
    echo "Invalid note id (expected digits): $note_id" >&2
    exit 1
  fi
}

gitlab_read_project_endpoint() {
  local suffix="$1"
  local project_id="${GITLAB_READ_PROJECT_ID:?GITLAB_READ_PROJECT_ID required; pass an MR URL through the refresh script}"
  printf 'projects/%s/%s\n' "$project_id" "$suffix"
}

# Only these read-only endpoint shapes are permitted (GET via glab).
gitlab_read_validate_endpoint() {
  local endpoint="$1"
  local allowed=0

  # A glob would let `merge_requests/[0-9]*` match every MR sub-resource.
  if [[ "$endpoint" =~ ^projects/[^/]+/merge_requests/[0-9]+$ ]]; then
    allowed=1
  fi
  # Open-MR listing, optionally filtered by author and (URL-encoded) branch.
  if [[ "$endpoint" =~ ^projects/[^/]+/merge_requests\?state=opened(\&author_username=[A-Za-z0-9._-]+)?(\&source_branch=[A-Za-z0-9._~%-]+)?\&per_page=[0-9]+$ ]]; then
    allowed=1
  fi

  case "$endpoint" in
    projects/*/merge_requests/[0-9]*/discussions\?per_page=[0-9]*)
      allowed=1
      ;;
    projects/*/merge_requests/[0-9]*/discussions\?per_page=[0-9]*\&page=[0-9]*)
      allowed=1
      ;;
    projects/*/merge_requests/[0-9]*/diffs\?per_page=[0-9]*)
      allowed=1
      ;;
    projects/*/merge_requests/[0-9]*/diffs\?per_page=[0-9]*\&page=[0-9]*)
      allowed=1
      ;;
    projects/*/merge_requests/[0-9]*/notes/[0-9]*/award_emoji)
      allowed=1
      ;;
    user)
      allowed=1
      ;;
  esac

  if [[ "$allowed" -ne 1 ]]; then
    echo "GitLab endpoint not on read-only allowlist: $endpoint" >&2
    exit 1
  fi
}

# Perform a validated GET request. Never POST/PUT/DELETE.
gitlab_read_get() {
  local endpoint="$1"
  gitlab_read_validate_endpoint "$endpoint"
  glab api --method GET "$endpoint"
}

# GET every page (up to 10 of 100) of a project list endpoint and print one
# merged JSON array. suffix is relative to the project, e.g.
# merge_requests/12/discussions.
gitlab_read_get_all() {
  local suffix="$1"
  local per_page=100
  local page=1
  local pages=()
  local endpoint chunk count

  while true; do
    if [[ "$page" -eq 1 ]]; then
      endpoint="$(gitlab_read_project_endpoint "${suffix}?per_page=${per_page}")"
    else
      endpoint="$(gitlab_read_project_endpoint "${suffix}?per_page=${per_page}&page=${page}")"
    fi

    chunk="$(gitlab_read_get "$endpoint")"
    count="$(jq 'length' <<<"$chunk")"

    if [[ "$count" -eq 0 ]]; then
      break
    fi

    pages+=("$chunk")

    if [[ "$count" -lt "$per_page" ]] || [[ "$page" -ge 10 ]]; then
      break
    fi

    page=$((page + 1))
  done

  if [[ "${#pages[@]}" -eq 0 ]]; then
    echo '[]'
  else
    jq -s 'add' <<<"$(printf '%s\n' "${pages[@]}")"
  fi
}

gitlab_read_validate_line() {
  local line="$1"
  if [[ ! "$line" =~ ^[1-9][0-9]*$ ]]; then
    echo "Invalid line number (expected a positive integer): $line" >&2
    exit 1
  fi
}

# Validate a diff-anchor path and new-side line range before any request.
gitlab_read_validate_range() {
  local path="$1"
  local start_line="$2"
  local end_line="$3"

  if [[ -z "$path" || "$path" == *$'\n'* ]]; then
    echo "Invalid path (expected a non-empty single-line file path): $path" >&2
    exit 1
  fi
  gitlab_read_validate_line "$start_line"
  gitlab_read_validate_line "$end_line"
  if [[ "$start_line" -gt "$end_line" ]]; then
    echo "Invalid line range: --start-line $start_line is after --end-line $end_line" >&2
    exit 1
  fi
}

# Print the GitLab diff position for new-side lines start_line..end_line of
# path, given files holding the MR JSON and its merged diffs JSON (as fetched by
# gitlab_read_diff_position). Every line in the range must be visible in the
# diff as an added or unchanged line; removed lines cannot be targeted. Makes no
# requests, so callers that check many ranges can fetch the MR and diffs once.
#
# Returns 3, with the reason on stderr, when the range cannot be anchored: the
# file is not in the diff, is deleted, has no diff (too large or collapsed), or
# a line is not an added or unchanged line. Any other non-zero status means the
# MR or diff data is not what GitLab should return.
gitlab_read_diff_position_in() {
  local mr_file="$1"
  local diffs_file="$2"
  local path="$3"
  local start_line="$4"
  local end_line="$5"
  local path_sha result reason status

  gitlab_read_validate_range "$path" "$start_line" "$end_line"

  # GitLab line codes are <sha1 of new_path>_<old line>_<new line>.
  path_sha="$(printf '%s' "$path" | shasum -a 1 | cut -d ' ' -f 1)"

  result="$(jq -c -n --slurpfile mr "$mr_file" --slurpfile diffs "$diffs_file" --arg path "$path" --arg path_sha "$path_sha" \
    --argjson start "$start_line" --argjson end "$end_line" '
    def fail($msg): error("\($msg)");
    def cannot_anchor($msg): {cannot_anchor: $msg};
    def sha: type == "string" and test("^[0-9a-f]{40}$");
    # Walk the unified diff the way GitLab numbers it: an added line carries the
    # current old-side counter, an unchanged line carries both.
    def new_side_lines:
      rtrimstr("\n") | split("\n")
      | reduce .[] as $l ({old: null, new: null, lines: []};
          if ($l | startswith("@@ ")) then
            ($l | capture("^@@ -(?<o>[0-9]+)(,[0-9]+)? \\+(?<n>[0-9]+)(,[0-9]+)? @@")
              // fail("unparseable hunk header in \($path): \($l)")) as $h
            | .old = ($h.o | tonumber) | .new = ($h.n | tonumber)
          elif .old == null then fail("diff for \($path) does not start with a hunk header")
          elif ($l | startswith("+")) then .lines += [{type: "new", old: .old, new: .new}] | .new += 1
          elif ($l | startswith("-")) then .old += 1
          elif ($l | startswith(" ")) then .lines += [{type: null, old: .old, new: .new}] | .old += 1 | .new += 1
          elif ($l | startswith("\\")) then .
          else fail("unexpected diff line in \($path): \($l)")
          end)
      | .lines;
    def range_end($l):
      {line_code: "\($path_sha)_\($l.old)_\($l.new)", type: $l.type,
       old_line: (if $l.type == "new" then null else $l.old end), new_line: $l.new};

    ($mr[0].diff_refs // fail("merge request has no diff_refs")) as $refs
    | if ($refs.base_sha | sha) and ($refs.start_sha | sha) and ($refs.head_sha | sha) then .
      else fail("merge request diff_refs are not 40-hex SHAs") end
    | [$diffs[0][] | select(.new_path == $path)] as $files
    | if ($files | length) == 0 then cannot_anchor("\($path) is not changed in this MR")
      elif ($files | length) > 1 then fail("\($path) appears \($files | length) times in the MR diff (expected once)")
      elif $files[0].deleted_file then cannot_anchor("\($path) is deleted in this MR; it has no new-side lines")
      elif ($files[0].diff // "") == "" then cannot_anchor("GitLab returned no diff for \($path) (too large or collapsed)")
      else
        $files[0] as $file
        | ($file.diff | new_side_lines) as $lines
        | ([range($start; $end + 1) as $n | select(all($lines[]; .new != $n)) | $n][0]) as $missing
        | if $missing != null then cannot_anchor("line \($missing) of \($path) is not an added or unchanged line in the MR diff")
          else
            [range($start; $end + 1) as $n | [$lines[] | select(.new == $n)][0]] as $range
            | {
                position_type: "text",
                base_sha: $refs.base_sha, start_sha: $refs.start_sha, head_sha: $refs.head_sha,
                old_path: $file.old_path, new_path: $file.new_path,
                new_line: $range[-1].new,
                old_line: (if $range[-1].type == "new" then null else $range[-1].old end),
                line_range: {start: range_end($range[0]), end: range_end($range[-1])}
              }
          end
      end
  ')" || { status="$?"; return "$((status == 3 ? 1 : status))"; }
  # jq itself exits 3 on a compile error; only the sentinel below means 3.
  reason="$(jq -r '.cannot_anchor // empty' <<<"$result")" || return 1
  if [[ -n "$reason" ]]; then
    echo "$reason" >&2
    return 3
  fi
  printf '%s\n' "$result"
}

# Fetch the MR and its latest diffs, then print the diff position for new-side
# lines start_line..end_line of path. Returns gitlab_read_diff_position_in's
# status (3: the range cannot be anchored).
gitlab_read_diff_position() {
  local mr_iid="$1"
  local path="$2"
  local start_line="$3"
  local end_line="$4"
  local mr diffs tmp status=0

  gitlab_read_validate_iid "$mr_iid"
  gitlab_read_validate_range "$path" "$start_line" "$end_line"
  # Fetch before creating the temp directory: a failed fetch exits the shell.
  mr="$(gitlab_read_get "$(gitlab_read_project_endpoint "merge_requests/${mr_iid}")")"
  diffs="$(gitlab_read_get_all "merge_requests/${mr_iid}/diffs")"
  tmp="$(mktemp -d /tmp/gitlab-read-position.XXXXXX)"
  printf '%s\n' "$mr" >"$tmp/mr.json"
  printf '%s\n' "$diffs" >"$tmp/diffs.json"
  gitlab_read_diff_position_in "$tmp/mr.json" "$tmp/diffs.json" "$path" "$start_line" "$end_line" || status="$?"
  rm -rf "$tmp"
  return "$status"
}
