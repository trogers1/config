#!/usr/bin/env bash
# Behavior tests for the sidecar -> comments.md -> GitLab loop: local sidecar
# threads are staged as Thread drafts with stage-sidecar-threads.sh, approved,
# posted with post-replies.sh, and the posted note is recorded back on the
# sidecar thread. Uses a real git repository, the real sidecar CLI, and the
# real renderer; only GitLab is replaced by tests/support/fake-glab.sh, because
# the tests must not write to a real MR.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPTS="$REPO_DIR/home/.agents/skills/address-comments/scripts"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sidecar-mr-threads-test.XXXXXX")" || { printf 'FAIL: could not create a scratch directory\n' >&2; exit 1; }
TMP_DIR="$(cd "$TMP_DIR" && pwd -P)" || { printf 'FAIL: could not resolve the scratch directory\n' >&2; exit 1; }
trap 'chmod -R u+w "$TMP_DIR"; rm -rf "$TMP_DIR"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
assert_equals() { [ "$1" = "$2" ] || fail "expected '$2', got '$1'"; }
assert_contains() { printf '%s' "$1" | grep -Fq -- "$2" || fail "expected output to contain '$2', got: $1"; }
assert_not_contains() { if printf '%s' "$1" | grep -Fq -- "$2"; then fail "expected output not to contain '$2', got: $1"; fi; }

command -v sidecar >/dev/null || fail "the sidecar CLI is required"
# shellcheck source=../home/.agents/skills/address-comments/scripts/lib/comments-md.sh
source "$SCRIPTS/lib/comments-md.sh"

MR_URL="https://gitlab.example.com/group/project/-/merge_requests/125"
ENDPOINT="projects/group%2Fproject/merge_requests/125"

FAKE_BIN="$TMP_DIR/bin"
export FAKE_GLAB_DIR="$TMP_DIR/glab"
export FAKE_GLAB_USER=trogers
mkdir -p "$FAKE_BIN"
ln -s "$REPO_DIR/tests/support/fake-glab.sh" "$FAKE_BIN/glab"
export PATH="$FAKE_BIN:$PATH"

REPO="$TMP_DIR/repo"
COMMENTS="$REPO/comments.md"
SRC=src/app.ts
SIDECAR="$REPO/$SRC.comments"
REF_PREFIX="${SIDECAR#"$REPO/"}#"
EXTRACT='Extract this into the shared helper.'

# A repository whose HEAD is the MR head. src/app.ts lines 10-15 match the new
# side of the MR diff: 10 a, 11 +b, 12 +c, 13 d, 14 +e, 15 return.
setup() {
  rm -rf "$REPO" "$FAKE_GLAB_DIR"
  mkdir -p "$REPO/src" "$FAKE_GLAB_DIR"
  git -C "$REPO" init -q
  git -C "$REPO" config user.email test@example.com
  git -C "$REPO" config user.name Test
  {
    for n in 1 2 3 4 5 6 7 8 9; do echo "// setup line $n"; done
    printf 'const a = 1;\nconst b = 3;\nconst c = 4;\nconst d = 5;\nconst e = 6;\nreturn a;\n'
  } >"$REPO/src/app.ts"
  echo New >"$REPO/README.md"
  git -C "$REPO" add src/app.ts README.md
  git -C "$REPO" commit -qm init
  MR_HEAD="$(git -C "$REPO" rev-parse HEAD)"

  : >"$FAKE_GLAB_DIR/log"
  echo 1000 >"$FAKE_GLAB_DIR/next_note_id"
  echo '[]' >"$FAKE_GLAB_DIR/discussions.json"
  jq -n --arg head "$MR_HEAD" '{id: 9125, iid: 125, project_id: 42,
    diff_refs: {base_sha: "1111111111111111111111111111111111111111",
                start_sha: "2222222222222222222222222222222222222222", head_sha: $head}}' >"$FAKE_GLAB_DIR/mr.json"
  jq -n '[
    {old_path: "src/app.ts", new_path: "src/app.ts", new_file: false, renamed_file: false, deleted_file: false,
     diff: "@@ -10,4 +10,6 @@ export function main() {\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n const d = 5;\n+const e = 6;\n return a;\n"}
  ]' >"$FAKE_GLAB_DIR/diffs.json"
  render
}
render() { bash "$SCRIPTS/render-comments-md.sh" all "$FAKE_GLAB_DIR/discussions.json" "$MR_URL" "$COMMENTS" >/dev/null; }

