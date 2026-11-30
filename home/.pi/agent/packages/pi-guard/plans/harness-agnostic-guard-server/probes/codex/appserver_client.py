#!/usr/bin/env python3
"""Drive `codex app-server --listen stdio://` with a scripted request list.

Usage: appserver_client.py <codex-bin> <requests.json> <out.jsonl> [timeout_s]

requests.json is a JSON list of {"method": ..., "params": {...}} objects sent
in order after initialize. Every string value "$threadId" is replaced by the
thread ID from the latest thread/start result. After a turn/start the client
waits for turn/completed; after thread/shellCommand it waits for the matching
command item to complete (or 10 s). Every message received is written to
out.jsonl. The child inherits this process's environment (run under env -i).
"""
import json
import subprocess
import sys
import threading
import time

codex, req_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
deadline_s = float(sys.argv[4]) if len(sys.argv) > 4 else 60
requests = json.load(open(req_path))
proc = subprocess.Popen([codex, "app-server", "--listen", "stdio://"], stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE, stderr=open(out_path + ".stderr", "w"), text=True)
messages = []
cond = threading.Condition()


def reader():
    with open(out_path, "w") as out:
        for line in proc.stdout:
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            out.write(json.dumps(msg) + "\n")
            out.flush()
            with cond:
                messages.append(msg)
                cond.notify_all()


threading.Thread(target=reader, daemon=True).start()


def send(obj):
    proc.stdin.write(json.dumps(obj) + "\n")
    proc.stdin.flush()


def wait_for(pred, timeout):
    end = time.time() + timeout
    with cond:
        while True:
            for m in messages:
                if pred(m):
                    return m
            left = end - time.time()
            if left <= 0:
                return None
            cond.wait(left)


def subst(value, thread_id):
    if isinstance(value, dict):
        return {k: subst(v, thread_id) for k, v in value.items()}
    if isinstance(value, list):
        return [subst(v, thread_id) for v in value]
    return thread_id if value == "$threadId" else value


start = time.time()
send({"id": 0, "method": "initialize", "params": {"clientInfo": {"name": "guard-probe", "version": "0"}}})
wait_for(lambda m: m.get("id") == 0, 30)
send({"method": "initialized"})
thread_id = None
for n, req in enumerate(requests, start=1):
    send({"id": n, "method": req["method"], "params": subst(req.get("params", {}), thread_id)})
    resp = wait_for(lambda m, n=n: m.get("id") == n, 30)
    if req["method"] in ("thread/start",) and resp and "result" in resp:
        thread_id = resp["result"]["thread"]["id"]
    if req["method"] == "turn/start":
        wait_for(lambda m: m.get("method") == "turn/completed", max(1, deadline_s - (time.time() - start)))
    if req["method"] == "thread/shellCommand":
        wait_for(lambda m: m.get("method") == "item/completed"
                 and (m.get("params") or {}).get("item", {}).get("type") == "commandExecution", 10)
proc.stdin.close()
try:
    proc.wait(5)
except subprocess.TimeoutExpired:
    proc.kill()
