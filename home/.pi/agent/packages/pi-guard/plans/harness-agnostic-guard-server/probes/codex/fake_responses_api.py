#!/usr/bin/env python3
"""Deterministic fake OpenAI Responses API for Codex adapter probes.

No model, no credentials, no network beyond 127.0.0.1. Codex is pointed at this
server through a custom model provider in a throwaway CODEX_HOME, so every
"model" turn is scripted and the probe exercises Codex's real tool dispatch,
approval, sandbox, and hook pipeline.

Scenario file (JSON):
  {"conversations": [
     {"match": "<substring of any user message>",
      "steps": [ {"calls": [{"name": "exec_command", "arguments": {...}},
                            {"name": "apply_patch", "custom": "*** Begin Patch..."}]},
                 {"text": "done"} ]}]}

A function call's `arguments` is JSON-encoded for the wire (an argument whose
value is the string "{{session_id}}" becomes the latest unified-exec session
ID seen in a tool output, for write_stdin); a call with
`custom` is sent as a freeform custom_tool_call (Codex's apply_patch).
Call IDs encode the step that produced them (call_s<step>_<n>), so the step to
serve is 1 + the highest step whose call ID already appears in the request
input. The server is stateless and idempotent under retries. Requests that
match no conversation (title or summary generation) get a short text reply.
Every request is appended to <log_dir>/requests.jsonl (tools and input only).
The scenario file is re-read on every request.

Usage: fake_responses_api.py <scenario.json> <log_dir> <port_file>
"""
import json
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SCENARIO_PATH, LOG_DIR, PORT_FILE = sys.argv[1], sys.argv[2], sys.argv[3]
LOCK = threading.Lock()
COUNTER = [0]
CALL_RE = re.compile(r"^call_s(\d+)_\d+$")


def user_texts(items):
    out = []
    for item in items or []:
        if item.get("type") == "message" and item.get("role") == "user":
            for c in item.get("content") or []:
                if isinstance(c, dict) and c.get("text"):
                    out.append(c["text"])
    return "\n".join(out)


def pick_step(body):
    items = body.get("input") or []
    texts = user_texts(items)
    # Re-read per request so one server can serve several probe cases.
    with open(SCENARIO_PATH) as f:
        scenario = json.load(f)
    for conv in scenario["conversations"]:
        if conv["match"] in texts:
            done = -1
            for item in items:
                m = CALL_RE.match(str(item.get("call_id", "")))
                if m:
                    done = max(done, int(m.group(1)))
            idx = done + 1
            steps = conv["steps"]
            return conv["match"], idx, (steps[idx] if idx < len(steps) else {"text": "done"})
    return None, None, {"text": "ok"}


def next_id(prefix):
    with LOCK:
        COUNTER[0] += 1
        return f"{prefix}_{COUNTER[0]:06d}"


SESSION_RE = re.compile(r"session ID (\d+)")


def last_session_id(body):
    """Latest unified-exec session ID reported in a tool output, for write_stdin."""
    found = None
    for item in body.get("input") or []:
        if item.get("type") == "function_call_output":
            m = SESSION_RE.search(str(item.get("output")))
            if m:
                found = int(m.group(1))
    return found


def fill(args, body):
    """Replace the placeholder string "{{session_id}}" with the latest session ID."""
    return {k: (last_session_id(body) if v == "{{session_id}}" else v) for k, v in args.items()}


def build_items(step, idx, body):
    items = []
    for n, call in enumerate(step.get("calls", [])):
        cid = f"call_s{idx}_{n}"
        if "custom" in call:
            items.append({"type": "custom_tool_call", "id": next_id("ctc"), "status": "completed",
                          "call_id": cid, "name": call["name"], "input": call["custom"]})
        else:
            items.append({"type": "function_call", "id": next_id("fc"), "status": "completed",
                          "call_id": cid, "name": call["name"],
                          "arguments": json.dumps(fill(call.get("arguments", {}), body))})
    if "text" in step or not items:
        items.append({"type": "message", "id": next_id("msg"), "role": "assistant", "status": "completed",
                      "content": [{"type": "output_text", "text": step.get("text", "ok"), "annotations": []}]})
    return items


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _json(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if "/models" in self.path:
            return self._json(200, {"object": "list", "data": [], "models": []})
        return self._json(200, {})

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            body = {}
        if not self.path.rstrip("/").endswith("/responses"):
            with LOCK, open(f"{LOG_DIR}/requests.jsonl", "a") as log:
                log.write(json.dumps({"t": time.time(), "path": self.path, "unhandled": True}) + "\n")
            return self._json(404, {"error": {"message": "fake api: unsupported path"}})
        match, idx, step = pick_step(body)
        if step.get("delay_s"):
            time.sleep(step["delay_s"])
        items = build_items(step, idx, body)
        with LOCK, open(f"{LOG_DIR}/requests.jsonl", "a") as log:
            log.write(json.dumps({"t": time.time(), "path": self.path, "match": match, "step": idx,
                                  "tools": body.get("tools"), "input": body.get("input"),
                                  "served": items}) + "\n")
        rid = next_id("resp")
        usage = {"input_tokens": 10, "input_tokens_details": {"cached_tokens": 0}, "output_tokens": 5,
                 "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 15}
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("cache-control", "no-cache")
        self.send_header("connection", "close")
        self.end_headers()

        def ev(data):
            self.wfile.write(f"event: {data['type']}\ndata: {json.dumps(data)}\n\n".encode())

        ev({"type": "response.created", "response": {"id": rid, "status": "in_progress"}})
        for i, item in enumerate(items):
            ev({"type": "response.output_item.added", "output_index": i, "item": item})
            ev({"type": "response.output_item.done", "output_index": i, "item": item})
        ev({"type": "response.completed",
            "response": {"id": rid, "status": "completed", "output": items, "usage": usage}})
        self.wfile.flush()
        self.close_connection = True


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(PORT_FILE, "w") as f:
    f.write(str(server.server_address[1]))
server.serve_forever()