# thread <location> <author-kind> <body> -> prints the new thread id.
thread() { printf '%s' "$3" | sidecar --output id thread create --file "$SIDECAR" --location "$1" --author-kind "$2" --body-file - | head -n 1; }
stage() { (cd "$REPO" && bash "$SCRIPTS/stage-sidecar-threads.sh" "$MR_URL" 2>&1); }
new_threads() { sed -n '/^## New threads$/,$p' "$COMMENTS"; }
writes() { grep -E '^(POST|PUT) ' "$FAKE_GLAB_DIR/log" || true; }
approve_all() { sed -i.bak 's/^\*\*Thread — DRAFT\*\*/**Thread — APPROVED**/' "$COMMENTS"; }
posted_body() { jq -r '.body' "$FAKE_GLAB_DIR/posted.$1.json"; }
preview() { bash "$SCRIPTS/preview-replies.sh" "$MR_URL" "$COMMENTS" 2>&1; }
messages() { sidecar --output json thread get --file "$SIDECAR" --id "$1" | jq -c '[.result.thread.messages[] | {author: .author, body, gitlab}]'; }

# A comments.md rendered for an MR with no discussions names the MR.
setup
assert_equals "$(grep -Fx "Merge request: [!125]($MR_URL)" "$COMMENTS")" "Merge request: [!125]($MR_URL)"

# Staging turns each shareable thread into one draft: whole-file threads and
# lines outside the diff become general drafts naming the location, a range
# inside the diff becomes positional (an end at column 1 excludes that line),
# [local] threads stay local, and only the first message is the draft.
setup
T_RANGE="$(thread range:12:1-14:1 agent "$EXTRACT")"
printf 'Evidence: the helper already exists.' |
  sidecar --output none message add --file "$SIDECAR" --thread "$T_RANGE" --author-kind agent --body-file -
T_LINE="$(thread line:3 human 'Is this still needed?')"
thread file human '[local] check perf before pushing' >/dev/null
T_FILE="$(thread file human 'Consider splitting this module.')"
out="$(stage)" || fail "staging failed: $out"
assert_contains "$out" "General draft for $REF_PREFIX$T_LINE ($SRC L3-L3): line 3 of $SRC is not an added or unchanged line in the MR diff"
assert_contains "$out" "Staged 3 sidecar thread(s) in comments.md (skipped: 0 already staged, 1 [local], 0 already on GitLab)."
assert_equals "$(new_threads)" "## New threads

---
**Thread — DRAFT** general <!-- sidecar: $REF_PREFIX$T_FILE -->

