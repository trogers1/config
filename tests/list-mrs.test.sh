#!/usr/bin/env bash
# Behavior tests for list-mrs.sh (address-comments scripts). GitLab is a fake
# glab on PATH (tests/support/fake-glab.sh): tests must not depend on live MR
# state. The fake does not filter, so filters are checked through the logged
# request; the response shape follows GitLab's REST API but is unverified.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIST="$REPO_DIR/home/.agents/skills/address-comments/scripts/list-mrs.sh"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/list-mrs-test.XXXXXX")" || { printf 'FAIL: could not create a scratch directory\n' >&2; exit 1; }
trap 'rm -rf "$TMP_DIR"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
assert_equals() { [ "$1" = "$2" ] || fail "expected '$2', got '$1'"; }
assert_contains() { printf '%s' "$1" | grep -Fq -- "$2" || fail "expected output to contain '$2', got: $1"; }

export FAKE_GLAB_DIR="$TMP_DIR/glab"
mkdir -p "$TMP_DIR/bin" "$FAKE_GLAB_DIR"
ln -s "$REPO_DIR/tests/support/fake-glab.sh" "$TMP_DIR/bin/glab"
export PATH="$TMP_DIR/bin:$PATH"

reset() {
  : >"$FAKE_GLAB_DIR/log"
  jq -n '[
    {iid: 408, title: "ADR-543", author: {username: "rudy.selman"}, source_branch: "ADR-543-x",
     target_branch: "staging", sha: "fd33", web_url: "https://gitlab.example.com/group/project/-/merge_requests/408"},
    {iid: 409, title: "ADR-544", author: {username: "rudy.selman"}, source_branch: "ADR-544-x",
     target_branch: "ADR-540-x", sha: "48db", web_url: "https://gitlab.example.com/group/project/-/merge_requests/409"}
  ]' >"$FAKE_GLAB_DIR/open-mrs.json"
}

# A compare URL resolves to its project, and filters reach the request.
reset
out="$("$LIST" "https://gitlab.example.com/group/project/-/compare/staging...ADR-543-x" --author rudy.selman --source-branch "feat/a b")"
assert_equals "$(jq -c '[.[] | [.iid, .author, .target_branch, .head_sha]]' <<<"$out")" \
  '[[408,"rudy.selman","staging","fd33"],[409,"rudy.selman","ADR-540-x","48db"]]'
assert_equals "$(cat "$FAKE_GLAB_DIR/log")" \
  "GET projects/group%2Fproject/merge_requests?state=opened&author_username=rudy.selman&source_branch=feat%2Fa%20b&per_page=100"

# The bare project URL works too, with no filters.
reset
"$LIST" "https://gitlab.example.com/group/project" >/dev/null
assert_equals "$(cat "$FAKE_GLAB_DIR/log")" "GET projects/group%2Fproject/merge_requests?state=opened&per_page=100"

# A full page fails instead of silently truncating.
reset
jq -n '[range(100) | {iid: ., title: "t", author: {username: "u"}, source_branch: "b", target_branch: "m", sha: "s", web_url: "w"}]' >"$FAKE_GLAB_DIR/open-mrs.json"
if err="$("$LIST" "https://gitlab.example.com/group/project" 2>&1)"; then fail "expected a full page to fail"; fi
assert_contains "$err" "narrow the filter"

# An author that could smuggle query parameters is refused before any request.
reset
if err="$("$LIST" "https://gitlab.example.com/group/project" --author 'x&state=all' 2>&1)"; then fail "expected a bad author to fail"; fi
assert_contains "$err" "Invalid GitLab username"
assert_equals "$(cat "$FAKE_GLAB_DIR/log")" ""

printf 'PASS: list-mrs\n'
