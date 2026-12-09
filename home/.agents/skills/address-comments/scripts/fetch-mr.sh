#!/usr/bin/env bash
# Print a merge request's JSON (title, description, source/target branches,
# head SHA, diff_refs, ...) for the supplied MR URL. Read-only.
#
# Usage: fetch-mr.sh <mr-url>
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/gitlab-read.sh
source "$SCRIPT_DIR/lib/gitlab-read.sh"

if [[ "$#" -ne 1 ]]; then
  echo "Usage: fetch-mr.sh <mr-url>" >&2
  exit 1
fi
mr_url="$1"
mr_iid="$(gitlab_read_mr_iid_from_url "$mr_url")"
GITLAB_READ_PROJECT_ID="$(gitlab_read_project_id_from_url "$mr_url")"
export GITLAB_READ_PROJECT_ID

gitlab_read_get "$(gitlab_read_project_endpoint "merge_requests/${mr_iid}")"
