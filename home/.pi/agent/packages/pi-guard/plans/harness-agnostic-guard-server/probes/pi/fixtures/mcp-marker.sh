#!/bin/sh
# Stdio MCP server that leaves a marker when its process starts, then serves
# the Claude Code probe server (one write_marker tool).
touch "$1"
exec /usr/bin/python3 -I "$(dirname "$0")/../../claude-code/mcp_probe_server.py"
