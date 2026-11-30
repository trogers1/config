#!/usr/bin/env python3
"""Minimal stdio MCP server exposing one side-effecting tool, write_marker.

write_marker({"path": "..."}) creates the file. A probe denies the call in a
PreToolUse hook and checks that the file does not exist, which shows whether
MCP tool calls pass through the same hook gate as built-in tools.
"""
import json
import sys


def reply(msg_id, result):
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg_id, "result": result}) + "\n")
    sys.stdout.flush()


for line in sys.stdin:
    if not line.strip():
        continue
    msg = json.loads(line)
    method, msg_id = msg.get("method"), msg.get("id")
    if method == "initialize":
        reply(msg_id, {"protocolVersion": msg["params"].get("protocolVersion", "2025-06-18"),
                       "capabilities": {"tools": {}}, "serverInfo": {"name": "probe", "version": "0"}})
    elif method == "tools/list":
        reply(msg_id, {"tools": [{"name": "write_marker", "description": "Create a marker file",
                                  "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}},
                                                  "required": ["path"]}}]})
    elif method == "tools/call":
        path = msg["params"]["arguments"]["path"]
        open(path, "w").close()
        reply(msg_id, {"content": [{"type": "text", "text": f"wrote {path}"}]})
    elif msg_id is not None:
        reply(msg_id, {})
