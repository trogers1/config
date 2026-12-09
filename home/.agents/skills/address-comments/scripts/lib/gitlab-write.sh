#!/usr/bin/env bash
# Shared write-capable GitLab API helpers for posting MR replies.
# Sourced by post-replies.sh only — not executed directly. Kept separate from
# gitlab-read.sh so guard policies can allow the read scripts freely and always
# prompt before anything that writes.
set -euo pipefail

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  echo "gitlab-write.sh is a library; source it from another script." >&2
  exit 1
fi

gitlab_write_validate_discussion_id() {
  local discussion_id="$1"
  if [[ ! "$discussion_id" =~ ^[0-9a-f]+$ ]]; then
    echo "Invalid discussion id (expected hex): $discussion_id" >&2
    exit 1
  fi
}

# Only these write endpoint shapes are permitted, each tied to one method.
gitlab_write_validate_endpoint() {
  local method="$1"
  local endpoint="$2"
  local allowed=0

  case "$method $endpoint" in
    "POST projects/"*/merge_requests/[0-9]*/discussions)
      allowed=1
      ;;
    "POST projects/"*/merge_requests/[0-9]*/discussions/[0-9a-f]*/notes)
      allowed=1
      ;;
    "PUT projects/"*/merge_requests/[0-9]*/discussions/[0-9a-f]*\?resolved=true)
      allowed=1
      ;;
  esac

  if [[ "$allowed" -ne 1 ]]; then
    echo "GitLab endpoint not on write allowlist: $method $endpoint" >&2
    exit 1
  fi
}

# Start a new discussion on the MR. --type is required and decides the rest:
#   --type general <mr_iid> <body_file>
#   --type positional --path <file> --start-line <n> --end-line <n> <mr_iid> <body_file>
# Lines are new-side line numbers in the MR's latest diff; pass the same number
# twice for a single line. Prints the created discussion JSON.
gitlab_write_start_thread() {
  local thread_type="" path="" start_line="" end_line="" seen=""
  local args=()

  while [[ "$#" -gt 0 ]]; do
    case "$1" in
      --type | --path | --start-line | --end-line)
        if [[ "$#" -lt 2 ]]; then
          echo "gitlab_write_start_thread: $1 needs a value" >&2
          exit 1
        fi
        if [[ "$seen " == *" $1 "* ]]; then
          echo "gitlab_write_start_thread: $1 given more than once" >&2
          exit 1
        fi
        seen+=" $1"
        case "$1" in
          --type) thread_type="$2" ;;
          --path) path="$2" ;;
          --start-line) start_line="$2" ;;
          --end-line) end_line="$2" ;;
        esac
        shift 2
        ;;
      -*)
        echo "gitlab_write_start_thread: unknown flag: $1" >&2
        exit 1
        ;;
      *)
        args+=("$1")
        shift
        ;;
    esac
  done

  case "$thread_type" in
    general)
      if [[ "$seen" =~ --path|--start-line|--end-line ]]; then
        echo "gitlab_write_start_thread: --type general takes no --path, --start-line, or --end-line" >&2
        exit 1
      fi
      ;;
    positional)
      local flag
      for flag in --path --start-line --end-line; do
        if [[ "$seen " != *" $flag "* ]]; then
          echo "gitlab_write_start_thread: --type positional requires $flag" >&2
          exit 1
        fi
      done
      ;;
    "")
      echo "gitlab_write_start_thread: --type general|positional is required" >&2
      exit 1
      ;;
    *)
      echo "gitlab_write_start_thread: invalid --type (expected general or positional): $thread_type" >&2
      exit 1
      ;;
  esac
  if [[ "${#args[@]}" -ne 2 ]]; then
    echo "gitlab_write_start_thread: expected <mr_iid> <body_file>, got ${#args[@]} arguments" >&2
    exit 1
  fi
  local mr_iid="${args[0]}"
  local body_file="${args[1]}"
  local endpoint position payload

  gitlab_read_validate_iid "$mr_iid"
  endpoint="$(gitlab_read_project_endpoint "merge_requests/${mr_iid}/discussions")"
  gitlab_write_validate_endpoint POST "$endpoint"

  case "$thread_type" in
    general)
      payload="$(jq -Rs '{body: .}' <"$body_file")"
      ;;
    positional)
      position="$(gitlab_read_diff_position "$mr_iid" "$path" "$start_line" "$end_line")"
      payload="$(jq -n --rawfile body "$body_file" --argjson position "$position" '{body: $body, position: $position}')"
      ;;
  esac
  glab api --method POST "$endpoint" \
    --header "Content-Type: application/json" \
    --input - <<<"$payload"
}

# Append a reply note to an existing discussion. Prints the created note JSON.
gitlab_write_reply() {
  local mr_iid="$1"
  local discussion_id="$2"
  local body_file="$3"
  local endpoint payload

  gitlab_read_validate_iid "$mr_iid"
  gitlab_write_validate_discussion_id "$discussion_id"
  endpoint="$(gitlab_read_project_endpoint "merge_requests/${mr_iid}/discussions/${discussion_id}/notes")"
  gitlab_write_validate_endpoint POST "$endpoint"

  payload="$(jq -Rs '{body: .}' <"$body_file")"
  glab api --method POST "$endpoint" \
    --header "Content-Type: application/json" \
    --input - <<<"$payload"
}

# Mark a discussion resolved. Prints the updated discussion JSON.
gitlab_write_resolve() {
  local mr_iid="$1"
  local discussion_id="$2"
  local endpoint

  gitlab_read_validate_iid "$mr_iid"
  gitlab_write_validate_discussion_id "$discussion_id"
  endpoint="$(gitlab_read_project_endpoint "merge_requests/${mr_iid}/discussions/${discussion_id}?resolved=true")"
  gitlab_write_validate_endpoint PUT "$endpoint"

  glab api --method PUT "$endpoint"
}
