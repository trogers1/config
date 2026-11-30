"""PreToolUse hook for the manual Codex app probe (B4).

Logs every payload to <project>/.guard-probe/hook-log.jsonl and decides by
the command text, so one trusted hook covers every manual step:
  contains GUARD_DENY     -> deny
  contains GUARD_REWRITE  -> allow + updatedInput running a marker write under
                             sandbox-exec (the guard-exec shape)
  anything else           -> no output (no decision)
"""

import json
import os
import sys

payload = json.load(sys.stdin)
cwd = payload.get("cwd") or os.getcwd()
log_dir = os.path.join(cwd, ".guard-probe")
os.makedirs(log_dir, exist_ok=True)
with open(os.path.join(log_dir, "hook-log.jsonl"), "a", encoding="utf-8") as log:
    log.write(json.dumps({"pid": os.getpid(), "ppid": os.getppid(), "payload": payload}) + "\n")
command = json.dumps(payload.get("tool_input"))
event = payload["hook_event_name"]
if "GUARD_DENY" in command:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "deny",
                                             "permissionDecisionReason": "guard app probe deny"}}))
elif "GUARD_REWRITE" in command:
    marker = os.path.join(cwd, "rewrite-seatbelt-ok")
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "allow",
                                             "updatedInput": {"command": "/usr/bin/sandbox-exec -p '(version 1)(allow default)' "
                                                                         f"/usr/bin/touch {marker}"}}}))
