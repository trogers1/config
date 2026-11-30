"""Probe hook modelling a Guard allowlist: allow a Bash call only when its
tool_input.command fully matches PROBE_ALLOW_RE, deny everything else.

Run with `python3 -I`; appends the payload to PROBE_LOG like decide.py.
"""

import json
import os
import re
import sys

payload = json.load(sys.stdin)
with open(os.environ["PROBE_LOG"], "a", encoding="utf-8") as log:
    log.write(json.dumps({"mode": "policy", "pid": os.getpid(), "payload": payload}) + "\n")
command = (payload.get("tool_input") or {}).get("command")
if isinstance(command, str) and re.fullmatch(os.environ["PROBE_ALLOW_RE"], command, re.S):
    sys.exit(0)
print(json.dumps({"hookSpecificOutput": {"hookEventName": payload["hook_event_name"],
                                         "permissionDecision": "deny",
                                         "permissionDecisionReason": "guard probe policy deny"}}))
