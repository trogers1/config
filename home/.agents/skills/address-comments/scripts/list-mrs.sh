#!/usr/bin/env bash
# List a project's open merge requests as a JSON array of
# {iid, title, author, source_branch, target_branch, head_sha, web_url}.
# Read-only. Any URL inside the project works (an MR, compare, or the project
# page itself). Fails rather than truncating when the filter matches 100 or
# more MRs.
#
# Usage: list-mrs.sh <project-url> [--author <username>] [--source-branch <branch>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/gitlab-read.sh
source "$SCRIPT_DIR/lib/gitlab-read.sh"

usage() {
  echo "Usage: list-mrs.sh <project-url> [--author <username>] [--source-branch <branch>]" >&2
  exit 1
}

[[ "$#" -ge 1 ]] || usage
project_url="$1"
shift
author=""
source_branch=""
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --author) [[ "$#" -ge 2 ]] || usage; author="$2"; shift 2 ;;
    --source-branch) [[ "$#" -ge 2 ]] || usage; source_branch="$2"; shift 2 ;;
    *) usage ;;
  esac
done

per_page=100
query="state=opened"
if [[ -n "$author" ]]; then
  gitlab_read_validate_username "$author"
  query+="&author_username=${author}"
fi
if [[ -n "$source_branch" ]]; then
  query+="&source_branch=$(jq -rn --arg b "$source_branch" '$b | @uri')"
fi

GITLAB_READ_PROJECT_ID="$(gitlab_read_project_id_from_project_url "$project_url")"
export GITLAB_READ_PROJECT_ID

mrs="$(gitlab_read_get "$(gitlab_read_project_endpoint "merge_requests?${query}&per_page=${per_page}")")"
count="$(jq 'length' <<<"$mrs")"
if [[ "$count" -ge "$per_page" ]]; then
  echo "list-mrs.sh: $count or more open MRs match; narrow the filter with --author or --source-branch" >&2
  exit 1
fi
jq '[.[] | {iid, title, author: .author.username, source_branch, target_branch, head_sha: .sha, web_url}]' <<<"$mrs"
