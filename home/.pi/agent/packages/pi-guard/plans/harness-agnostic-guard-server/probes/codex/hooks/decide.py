"""Probe hook for Codex: records the hook payload and replies per PROBE_MODE.

Run with `python3 -I`. Each invocation appends one JSON line to PROBE_LOG with
the received payload, the mode, and wall-clock timestamps, so probes can
validate payload shape and measure per-call overhead.

Modes (each one is a Guard-relevant failure or decision path):
  deny          hookSpecificOutput.permissionDecision=deny with a reason
  deny-noreason permissionDecision=deny without a reason (rejected by Codex?)
  legacy-block  {"decision":"block","reason":...}
  exit2         exit 2 with a reason on stderr
  exit1         exit 1 (generic failure)
  allow         permissionDecision=allow without updatedInput (unsupported)
  ask           permissionDecision=ask (unsupported)
  rewrite       permissionDecision=allow + updatedInput replacing the command
  rewrite-other another hook's rewrite to a different marker (other-marker)
  rewrite-seatbelt  same, but the replacement runs the marker write under
                `sandbox-exec` (does a guard-exec style Seatbelt shim nest
                inside Codex's own sandbox?)
  rewrite-argv  allow + updatedInput replacing the command with one that records
                its own and its parent's argv (`ps`) to <cwd>/argv-marker; the
                hook also records its own parent's argv to <log dir>/hook-parent.txt
  invalid-json  exit 0 with non-JSON stdout
  continue-false {"continue": false}
  sleep:<sec>   sleep before denying (timeout/expiry probes)
  context       SessionStart/UserPromptSubmit additionalContext
  noop          exit 0, no output
"""

import json
import os
import sys
import time

started = time.time()
mode = os.environ.get("PROBE_MODE", "noop")
log_path = os.environ["PROBE_LOG"]
raw = sys.stdin.read()
try:
    payload = json.loads(raw)
except json.JSONDecodeError as error:
    raise SystemExit(f"probe hook: stdin was not JSON: {error}") from error

with open(log_path, "a", encoding="utf-8") as log:
    log.write(json.dumps({"mode": mode, "started": started, "pid": os.getpid(), "ppid": os.getppid(),
                         "payload": payload}) + "\n")

event = payload["hook_event_name"]
reason = f"guard probe deny ({mode})"


def reply(body: dict) -> None:
    sys.stdout.write(json.dumps(body))
    sys.exit(0)


if mode.startswith("sleep:"):
    time.sleep(float(mode.split(":", 1)[1]))
    mode = "deny"

if mode == "deny":
    reply({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "deny",
                                  "permissionDecisionReason": reason}})
if mode == "deny-noreason":
    reply({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "deny"}})
if mode == "legacy-block":
    reply({"decision": "block", "reason": reason})
if mode == "exit2":
    sys.stderr.write(reason)
    sys.exit(2)
if mode == "exit1":
    sys.stderr.write(reason)
    sys.exit(1)
if mode == "allow":
    reply({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "allow"}})
if mode == "ask":
    reply({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "ask"}})
if mode == "rewrite":
    # Inside the turn cwd so workspace-write sandboxes allow the rewritten write.
    marker = os.path.join(payload.get("cwd") or os.path.dirname(log_path), "rewritten-marker")
    reply({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "allow",
                                  "updatedInput": {"command": f"touch {marker}"}}})
if mode == "rewrite-other":
    # A second, non-Guard hook rewriting the same call to a different command.
    marker = os.path.join(payload.get("cwd") or os.path.dirname(log_path), "other-marker")
    reply({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "allow",
                                  "updatedInput": {"command": f"touch {marker}"}}})
if mode == "rewrite-seatbelt":
    marker = os.path.join(payload.get("cwd") or os.path.dirname(log_path), "rewritten-marker")
    reply({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "allow",
                                  "updatedInput": {"command": "/usr/bin/sandbox-exec -p '(version 1)(allow default)' "
                                                              f"/usr/bin/touch {marker}"}}})
if mode == "rewrite-argv":
    import subprocess
    with open(os.path.join(os.path.dirname(log_path), "hook-parent.txt"), "a", encoding="utf-8") as out:
        out.write(subprocess.run(["ps", "-o", "command=", "-p", str(os.getppid())],
                                 capture_output=True, text=True).stdout)
    marker = os.path.join(payload.get("cwd") or os.path.dirname(log_path), "argv-marker")
    reply({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "allow",
                                  "updatedInput": {"command": f"ps -o command= -p $$ -p $PPID > {marker}; true"}}})
if mode == "invalid-json":
    sys.stdout.write("not json")
    sys.exit(0)
if mode == "continue-false":
    reply({"continue": False, "stopReason": reason})
if mode == "context":
    reply({"hookSpecificOutput": {"hookEventName": event,
                                  "additionalContext": "GUARD_PROBE_CONTEXT profile=probe sandbox=on"}})
if mode == "noop":
    sys.exit(0)
raise SystemExit(f"probe hook: unknown PROBE_MODE {mode!r}")
