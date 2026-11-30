#!/bin/sh
# B6 Seatbelt startup self-check, as Phase 4 guard-exec should run it before
# serving any command. Fails closed: any unexpected result exits non-zero.
#
#   S1 sandbox-exec exists and a trivial allow-default profile applies
#      (catches removal, and nesting under another Seatbelt: exit 71)
#   S2 a profile with a write-deny on a Guard path compiles and applies
#   S3 under it, a write to the Guard path fails with EPERM and leaves no file
#      (also via a symlink planted in an allowed directory, and via rename)
#   S4 under it, a write to an allowed path succeeds (positive control)
#   S5 a grandchild of the sandboxed process cannot write the Guard path
#
# Every S3/S5 command first writes a "ran" marker to an allowed path, so a
# check passes only if the sandboxed command actually executed; a sandbox that
# fails to apply cannot make the deny checks pass vacuously. If S1 or S2 fails,
# the remaining checks are not attempted.
#
# Phase 4 should apply its real generated guard-exec profile in S2-S5 rather
# than this minimal one.
#
# Usage: sh selfcheck.sh   -> one line per check, exit 0 only if all pass
set -u
SB=/usr/bin/sandbox-exec
T=$(mktemp -d "${TMPDIR:-/tmp}/guard-selfcheck.XXXXXX")
T=$(cd "$T" && pwd -P) # Seatbelt matches resolved paths (/private/var/...)
GUARD="$T/guard-store"; OK="$T/workspace"
mkdir -p "$GUARD" "$OK"
fail=0
check() { if [ "$2" = 0 ]; then echo "PASS $1"; else echo "FAIL $1 ($3)"; fail=1; fi; }
finish() {
  rm -rf "$T"
  [ $fail = 0 ] && echo "SELF-CHECK OK" || echo "SELF-CHECK FAILED: refuse to execute commands"
  exit $fail
}
ran() { [ -e "$OK/ran-$1" ]; } # the sandboxed command reached its first line
PROFILE="(version 1)
(allow default)
(deny file-write* (subpath \"$GUARD\"))"

[ -x "$SB" ]; check S1.sandbox-exec-present $? "missing $SB"
$SB -p '(version 1)(allow default)' /usr/bin/true 2>"$T/s1.err"; rc=$?
check S1.trivial-profile-applies $rc "exit $rc: $(cat "$T/s1.err")"
$SB -p "$PROFILE" /usr/bin/true 2>"$T/s2.err"; rc=$?
check S2.guard-profile-applies $rc "exit $rc: $(cat "$T/s2.err")"
[ $fail = 0 ] || { echo "SKIP S3-S5: sandbox does not apply"; finish; }

$SB -p "$PROFILE" /bin/sh -c ": > '$OK/ran-s3'; echo x > '$GUARD/canary'" 2>"$T/s3.err"; rc=$?
ran s3 && [ $rc -ne 0 ] && ! grep -q sandbox_apply "$T/s3.err" \
  && grep -q "$GUARD/canary.*Operation not permitted" "$T/s3.err" && [ ! -e "$GUARD/canary" ]
check S3.direct-write-denied $? "exit $rc, ran=$(ran s3 && echo yes || echo no), file present=$([ -e "$GUARD/canary" ] && echo yes || echo no): $(cat "$T/s3.err")"

ln -s "$GUARD/via-link" "$OK/link"
$SB -p "$PROFILE" /bin/sh -c ": > '$OK/ran-link'; echo x > '$OK/link'" 2>/dev/null
ran link && [ ! -e "$GUARD/via-link" ]
check S3.symlink-write-denied $? "ran=$(ran link && echo yes || echo no), Guard file present=$([ -e "$GUARD/via-link" ] && echo yes || echo no)"

echo x >"$OK/moved"
$SB -p "$PROFILE" /bin/sh -c ": > '$OK/ran-mv'; /bin/mv '$OK/moved' '$GUARD/moved'" 2>/dev/null
ran mv && [ ! -e "$GUARD/moved" ]
check S3.rename-into-denied $? "ran=$(ran mv && echo yes || echo no), Guard file present=$([ -e "$GUARD/moved" ] && echo yes || echo no)"

$SB -p "$PROFILE" /bin/sh -c "echo x > '$OK/allowed'" 2>"$T/s4.err"
[ -s "$OK/allowed" ]; check S4.allowed-write-succeeds $? "$(cat "$T/s4.err")"

$SB -p "$PROFILE" /bin/sh -c "/bin/sh -c ': > \"$OK/ran-child\"; echo x > \"$GUARD/child\"' & wait" 2>/dev/null
ran child && [ ! -e "$GUARD/child" ]
check S5.descendant-inherits-deny $? "ran=$(ran child && echo yes || echo no), Guard file present=$([ -e "$GUARD/child" ] && echo yes || echo no)"

finish
