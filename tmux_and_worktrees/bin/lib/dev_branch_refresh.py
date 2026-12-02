#!/usr/bin/env python3
"""Schedule one recoverable, server-scoped refresh chain using tmux timers."""
import hashlib
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import time
import uuid

from dev_registry import locked

OPTION = "@dev-branch-refresh"
DEV = Path(__file__).resolve().parents[1] / "dev"
INTERVAL = 60
REFRESH_TIMEOUT = 45
LEASE_GRACE = 10


def tmux(*, args):
    return subprocess.run(["tmux", *args], check=True, text=True,
                          stdout=subprocess.PIPE, timeout=10).stdout.strip()


def stop_group(*, process):
    # The shell may have exited while a command-substitution child is blocked.
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(process.pid, sig)
        except ProcessLookupError:
            break
    process.wait(timeout=5)


def refresh():
    with subprocess.Popen([str(DEV), "_refresh-branches"], start_new_session=True) as process:
        try:
            if process.wait(timeout=REFRESH_TIMEOUT):
                raise RuntimeError("dev branch refresh failed")
        finally:
            stop_group(process=process)


def interrupted(*, signum):
    raise InterruptedError(f"Branch refresh interrupted by signal {signum}")


def main():
    args = sys.argv[1:]
    if args != ["--schedule"] and not (len(args) == 2 and args[0] == "--tick"):
        raise ValueError("Expected --schedule or --tick TOKEN")
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda signum, frame: interrupted(signum=signum))
    socket = tmux(args=["display-message", "-p", "#{socket_path}"])
    key = hashlib.sha256(socket.encode()).hexdigest()
    with locked(name=f"branch-refresh-{key}.lock"):
        value = tmux(args=["show-options", "-gqv", OPTION])
        current = json.loads(value) if value else None
        if current is not None and (not isinstance(current, dict) or
                                    set(current) != {"phase", "token", "expires"} or
                                    current["phase"] not in ("queued", "running") or
                                    not isinstance(current["token"], str) or
                                    not isinstance(current["expires"], (int, float))):
            raise ValueError("Invalid tmux branch refresh lease")
        if (args[0] == "--schedule" and current and current["phase"] == "queued"
                and current["expires"] > time.time()):
            return
        if args[0] == "--tick" and (not current or current["token"] != args[1]):
            return
        # The flock stays held for the whole run. A running marker observed
        # AFTER acquiring it therefore belongs to an interrupted owner, never a
        # live worker. This avoids PID identity/reuse checks entirely.
        token = uuid.uuid4().hex
        tmux(args=["set-option", "-g", OPTION, json.dumps({
            "phase": "running", "token": token, "expires": time.time() + REFRESH_TIMEOUT + LEASE_GRACE})])
        try:
            refresh()
        finally:
            token = uuid.uuid4().hex
            command = shlex.join([sys.executable, str(Path(__file__).resolve()), "--tick", token])
            tmux(args=["set-option", "-g", OPTION, json.dumps({
                "phase": "queued", "token": token, "expires": time.time() + INTERVAL + LEASE_GRACE})])
            try:
                tmux(args=["run-shell", "-b", "-d", str(INTERVAL), command])
            except Exception:
                tmux(args=["set-option", "-gu", OPTION])
                raise


if __name__ == "__main__":
    main()
