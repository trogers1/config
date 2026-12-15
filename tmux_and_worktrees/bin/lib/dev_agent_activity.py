#!/usr/bin/env python3
"""Expose transient agent activity in the dev picker and tmux status bar."""
import json
import os
import re
import subprocess
import sys


ACTIVITY_OPTIONS = {
    'question': '@dev-question-pid',
    'working': '@dev-working-pid',
}
POSITIVE_PID = re.compile(r'[1-9][0-9]*')
CLAUDE_OWNER = '@dev-claude-owner-pid'
CLAUDE_WORKER_PREFIX = '@dev-claude-worker-'


def live_pid(*, pid):
    if not pid:
        return False
    if not POSITIVE_PID.fullmatch(pid):
        raise ValueError(f'invalid activity PID: {pid!r}')
    try:
        os.kill(int(pid), 0)  # Ignore stale markers after a hard exit.
    except ProcessLookupError:
        return False
    except PermissionError:
        # EPERM means the process exists: agent kernel sandboxes deny signals
        # to it. A stale marker whose PID was reused by another user's process
        # also reads as live; this only affects the activity shown.
        pass
    return True


def has_claude_workers(*, tmux, pane, owner):
    if not live_pid(pid=owner):
        return False
    result = subprocess.run([*tmux, 'show-options', '-p', '-t', pane],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    prefix = f'{CLAUDE_WORKER_PREFIX}{owner}-'
    return result.returncode == 0 and any(line.startswith(prefix) for line in result.stdout.splitlines())


def active_sessions(*, socket=None, include_working=True):
    sessions = {kind: set() for kind in ACTIVITY_OPTIONS}
    tmux = ['tmux', '-S', socket] if socket else ['tmux']
    question, working = (f'#{{{option}}}' for option in ACTIVITY_OPTIONS.values())
    owner = f'#{{{CLAUDE_OWNER}}}'
    activity = f'#{{||:{question},#{{||:{working},{owner}}}}}' if include_working else question
    # Count only managed sessions and live panes, once per state per session.
    filter_format = f'#{{&&:{activity},#{{&&:#{{DTREE_WORKTREE_PATH}},#{{!=:#{{pane_dead}},1}}}}}}'
    try:
        result = subprocess.run(
            [*tmux, 'list-panes', '-a', '-f', filter_format,
             '-F', f'{question}\t{working}\t{owner}\t#{{pane_id}}\t#{{session_name}}'],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )
    except FileNotFoundError:
        return sessions
    if result.returncode:
        return sessions  # Outside tmux, the server may not be running at all.
    for row in result.stdout.splitlines():
        question_pid, working_pid, owner_pid, pane, session = row.split('\t', 4)
        if live_pid(pid=question_pid):
            sessions['question'].add(session)
        if include_working and (live_pid(pid=working_pid) or has_claude_workers(tmux=tmux, pane=pane, owner=owner_pid)):
            sessions['working'].add(session)
    return sessions


def mark_activity(*, kind, action, pid):
    pane = os.environ.get('TMUX_PANE', '')
    if not os.environ.get('TMUX') or not re.fullmatch(r'%[0-9]+', pane):
        raise ValueError('an activity marker requires a tmux pane')
    if not POSITIVE_PID.fullmatch(pid):
        raise ValueError('an activity marker requires a positive PID')
    if kind == 'working' and action in ('worker-start', 'worker-end'):
        event = json.load(sys.stdin)
        worker = event.get('agent_id') if isinstance(event, dict) else None
        if not isinstance(worker, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', worker):
            raise ValueError('Claude worker hook requires a valid agent_id')
        option = f'{CLAUDE_WORKER_PREFIX}{pid}-{worker}'
        if action == 'worker-start':
            # Separate keys avoid read/modify/write races between parallel hooks.
            args = ['set-option', '-p', '-t', pane, CLAUDE_OWNER, pid, ';',
                    'set-option', '-p', '-t', pane, option, '1']
        else:
            args = ['set-option', '-qpu', '-t', pane, option]
        subprocess.run(['tmux', *args], check=True)
        return

    option = ACTIVITY_OPTIONS[kind]
    if action == 'start':
        args = ['set-option', '-p', '-t', pane, option, pid]
    elif action == 'end':
        args = ['if-shell', '-F', '-t', pane, f'#{{==:#{{{option}}},{pid}}}',
                f'set-option -pu -t {pane} {option}']
    else:
        raise ValueError(f'unknown activity action: {action}')
    subprocess.run(['tmux', *args], check=True)


if __name__ == '__main__':
    try:
        args = sys.argv[1:]
        if len(args) != 3 or args[0] not in ACTIVITY_OPTIONS:
            raise ValueError('expected question/working and status <socket> or start/end <pid>')
        kind, action, value = args
        if action == 'status':
            count = len(active_sessions(socket=value, include_working=kind == 'working')[kind])
            if count:
                print(f'? {count} |' if kind == 'question' else count)
        else:
            mark_activity(kind=kind, action=action, pid=value)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f'dev agent activity: {error}')
