#!/usr/bin/env bash
# Fake glab for MR comment script tests. Serves MR 125 of group/project from
# JSON files in $FAKE_GLAB_DIR (discussions.json, mr.json, diffs.json), applies
# discussion/note creation and resolve writes to discussions.json, and logs every
# request to $FAKE_GLAB_DIR/log. An executable $FAKE_GLAB_DIR/on-post runs
# after a write is received and before it is applied. It stands in for GitLab because tests must not
# write to a real MR; the request and response shapes follow GitLab's REST API
# but have not been verified against a live instance.
set -euo pipefail
dir="$FAKE_GLAB_DIR"
[ "$1" = api ] || { echo "fake glab: unsupported command: $*" >&2; exit 64; }
shift
method=GET
endpoint=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --method) method="$2"; shift 2 ;;
    --header | --input) shift 2 ;;
    *) endpoint="$1"; shift ;;
  esac
done
printf '%s %s\n' "$method" "$endpoint" >>"$dir/log"
prefix="projects/group%2Fproject/merge_requests/125"
case "$method $endpoint" in
  "GET user")
    jq -n --arg user "$FAKE_GLAB_USER" '{id: 7, username: $user}'
    ;;
  "GET projects/group%2Fproject/merge_requests?state=opened"*)
    cat "$dir/open-mrs.json"
    ;;
  "GET $prefix/discussions?per_page=100")
    cat "$dir/discussions.json"
    ;;
  "GET $prefix")
    cat "$dir/mr.json"
    ;;
  "GET $prefix/diffs?per_page=100")
    cat "$dir/diffs.json"
    ;;
  "POST $prefix/discussions")
    id="$(cat "$dir/next_note_id")"
    echo "$((id + 1))" >"$dir/next_note_id"
    cat >"$dir/posted.$id.json"
    if [ -x "$dir/on-post" ]; then "$dir/on-post"; fi
    jq -n --arg d "$(printf 'e%039d' "$id")" --argjson id "$id" --arg user "$FAKE_GLAB_USER" --slurpfile payload "$dir/posted.$id.json" '
      {id: $d, individual_note: false, notes: [{
        id: $id, type: (if $payload[0].position then "DiffNote" else "DiscussionNote" end),
        body: $payload[0].body, author: {name: "Taylor Rogers", username: $user},
        created_at: "2026-10-12T12:00:00.000Z", system: false, noteable_iid: 125,
        resolvable: true, resolved: false
      } + (if $payload[0].position then {position: $payload[0].position} else {} end)]}
    ' >"$dir/discussion.new"
    jq --slurpfile new "$dir/discussion.new" '. + $new' "$dir/discussions.json" >"$dir/discussions.next"
    mv "$dir/discussions.next" "$dir/discussions.json"
    cat "$dir/discussion.new"
    ;;
  "POST $prefix/discussions/"*/notes)
    discussion="${endpoint#"$prefix/discussions/"}"
    discussion="${discussion%/notes}"
    id="$(cat "$dir/next_note_id")"
    echo "$((id + 1))" >"$dir/next_note_id"
    cat >"$dir/posted.$id.json"
    if [ -x "$dir/on-post" ]; then "$dir/on-post"; fi
    jq --arg d "$discussion" --argjson id "$id" --arg user "$FAKE_GLAB_USER" \
      --slurpfile payload "$dir/posted.$id.json" '
      (map(.id) | index($d)) as $i
      | if $i == null then error("fake glab: no discussion " + $d) else . end
      | .[$i].notes += [{
          id: $id, type: "DiscussionNote", body: $payload[0].body,
          author: {name: "Taylor Rogers", username: $user},
          created_at: "2026-10-12T12:00:00.000Z", system: false, noteable_iid: 125,
          resolvable: .[$i].notes[0].resolvable, resolved: false
        }]
    ' "$dir/discussions.json" >"$dir/discussions.next"
    mv "$dir/discussions.next" "$dir/discussions.json"
    jq --arg d "$discussion" --argjson id "$id" '.[] | select(.id == $d) | .notes[] | select(.id == $id)' "$dir/discussions.json"
    ;;
  "PUT $prefix/discussions/"*"?resolved=true")
    if [ -e "$dir/fail-resolve" ]; then echo "fake glab: 500 Internal Server Error" >&2; exit 1; fi
    discussion="${endpoint#"$prefix/discussions/"}"
    discussion="${discussion%\?resolved=true}"
    jq --arg d "$discussion" '
      map(if .id == $d then .notes |= map(if .resolvable then .resolved = true else . end) else . end)
    ' "$dir/discussions.json" >"$dir/discussions.next"
    mv "$dir/discussions.next" "$dir/discussions.json"
    jq --arg d "$discussion" '.[] | select(.id == $d)' "$dir/discussions.json"
    ;;
  *)
    echo "fake glab: unexpected request: $method $endpoint" >&2
    exit 64
    ;;
esac
