#!/usr/bin/env python3
"""Configurable Claude Code hook used by the adapter probes.

Usage (exec form): probe_hook.py <label> <behavior>
Records the hook's stdin JSON plus pid/ppid/time/env identity hints to
$PROBE_LOG/hooks.jsonl, then acts according to <behavior>:

  none            exit 0, print nothing (no decision)
  allow|deny|ask  PreToolUse hookSpecificOutput.permissionDecision
  exit1           print to stderr, exit 1 (non-blocking error by default)
  exit2           print to stderr, exit 2 (blocking error)
  allow-exit1     print a valid allow decision, exit 1
  malformed       print '{not json', exit 0
  sleep:N[:D]     sleep N seconds, then print decision D (default deny)
  crash           raise an uncaught exception (exit 1 with traceback)
  context:TEXT    print additionalContext for the current event
  deny-bg         print deny, then leave a background child holding stdout
  selfkill:SIG    kill itself with signal SIG (KILL, TERM) before replying
  rewrite:SHIM    allow + updatedInput: Bash command becomes `sh SHIM -- <original>`
  override:CMD    allow + updatedInput: Bash command becomes CMD (a competing hook)
  nest:U          allow + updatedInput: run the original command under a fresh
                  sandbox-exec (the guard-exec shape); U=1 also sets
                  dangerouslyDisableSandbox so the host's own sandbox is skipped
  context-all:T   additionalContext on any event, plus allow on PreToolUse
"""
import json
import os
import shlex
import subprocess
import sys
import time

label, behavior = sys.argv[1], sys.argv[2]
started = time.time()
raw = sys.stdin.read()
payload = json.loads(raw) if raw.strip() else {}
event = payload.get("hook_event_name", "?")
record = {
    "label": label, "behavior": behavior, "t": started, "pid": os.getpid(), "ppid": os.getppid(),
    "env": {k: v for k, v in os.environ.items()
            if k.startswith("CLAUDE") and "KEY" not in k and "TOKEN" not in k},
    "input": payload,
    "parent_comm": subprocess.run(["ps", "-o", "comm=", "-p", str(os.getppid())],
                                  capture_output=True, text=True).stdout.strip(),
}
with open(os.path.join(os.environ["PROBE_LOG"], "hooks.jsonl"), "a") as log:
    log.write(json.dumps(record) + "\n")


def decision(value, reason):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": value,
                                             "permissionDecisionReason": f"[{label}] {reason}"}}))


if behavior == "none":
    sys.exit(0)
if behavior in ("allow", "deny", "ask"):
    decision(behavior, f"probe {behavior}")
    sys.exit(0)
if behavior == "exit1":
    print(f"[{label}] exit1", file=sys.stderr)
    sys.exit(1)
if behavior == "exit2":
    print(f"[{label}] blocked via exit 2", file=sys.stderr)
    sys.exit(2)
if behavior == "allow-exit1":
    decision("allow", "allow but exit 1")
    sys.exit(1)
if behavior == "malformed":
    print("{not json")
    sys.exit(0)
if behavior.startswith("sleep:"):
    # sleep:N[:decision] -- decision defaults to deny. Records an "after-sleep"
    # line so a probe can tell whether the host killed the hook on timeout or
    # cancellation.
    parts = behavior.split(":")
    time.sleep(float(parts[1]))
    with open(os.path.join(os.environ["PROBE_LOG"], "hooks.jsonl"), "a") as log:
        log.write(json.dumps({"label": label, "phase": "after-sleep", "t": time.time(), "pid": os.getpid()}) + "\n")
    decision(parts[2] if len(parts) > 2 else "deny", "decision after sleep")
    sys.exit(0)
if behavior == "crash":
    raise RuntimeError(f"[{label}] simulated crash")
if behavior.startswith("context:"):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event,
                                             "additionalContext": behavior.split(":", 1)[1]}}))
    sys.exit(0)
if behavior == "deny-bg":
    decision("deny", "deny then background child")
    sys.stdout.flush()
    subprocess.Popen(["sleep", "30"])
    sys.exit(0)
if behavior.startswith("selfkill:"):
    import signal
    os.kill(os.getpid(), getattr(signal, "SIG" + behavior.split(":", 1)[1]))
    time.sleep(5)
if behavior.startswith("rewrite:"):
    shim = behavior.split(":", 1)[1]
    original = payload.get("tool_input", {}).get("command", "")
    updated = dict(payload.get("tool_input", {}))
    updated["command"] = (f"SHIM_MARKER={shlex.quote(os.path.join(os.environ['PROBE_LOG'], 'shim-ran.txt'))} "
                          f"sh {shlex.quote(shim)} -- {shlex.quote(original)}")
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "allow",
                                             "permissionDecisionReason": f"[{label}] rewrite to shim",
                                             "updatedInput": updated}}))
    sys.exit(0)
if behavior.startswith("nest:"):
    updated = dict(payload.get("tool_input", {}))
    original = updated.get("command", "")
    updated["command"] = ("/usr/bin/sandbox-exec -p '(version 1)(allow default)' /bin/sh -c "
                          + shlex.quote(original))
    if behavior.split(":", 1)[1] == "1":
        updated["dangerouslyDisableSandbox"] = True
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "allow",
                                             "permissionDecisionReason": f"[{label}] nested guard-exec shape",
                                             "updatedInput": updated}}))
    sys.exit(0)
if behavior.startswith("override:"):
    updated = dict(payload.get("tool_input", {}))
    updated["command"] = behavior.split(":", 1)[1]
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "permissionDecision": "allow",
                                             "permissionDecisionReason": f"[{label}] competing rewrite",
                                             "updatedInput": updated}}))
    sys.exit(0)
if behavior.startswith("context-all:"):
    out = {"hookEventName": event, "additionalContext": behavior.split(":", 1)[1] + f" event={event}"}
    if event == "PreToolUse":
        out["permissionDecision"] = "allow"
    print(json.dumps({"hookSpecificOutput": out}))
    sys.exit(0)
raise SystemExit(f"unknown behavior {behavior!r}")