On \`src/app.ts\`:

Consider splitting this module.

---
**Thread — DRAFT** general <!-- sidecar: $REF_PREFIX$T_LINE -->

On \`src/app.ts\` line 3:

Is this still needed?

---
**Thread — DRAFT** positional $SRC L12-L13 <!-- sidecar: $REF_PREFIX$T_RANGE head:$MR_HEAD -->

$EXTRACT"
assert_equals "$(writes)" ""

# Restaging leaves drafts revised in comments.md alone and adds nothing.
sed -i.bak 's/^Is this still needed?$/Is this branch still reachable?/' "$COMMENTS"
cp "$COMMENTS" "$TMP_DIR/before.md"
out="$(stage)" || fail "staging failed: $out"
assert_contains "$out" "No new sidecar threads to stage (skipped: 3 already staged, 1 [local], 0 already on GitLab)."
cmp -s "$COMMENTS" "$TMP_DIR/before.md" || fail "restaging modified comments.md"

# A thread added later joins the existing New threads section.
T_LATE="$(thread line:15 human 'Return early here?')"
out="$(stage)" || fail "staging failed: $out"
assert_contains "$out" "Staged 1 sidecar thread(s)"
assert_equals "$(grep -c '^## New threads$' "$COMMENTS")" 1
assert_equals "$(new_threads | tail -n 4)" "---
**Thread — DRAFT** positional $SRC L15-L15 <!-- sidecar: $REF_PREFIX$T_LATE head:$MR_HEAD -->

Return early here?"

# Approved drafts post without their sidecar reference, the posted note is
# recorded on each sidecar thread, and POSTED headers keep the reference.
approve_all
out="$(preview)"
assert_contains "$out" "[3/4] New thread (positional $SRC L12-L13)"
assert_contains "$out" "  sidecar: record the posted note on $REF_PREFIX$T_RANGE"
assert_not_contains "$out" "<!-- sidecar:"
assert_equals "$(writes)" ""
out="$(bash "$SCRIPTS/post-replies.sh" "$MR_URL" "$COMMENTS" --post 2>&1)" || fail "post failed: $out"
assert_equals "$(writes)" "POST $ENDPOINT/discussions
POST $ENDPOINT/discussions
POST $ENDPOINT/discussions
POST $ENDPOINT/discussions"
assert_equals "$(posted_body 1001)" 'On `src/app.ts` line 3:

Is this branch still reachable?'
assert_equals "$(jq -c '.position | [.new_path, .line_range.start.new_line, .line_range.end.new_line]' "$FAKE_GLAB_DIR/posted.1002.json")" '["src/app.ts",12,13]'
D_RANGE="$(printf 'e%039d' 1002)"
assert_equals "$(messages "$T_RANGE")" "$(jq -nc --arg d "$D_RANGE" --arg url "$MR_URL" --arg extract "$EXTRACT" \
  --arg poster "$COMMENTS_MD_SIDECAR_POST_AUTHOR" '[
  {author: {kind: "agent"}, body: $extract, gitlab: null},
  {author: {kind: "agent"}, body: "Evidence: the helper already exists.", gitlab: null},
  {author: {kind: "agent", name: $poster}, body: "Posted to GitLab: \($url)#note_1002",
   gitlab: {kind: "note", project_id: 42, discussion_id: $d, note_id: 1002}}]')"
assert_contains "$(cat "$COMMENTS")" "**Thread — POSTED** [note_1002]($MR_URL#note_1002) "
assert_equals "$(grep -c "^\\*\\*Thread — POSTED\\*\\* .* <!-- sidecar: $REF_PREFIX" "$COMMENTS")" 4
assert_contains "$(cat "$COMMENTS")" "<!-- sidecar: $REF_PREFIX$T_RANGE head:$MR_HEAD -->"

# Posted threads are not staged again, whether their drafts are still in
# comments.md or it has been re-rendered from GitLab.
out="$(stage)" || fail "staging failed: $out"
assert_contains "$out" "No new sidecar threads to stage (skipped: 4 already staged, 1 [local], 0 already on GitLab)."
render
out="$(stage)" || fail "staging failed: $out"
assert_contains "$out" "No new sidecar threads to stage (skipped: 0 already staged, 1 [local], 4 already on GitLab)."

# If recording on the sidecar fails after GitLab accepted the thread, the
# header stays APPROVED; the rerun finds the started thread instead of posting
# it again and records it.
setup
T_RANGE="$(thread range:12:1-14:1 agent "$EXTRACT")"
stage >/dev/null
approve_all
cat >"$FAKE_GLAB_DIR/on-post" <<EOF
#!/usr/bin/env bash
chmod a-w "$REPO/src"
rm "\$0"
EOF
chmod +x "$FAKE_GLAB_DIR/on-post"
if out="$(bash "$SCRIPTS/post-replies.sh" "$MR_URL" "$COMMENTS" --post 2>&1)"; then fail "post succeeded although the sidecar write failed"; fi
assert_equals "$(grep -c '^\*\*Thread — APPROVED\*\* positional' "$COMMENTS")" 1
chmod u+w "$REPO/src"
: >"$FAKE_GLAB_DIR/log"
out="$(bash "$SCRIPTS/post-replies.sh" "$MR_URL" "$COMMENTS" --post 2>&1)" || fail "rerun failed: $out"
assert_contains "$out" "already started as note_1000"
assert_contains "$out" "sidecar: recorded note_1000 on $REF_PREFIX$T_RANGE"
assert_equals "$(writes)" ""
assert_equals "$(messages "$T_RANGE" | jq -r '.[-1].gitlab.note_id')" 1000
# Restoring the header to APPROVED neither posts nor records a second time.
sed -i.bak 's/^\*\*Thread — POSTED\*\* \[note_1000\][^<]*/**Thread — APPROVED** positional src\/app.ts L12-L13 /' "$COMMENTS"
out="$(bash "$SCRIPTS/post-replies.sh" "$MR_URL" "$COMMENTS" --post 2>&1)" || fail "second rerun failed: $out"
assert_contains "$out" "sidecar: $REF_PREFIX$T_RANGE already records note_1000"
assert_equals "$(messages "$T_RANGE" | jq 'length')" 2

# A missing sidecar thread aborts posting before any write.
sed -i.bak 's/^\*\*Thread — POSTED\*\* \[note_1000\][^<]*/**Thread — APPROVED** general /' "$COMMENTS"
sed -i.bak "s/#$T_RANGE /#01900000-0000-7000-8000-000000000001 /" "$COMMENTS"
: >"$FAKE_GLAB_DIR/log"
if out="$(preview)"; then fail "preview accepted a missing sidecar thread"; fi
assert_contains "$out" "sidecar thread ${REF_PREFIX}01900000-0000-7000-8000-000000000001"
assert_equals "$(writes)" ""

# A positional thread staged against an older MR head is refused before any
# write: the lines it names may have moved.
setup
T_RANGE="$(thread range:12:1-14:1 agent "$EXTRACT")"
stage >/dev/null
approve_all
jq '.diff_refs.head_sha = "3333333333333333333333333333333333333333"' "$FAKE_GLAB_DIR/mr.json" >"$FAKE_GLAB_DIR/mr.next"
mv "$FAKE_GLAB_DIR/mr.next" "$FAKE_GLAB_DIR/mr.json"
if out="$(bash "$SCRIPTS/post-replies.sh" "$MR_URL" "$COMMENTS" --post 2>&1)"; then fail "post accepted a positional thread staged against an older MR head"; fi
assert_contains "$out" "was staged against MR head $MR_HEAD, but the MR head is now 3333333333333333333333333333333333333333"
assert_equals "$(writes)" ""

# A malformed sidecar reference, or one that leaves the repository, is refused
# before any write.
for bad in "${REF_PREFIX}NOT-HEX" "../outside.comments#0190" "/tmp/x.comments#0190" "src/./app.ts.comments#0190"; do
  setup
  printf '\n## New threads\n\n---\n**Thread — APPROVED** general <!-- sidecar: %s -->\n\nHello.\n' "$bad" >>"$COMMENTS"
  if out="$(preview)"; then fail "preview accepted sidecar reference $bad"; fi
  assert_contains "$out" "malformed sidecar reference $bad"
  assert_equals "$(writes)" ""
done
# A sidecar that is a symlink to a file outside the repository is not followed.
setup
printf '' >"$TMP_DIR/elsewhere.comments"
ln -s "$TMP_DIR/elsewhere.comments" "$REPO/linked.comments"
printf '\n## New threads\n\n---\n**Thread — APPROVED** general <!-- sidecar: linked.comments#0190 -->\n\nHello.\n' >>"$COMMENTS"
if out="$(preview)"; then fail "preview followed a symlinked sidecar"; fi
assert_contains "$out" "is a symlink"
assert_equals "$(writes)" ""

# When local HEAD is not the MR head, or a file has uncommitted changes, line
# numbers may not match the MR diff, so drafts are general and name the lines.
setup
echo '// local change' >>"$REPO/README.md"
git -C "$REPO" commit -qam 'local only'
T_RANGE="$(thread range:12:1-14:1 agent "$EXTRACT")"
out="$(stage)" || fail "staging failed: $out"
assert_contains "$out" "is not the MR head"
assert_contains "$(new_threads)" "**Thread — DRAFT** general <!-- sidecar: $REF_PREFIX$T_RANGE -->

On \`src/app.ts\` lines 12–13:"
setup
echo '// uncommitted' >>"$REPO/src/app.ts"
T_RANGE="$(thread range:12:1-14:1 agent "$EXTRACT")"
out="$(stage)" || fail "staging failed: $out"
assert_contains "$out" "src/app.ts has uncommitted changes"
assert_contains "$(new_threads)" "**Thread — DRAFT** general <!-- sidecar: $REF_PREFIX$T_RANGE -->"

# Threads that cannot be staged faithfully abort the run, and comments.md is
# left untouched: a lost location, an external first author, and a body that
# would break comments.md structure.
setup
cp "$COMMENTS" "$TMP_DIR/before.md"
T_OK="$(thread line:12 human 'Fine on its own.')"
T_LOST="$(thread lost human 'Detached note.')"
T_EXT="$(printf 'From GitLab.' | sidecar --output id thread create --file "$SIDECAR" --location line:13 \
  --author-kind external --author-name Alice --external-author-id gitlab:7 --body-file - | head -n 1)"
T_RULE="$(thread line:14 human "$(printf 'Above\n---\nBelow')")"
if out="$(stage)"; then fail "staging accepted unstageable threads"; fi
assert_contains "$out" "Not staging anything"
assert_contains "$out" "$REF_PREFIX$T_LOST: location is lost"
assert_contains "$out" "$REF_PREFIX$T_EXT: the first message is from an external author"
assert_contains "$out" "$REF_PREFIX$T_RULE: the first message has a bare --- line outside a code fence (line 2)"
assert_not_contains "$out" "$T_OK:"
cmp -s "$COMMENTS" "$TMP_DIR/before.md" || fail "failed staging modified comments.md"

# A comments.md for another MR, or one outside the repository root, is refused.
setup
sed -i.bak 's#merge_requests/125)$#merge_requests/999)#' "$COMMENTS"
if out="$(stage)"; then fail "staging accepted comments.md for another MR"; fi
assert_contains "$out" "was rendered for ${MR_URL%125}999"
setup
mkdir "$REPO/sub"
mv "$COMMENTS" "$REPO/sub/comments.md"
if out="$(cd "$REPO" && bash "$SCRIPTS/stage-sidecar-threads.sh" "$MR_URL" sub/comments.md 2>&1)"; then fail "staging accepted comments.md outside the repository root"; fi
assert_contains "$out" "must be at the repository root"

# A sidecar whose path cannot be written into a reference aborts staging.
setup
cp "$COMMENTS" "$TMP_DIR/before.md"
echo 'x' >"$REPO/src/a#b.ts"
printf 'Odd name.' | sidecar --output none thread create --file "$REPO/src/a#b.ts.comments" --location line:1 --author-kind human --body-file -
if out="$(stage)"; then fail "staging accepted a sidecar path containing #"; fi
assert_contains "$out" "cannot be referenced from comments.md: the path must not contain #"
cmp -s "$COMMENTS" "$TMP_DIR/before.md" || fail "failed staging modified comments.md"

# A file the MR deletes cannot hold a positional anchor, so its thread becomes
# a general draft; MR diff data GitLab should not return aborts staging.
setup
jq '.[0].deleted_file = true' "$FAKE_GLAB_DIR/diffs.json" >"$FAKE_GLAB_DIR/diffs.next"
mv "$FAKE_GLAB_DIR/diffs.next" "$FAKE_GLAB_DIR/diffs.json"
T_RANGE="$(thread range:12:1-14:1 agent "$EXTRACT")"
out="$(stage)" || fail "staging failed: $out"
assert_contains "$out" "General draft for $REF_PREFIX$T_RANGE ($SRC L12-L13): $SRC is deleted in this MR"
setup
jq '.[0].diff = "@@ garbage @@\n+x\n"' "$FAKE_GLAB_DIR/diffs.json" >"$FAKE_GLAB_DIR/diffs.next"
mv "$FAKE_GLAB_DIR/diffs.next" "$FAKE_GLAB_DIR/diffs.json"
cp "$COMMENTS" "$TMP_DIR/before.md"
thread range:12:1-14:1 agent "$EXTRACT" >/dev/null
if out="$(stage)"; then fail "staging accepted an unparseable MR diff"; fi
assert_contains "$out" "unparseable hunk header in $SRC"
cmp -s "$COMMENTS" "$TMP_DIR/before.md" || fail "failed staging modified comments.md"

# Staging refuses a comments.md that post-replies.sh could not read.
setup
printf '<!-- reviewer-comments:end -->\n' >>"$COMMENTS"
cp "$COMMENTS" "$TMP_DIR/before.md"
thread line:12 human 'Fine on its own.' >/dev/null
if out="$(stage)"; then fail "staging accepted a stray reviewer-comments end marker"; fi
assert_contains "$out" "without a matching begin marker"
cmp -s "$COMMENTS" "$TMP_DIR/before.md" || fail "failed staging modified comments.md"

echo "sidecar-mr-threads tests passed"
