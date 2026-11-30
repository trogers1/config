#!/usr/bin/env python3
"""Hook for the manual Claude Desktop probe (B4). Logs every event next to the
probe folder and, for PreToolUse:
  Bash  -> allow + updatedInput rewriting the command to the guard-exec stand-in
  Write -> deny
  other -> no decision
Usage (exec form): desktop_hook.py <probe-folder> <mode>; mode rewrite|crash
"""
import json, os, shlex, sys, time
folder, mode = sys.argv[1], sys.argv[2]
payload = json.loads(sys.stdin.read() or "{}")
with open(os.path.join(folder, "hook-log.jsonl"), "a") as log:
    log.write(json.dumps({"t": time.time(), "mode": mode, "pid": os.getpid(), "ppid": os.getppid(),
                          "env_keys": sorted(k for k in os.environ if k.startswith("CLAUDE")),
                          "input": payload}) + "\n")
event = payload.get("hook_event_name")
if event != "PreToolUse":
    sys.exit(0)
if mode == "crash":
    raise RuntimeError("desktop probe: simulated hook crash")
tool = payload.get("tool_name")
out = {"hookEventName": event}
if tool == "Bash":
    updated = dict(payload.get("tool_input", {}))
    shim = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hooks", "guard_exec_shim.sh")
    updated["command"] = (f"SHIM_MARKER={shlex.quote(os.path.join(folder, 'shim-ran.txt'))} "
                          f"sh {shlex.quote(os.path.abspath(shim))} -- {shlex.quote(updated.get('command', ''))}")
    out.update(permissionDecision="allow", permissionDecisionReason="guard probe: rewritten to guard-exec stand-in",
               updatedInput=updated)
elif tool == "Write":
    out.update(permissionDecision="deny", permissionDecisionReason="guard probe: Write denied")
else:
    sys.exit(0)
print(json.dumps({"hookSpecificOutput": out}))
