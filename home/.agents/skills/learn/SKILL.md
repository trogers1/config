---
name: learn
description: Launch a separate retrospective for the current tracked tmux dev session. Use only when Taylor explicitly invokes this shortcut.
disable-model-invocation: true
---

If Taylor supplied a transcript path with this invocation, run `dev learn
--session-file PATH` using the shell tool; pass the path as one safely quoted
literal argument. Otherwise run `dev learn` with no arguments so it uses the
tracked conversation. Report its output, including how to open the new session.
Do not do the retrospective here, choose another transcript, or retry with
higher permissions. If the shell tool blocks the command, report why and show
Taylor the equivalent command to run from a terminal.
