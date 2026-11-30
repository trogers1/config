#!/usr/bin/env python3
"""Deterministic fake Anthropic Messages API for Claude Code adapter probes.

No model, no credentials, no network beyond 127.0.0.1. Claude Code is pointed at
this server with ANTHROPIC_BASE_URL and a dummy ANTHROPIC_API_KEY, so every
"model" turn is scripted and the probe exercises Claude Code's real tool
dispatch, permission, and hook pipeline.

Scenario file (JSON):
  {"conversations": [
     {"match": "<substring of the conversation's first user message>",
      "steps": [ {"tool_uses": [{"name": "Bash", "input": {...}}, ...]},
                 {"text": "done"} ]}]}

The step served is the number of assistant messages already in the request, so
the server is stateless and idempotent under retries. Requests that match no
conversation (title generation, classifiers, etc.) get a short text reply.
Every request is appended to <log_dir>/requests.jsonl for later inspection
(for example, to see where hook additionalContext was placed).

Usage: fake_api.py <scenario.json> <log_dir> <port_file>
Writes the bound port to <port_file> once listening.
"""
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SCENARIO_PATH, LOG_DIR, PORT_FILE = sys.argv[1], sys.argv[2], sys.argv[3]
with open(SCENARIO_PATH) as f:
    SCENARIO = json.load(f)
LOCK = threading.Lock()
COUNTER = [0]


def text_of(content):
    if isinstance(content, str):
        return content
    out = []
    for block in content or []:
        if block.get("type") == "text":
            out.append(block.get("text", ""))
        elif block.get("type") == "tool_result":
            out.append(text_of(block.get("content")))
    return "\n".join(out)


def first_user_text(messages):
    for m in messages:
        if m.get("role") == "user":
            return text_of(m.get("content"))
    return ""


def pick_step(body):
    messages = body.get("messages", [])
    first = first_user_text(messages)
    for conv in SCENARIO["conversations"]:
        if conv["match"] in first:
            idx = sum(1 for m in messages if m.get("role") == "assistant")
            steps = conv["steps"]
            return conv["match"], idx, (steps[idx] if idx < len(steps) else {"text": "done"})
    return None, None, {"text": "ok"}


def next_id(prefix):
    with LOCK:
        COUNTER[0] += 1
        return f"{prefix}_{COUNTER[0]:06d}"


def build_blocks(step):
    blocks = []
    if "text" in step:
        blocks.append({"type": "text", "text": step["text"]})
    for tu in step.get("tool_uses", []):
        blocks.append({"type": "tool_use", "id": next_id("toolu_fake"), "name": tu["name"], "input": tu["input"]})
    return blocks, ("tool_use" if step.get("tool_uses") else "end_turn")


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
        if self.path.startswith("/v1/models"):
            return self._json(200, {"data": [{"id": "claude-sonnet-4-5", "type": "model", "display_name": "fake"}], "has_more": False})
        return self._json(200, {})

    def do_HEAD(self):
        self.send_response(200)
        self.send_header("content-length", "0")
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            body = {}
        if "count_tokens" in self.path:
            return self._json(200, {"input_tokens": 10})
        if not self.path.startswith("/v1/messages"):
            return self._json(200, {})
        match, idx, step = pick_step(body)
        if step.get("delay_s"):
            time.sleep(step["delay_s"])
        blocks, stop = build_blocks(step)
        with LOCK, open(f"{LOG_DIR}/requests.jsonl", "a") as log:
            log.write(json.dumps({"t": time.time(), "path": self.path, "match": match, "step": idx,
                                  "n_tools": len(body.get("tools", [])),
                                  "tool_names": [t.get("name") for t in body.get("tools", [])],
                                  "system": body.get("system"), "messages": body.get("messages"),
                                  "served": blocks}) + "\n")
        msg_id = next_id("msg_fake")
        model = body.get("model", "claude-sonnet-4-5")
        usage = {"input_tokens": 10, "output_tokens": 5, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
        if not body.get("stream"):
            return self._json(200, {"id": msg_id, "type": "message", "role": "assistant", "model": model,
                                    "content": blocks, "stop_reason": stop, "stop_sequence": None, "usage": usage})
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("cache-control", "no-cache")
        self.send_header("connection", "close")
        self.end_headers()

        def ev(name, data):
            self.wfile.write(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode())

        ev("message_start", {"type": "message_start", "message": {"id": msg_id, "type": "message", "role": "assistant",
                              "model": model, "content": [], "stop_reason": None, "stop_sequence": None, "usage": usage}})
        for i, b in enumerate(blocks):
            if b["type"] == "text":
                ev("content_block_start", {"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}})
                ev("content_block_delta", {"type": "content_block_delta", "index": i, "delta": {"type": "text_delta", "text": b["text"]}})
            else:
                ev("content_block_start", {"type": "content_block_start", "index": i,
                                           "content_block": {"type": "tool_use", "id": b["id"], "name": b["name"], "input": {}}})
                ev("content_block_delta", {"type": "content_block_delta", "index": i,
                                           "delta": {"type": "input_json_delta", "partial_json": json.dumps(b["input"])}})
            ev("content_block_stop", {"type": "content_block_stop", "index": i})
        ev("message_delta", {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 5}})
        ev("message_stop", {"type": "message_stop"})
        self.wfile.flush()
        self.close_connection = True


class Server(ThreadingHTTPServer):
    def server_bind(self):
        # Skip HTTPServer's socket.getfqdn(), which can take seconds on macOS.
        import socketserver
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = "127.0.0.1", self.server_address[1]


server = Server(("127.0.0.1", 0), Handler)
with open(PORT_FILE, "w") as f:
    f.write(str(server.server_address[1]))
server.serve_forever()
