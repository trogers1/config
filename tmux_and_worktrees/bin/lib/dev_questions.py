#!/usr/bin/env python3
"""Bridge visible Pi question dialogs to the dev picker and tmux status bar."""
import os
import re
import subprocess
import sys


QUESTION_OPTION = '@dev-question-pid'


def waiting_sessions(*, socket=None):
    tmux = ['tmux', '-S', socket] if socket else ['tmux']
    # Count only managed sessions and live panes, once per session even when
    # several panes have questions. No checkout scans or question text.
    filter_format = f'#{{&&:#{{{QUESTION_OPTION}}},#{{&&:#{{DTREE_WORKTREE_PATH}},#{{!=:#{{pane_dead}},1}}}}}}'
    try:
        result = subprocess.run(
            [*tmux, 'list-panes', '-a', '-f', filter_format,
             '-F', f'#{{{QUESTION_OPTION}}}\t#{{session_name}}'],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )
    except FileNotFoundError:
        return set()
    if result.returncode:
        return set()  # Outside tmux, the server may not be running at all.
    sessions = set()
    for row in result.stdout.splitlines():
        pid, session = row.split('\t', 1)
        if not re.fullmatch(r'[1-9][0-9]*', pid):
            raise ValueError(f'invalid pending question PID: {pid!r}')
        try:
            os.kill(int(pid), 0)  # Ignore stale markers after a hard exit.
        except ProcessLookupError:
            continue
        sessions.add(session)
    return sessions


def mark_question(*, action, pid):
    pane = os.environ.get('TMUX_PANE', '')
    if not os.environ.get('TMUX') or not re.fullmatch(r'%[0-9]+', pane):
        raise ValueError('a question marker requires a tmux pane')
    if not re.fullmatch(r'[1-9][0-9]*', pid):
        raise ValueError('a question marker requires a positive PID')
    if action == 'start':
        args = ['set-option', '-p', '-t', pane, QUESTION_OPTION, pid]
    elif action == 'end':
        args = ['if-shell', '-F', '-t', pane, f'#{{==:#{{{QUESTION_OPTION}}},{pid}}}',
                f'set-option -pu -t {pane} {QUESTION_OPTION}']
    else:
        raise ValueError(f'unknown question marker action: {action}')
    subprocess.run(['tmux', *args], check=True)


if __name__ == '__main__':
    try:
        args = sys.argv[1:]
        if len(args) != 2:
            raise ValueError('expected status <socket> or start/end <pid>')
        action, value = args
        if action == 'status':
            count = len(waiting_sessions(socket=value))
            if count:
                print(f'? {count} |')
        else:
            mark_question(action=action, pid=value)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f'dev question state: {error}')
