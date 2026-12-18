#!/usr/bin/env python3
"""Bounded, isolated PTY integration test: real tmux, dev, and fzf popups.

Never connects to the default/live tmux socket or reads a real terminal.
Run: python3 tests/dev-bindings.tmux.test.py
"""
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time
import unittest

REPO = Path(__file__).resolve().parents[1]


class DevBindingTests(unittest.TestCase):
    def test_real_popup_prefixes_and_chooser(self):
        tmux = shutil.which("tmux")
        self.assertIsNotNone(tmux, "tmux is required")
        self.assertIsNotNone(shutil.which("fzf"), "real fzf is required")
        with tempfile.TemporaryDirectory(prefix="dev-bindings-") as temporary:
            root = Path(temporary).resolve()
            checkout = root / "project with 'quotes'"
            checkout.mkdir()
            home = root / "home"
            home.mkdir()
            bin_dir = root / "bin"
            bin_dir.mkdir()
            dev = bin_dir / "dev"
            dev.write_text('#!/bin/sh\nif [ "$1" = switch ]; then printf "%s\\n" "$PWD" "$TMUX_PANE" >> "$BINDING_LOG"; fi\n'
                           f'exec {shlex.quote(str(REPO / "tmux_and_worktrees/bin/dev"))} "$@"\n')
            dev.chmod(0o755)
            env = dict(os.environ)
            for key in ("TMUX", "TMUX_PANE", "DEV_LIFECYCLE_LOCK_FD", "DEV_INITIALIZER_PID",
                        "FZF_DEFAULT_OPTS", "FZF_DEFAULT_OPTS_FILE", "FZF_DEFAULT_COMMAND"):
                env.pop(key, None)
            env.update(HOME=str(home), XDG_STATE_HOME=str(root / "state"),
                       PATH=f"{bin_dir}:{env['PATH']}", TERM="xterm-256color", SHELL="/bin/sh",
                       BINDING_LOG=str(root / "bindings.log"))
            base = [tmux, "-S", str(root / "tmux.sock")]
            client = None
            other_client = None
            other_master, other_slave = pty.openpty()
            fcntl.ioctl(other_slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
            master, slave = pty.openpty()
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
            os.set_blocking(master, False)
            output = bytearray()

            def command(*, args):
                return subprocess.run([*base, *args], env=env, capture_output=True,
                                      text=True, check=True, timeout=3).stdout.strip()

            def drain():
                while select.select([master], [], [], 0)[0]:
                    try:
                        data = os.read(master, 65536)
                    except BlockingIOError:
                        break
                    if not data:
                        break
                    output.extend(data)
                    # Answer the cursor-position query as a real terminal does.
                    if b"\x1b[6n" in data:
                        os.write(master, b"\x1b[1;1R")

            def wait_for(*, predicate, reason):
                deadline = time.monotonic() + 4
                while True:
                    drain()
                    if predicate():
                        return
                    self.assertIsNone(client.poll(), "isolated tmux client exited")
                    self.assertLess(time.monotonic(), deadline, f"{reason}; isolated PTY tail: {bytes(output[-2500:])!r}")
                    time.sleep(0.02)

            def shown(*, text):
                # tmux may encode a run of unchanged spaces as cursor motion.
                rendered = re.sub(rb'\x1b\[([0-9]*)C', lambda match: b' ' * int(match[1] or b'1'), output)
                rendered = re.sub(rb'\x1b(?:\[[0-9;]*m|\(B)', b'', rendered)
                return text in rendered

            def key_table():
                return command(args=["display-message", "-c", os.ttyname(slave), "-p", "#{client_key_table}"])

            def open_picker(*, prefix):
                output.clear()
                os.write(master, prefix)
                wait_for(predicate=lambda: key_table() == "prefix", reason=f"{prefix!r} not decoded as prefix")
                # A prefix by itself must only enter the prefix table, not launch fzf.
                time.sleep(0.15)
                drain()
                self.assertNotIn(b"Esc: cancel", output, "prefix alone opened picker")
                self.assertEqual(key_table(), "prefix")
                os.write(master, b"w")
                wait_for(predicate=lambda: b"Esc: cancel" in output and b"open  bindings" in output, reason=f"{prefix!r} + w did not open real popup")
                self.assertEqual(key_table(), "root")
                self.assertIn(b"bindings", output, "popup did not show tagged session inventory")
                # Allow fzf's terminal initialization to finish before cancelling.
                time.sleep(0.4)
                drain()
                os.write(master, b"\x1b")
                # A subsequent prefix reaching tmux proves the real popup closed.
                time.sleep(1.1)
                os.write(master, b"\x02")
                wait_for(predicate=lambda: key_table() == "prefix", reason="popup did not close on Escape")
                os.write(master, b"\x1b")
                wait_for(predicate=lambda: key_table() == "root", reason="prefix table did not reset")

            try:
                command(args=["-f", "/dev/null", "new-session", "-d", "-s", "bindings", "-c", str(checkout)])
                command(args=["source-file", str(REPO / "tmux_and_worktrees/tmux-worktree.conf")])
                command(args=["set-option", "-g", "escape-time", "10"])
                command(args=["set-option", "-g", "extended-keys", "on"])
                command(args=["set-option", "-g", "extended-keys-format", "csi-u"])
                command(args=["set-environment", "-t", "bindings", "DTREE_WORKTREE_PATH", str(checkout)])
                # Session environments can retain an obsolete pane from a previous shell.
                command(args=["set-environment", "-t", "bindings", "TMUX_PANE", "%9999"])
                pane = command(args=["display-message", "-p", "-t", "bindings:", "#{pane_id}"])
                client = subprocess.Popen([*base, "attach-session", "-t", "bindings"], env=env,
                                          stdin=slave, stdout=slave, stderr=slave)
                wait_for(predicate=lambda: command(args=["list-clients", "-F", "#{client_session}"]) == "bindings",
                         reason="test client did not attach")
                command(args=["new-session", "-d", "-s", "decoy", "-c", str(home)])
                other_client = subprocess.Popen([*base, "attach-session", "-t", "decoy"], env=env,
                                                stdin=other_slave, stdout=other_slave, stderr=other_slave)
                wait_for(predicate=lambda: len(command(args=["list-clients"]).splitlines()) == 2,
                         reason="decoy client did not attach")
                for prefix in (b"\x02", b"\x1b ", b"\x1b[32;3u", b"\x1b[98;5u"):
                    open_picker(prefix=prefix)
                output.clear()
                os.write(master, b"\x02s")
                wait_for(predicate=lambda: command(args=["display-message", "-p", "#{pane_in_mode}"]) == "1",
                         reason="native session chooser did not open")
                self.assertNotIn(b"Esc: cancel", output)
                os.write(master, b"\x1b")
                wait_for(predicate=lambda: command(args=["display-message", "-p", "#{pane_in_mode}"]) == "0",
                         reason="native chooser did not close")
                self.assertEqual(key_table(), "root")
                command(args=["has-session", "-t", "=bindings"])
                self.assertFalse((root / "state/dev/sessions.json").exists())
                self.assertEqual((root / "bindings.log").read_text().splitlines(),
                                 [str(checkout), pane] * 4)
                # Hold the real lifecycle lock so progress stays on screen until
                # the actual close completes. Keep a second tmux client as a decoy.
                target = root / 'other-project'
                target.mkdir()
                command(args=['new-session', '-d', '-s', 'to-close', '-c', str(target)])
                command(args=['set-environment', '-t', 'to-close', 'DTREE_WORKTREE_PATH', str(target)])
                command(args=['set-option', '-g', 'status-interval', '1'])
                target_pane = command(args=['display-message', '-p', '-t', 'to-close:', '#{pane_id}'])

                target_env = {**env, 'TMUX': f'{base[-1]},0,0', 'TMUX_PANE': target_pane}
                (home / '.claude').symlink_to(REPO / 'home/.claude', target_is_directory=True)
                claude_hooks = json.loads((home / '.claude/settings.json').read_text())['hooks']

                def claude_event(*, event, worker=None):
                    # Use the configured hook without sending a real prompt to
                    # a provider. The test process stands in for the Claude PID.
                    hooks = (hook for group in claude_hooks[event] for hook in group['hooks'])
                    hook = next(hook for hook in hooks if '/dev-working.sh' in hook['command'])
                    payload = {'agent_id': worker} if worker is not None else {}
                    subprocess.run(['bash', '-c', hook['command']], env=target_env,
                                   input=json.dumps(payload), text=True, check=True, timeout=3)

                def question(*, action):
                    subprocess.run([str(dev), '_question', action, str(os.getpid())],
                                   env=target_env, check=True, timeout=3)

                claude_event(event='UserPromptSubmit')
                question(action='start')
                output.clear()
                wait_for(predicate=lambda: shown(text=b'? 1 |'), reason='status did not count the waiting session')
                command(args=['set-option', '-gu', 'status-interval'])
                output.clear()
                os.write(master, b'\x02w')
                wait_for(predicate=lambda: b'to-close' in output and b'Ctrl+X: actions' in output,
                         reason='managed close target did not appear')
                wait_for(predicate=lambda: b'2/2' in output and shown(text=b'? open  to-close'),
                         reason='picker did not show the waiting session')
                question(action='end')
                output.clear()
                os.write(master, b'\x12')
                wait_for(predicate=lambda: shown(text='● open  to-close'.encode()) and b'2/2' in output,
                         reason='picker did not return to working after the question cleared')
                claude_event(event='SubagentStart', worker='first')
                claude_event(event='SubagentStart', worker='second')
                claude_event(event='Stop')
                claude_event(event='SubagentStop', worker='first')
                output.clear()
                os.write(master, b'\x12')
                wait_for(predicate=lambda: shown(text='● open  to-close'.encode()) and b'2/2' in output,
                         reason='picker lost the remaining Claude subagent after the parent stopped')
                claude_event(event='SubagentStop', worker='second')
                output.clear()
                os.write(master, b'\x12')
                wait_for(predicate=lambda: shown(text=b'open  bindings') and b'2/2' in output,
                         reason='picker did not return to normal after the last subagent stopped')
                os.write(master, b'to-close')
                wait_for(predicate=lambda: b'1/2' in output, reason='close target was not filtered')
                pin_lock = root / 'state/dev/picker-pins.lock'
                pin_lock.parent.mkdir(parents=True, exist_ok=True)
                with pin_lock.open('a') as handle:
                    fcntl.flock(handle, fcntl.LOCK_EX)
                    output.clear()
                    os.write(master, b'\x10')
                    wait_for(predicate=lambda: shown(text=b'Updating pin'),
                             reason='pin did not show progress in the open picker')
                    self.assertNotIn('★'.encode(), output)
                wait_for(predicate=lambda: '★'.encode() in output,
                         reason='pin or retained query was not visible')
                output.clear()
                os.write(master, b'\x14')  # Ctrl+T shows only pinned rows in the current scope.
                wait_for(predicate=lambda: b'OPEN PINS>' in output and b'1/1' in output,
                         reason='pinned-only OPEN view did not show the pin')
                os.write(master, b'\x1b')
                time.sleep(0.4)
                output.clear()
                os.write(master, b'\x02w')
                wait_for(predicate=lambda: '★'.encode() in output and b'2/2' in output,
                         reason='pin did not persist in a new picker with an empty query')
                output.clear()
                os.write(master, b'\x18')  # The pin must be selected ahead of the older session.
                wait_for(predicate=lambda: b'Actions>' in output and shown(text=b'Close session(s)'),
                         reason='close action menu did not open')
                lock = root / 'state/dev/lifecycle.lock'
                lock.parent.mkdir(parents=True, exist_ok=True)
                with lock.open('a') as handle:
                    fcntl.flock(handle, fcntl.LOCK_EX)
                    output.clear()
                    os.write(master, b'\x1b[B\r')
                    wait_for(predicate=lambda: b'Closing sessions' in output and b'\xe2\xa0' in output,
                             reason='close did not go straight to progress while blocked on the lock')
                    self.assertNotIn(b'Confirm>', output)
                    command(args=['has-session', '-t', '=to-close'])
                    self.assertNotIn(b'Ctrl+X: actions', output)
                output.clear()
                wait_for(predicate=lambda: b'Ctrl+X: actions' in output and b'1/1' in output,
                         reason='picker did not refresh after closing the pinned default selection')
                self.assertEqual(command(args=['list-sessions', '-F', '#S']).splitlines(), ['bindings', 'decoy'])
                self.assertTrue(target.is_dir())
                os.write(master, b'\x1b')
                time.sleep(0.4)
                os.write(master, b'\x02')
                wait_for(predicate=lambda: key_table() == 'prefix', reason='refreshed picker did not close')
                os.write(master, b'\x1b')
                wait_for(predicate=lambda: key_table() == 'root', reason='prefix table did not reset')
                # Remove an available worktree from ALL using real Git and fzf.
                git = shutil.which('git')
                worktree = root / 'remove-topic'
                for args in (['init', '-b', 'main'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
                              'commit', '--allow-empty', '-m', 'initial'],
                             ['worktree', 'add', '-b', 'remove-topic', str(worktree)]):
                    subprocess.run([git, '-C', str(checkout), *args], env=env, capture_output=True,
                                   check=True, timeout=5)
                output.clear()
                os.write(master, b'\x02w')
                wait_for(predicate=lambda: b'1/1' in output, reason='picker did not reopen for removal')
                os.write(master, b'remove-topic')
                wait_for(predicate=lambda: b'0/1' in output, reason='removal query did not reach the picker')
                os.write(master, b'\x01')
                wait_for(predicate=lambda: b'1/2' in output and b'ALL sessions/worktrees' in output,
                         reason='ALL did not show the linked worktree')
                output.clear()
                os.write(master, b'\x10')
                wait_for(predicate=lambda: '★'.encode() in output and b'1/2' in output,
                         reason='available checkout could not be pinned in ALL')
                output.clear()
                os.write(master, b'\x14')
                wait_for(predicate=lambda: b'ALL PINS>' in output and b'1/1' in output,
                         reason='ALL PINS did not show the available checkout')
                output.clear()
                os.write(master, b'\x10')
                wait_for(predicate=lambda: b'ALL PINS>' in output and b'0/0' in output,
                         reason='unpinning did not remove the checkout from ALL PINS')
                output.clear()
                os.write(master, b'\x10\x14')  # Pin on an empty list should not exit.
                wait_for(predicate=lambda: b'1/2' in output and b'ALL sessions/worktrees' in output,
                         reason='leaving ALL PINS did not restore the unpinned checkout match')

                def confirm_removal():
                    output.clear()
                    os.write(master, b'\x18')
                    wait_for(predicate=lambda: b'Actions>' in output and shown(text=b'Remove worktree'),
                             reason='remove action menu did not open')
                    output.clear()
                    os.write(master, b'\x1b[B\r')
                    wait_for(predicate=lambda: b'Confirm>' in output and shown(text=b'Current branch: remove-topic') and b'2/2' in output,
                             reason='remove confirmation did not show the branch')
                    output.clear()
                    os.write(master, b'\x1b[B\r')

                dirty = worktree / 'unsaved.txt'
                dirty.write_text('keep me')
                confirm_removal()
                wait_for(predicate=lambda: b'Result>' in output and shown(text=b'Worktree is dirty'),
                         reason='dirty refusal was not visible in the result popup')
                self.assertEqual(dirty.read_text(), 'keep me')
                dirty.unlink()
                output.clear()
                os.write(master, b'\r')
                wait_for(predicate=lambda: b'ALL sessions/worktrees' in output and b'1/2' in output,
                         reason='ALL did not refresh after removal was refused')
                confirm_removal()
                wait_for(predicate=lambda: b'ALL sessions/worktrees' in output and b'0/1' in output,
                         reason='ALL did not refresh and retain its query after removal')
                self.assertFalse(worktree.exists())
                branch = subprocess.check_output([git, '-C', str(checkout), 'branch', '--list', 'remove-topic'],
                                                 env=env, timeout=3)
                self.assertEqual(branch, b'')
                os.write(master, b'\x1b')
                time.sleep(0.4)
                # Rename the attached session from its Actions menu. The name
                # prompt starts from the current name. This lives in the
                # existing scenario because it needs the same attached client
                # and key bindings, which take most of a scenario's runtime.
                # Rename rules themselves are covered by dev-rename.tmux.test.sh.
                output.clear()
                os.write(master, b'\x02w')
                wait_for(predicate=lambda: shown(text=b'open  bindings') and b'1/1' in output,
                         reason='picker did not reopen for rename')
                output.clear()
                os.write(master, b'\x18')
                wait_for(predicate=lambda: b'Actions>' in output and shown(text='Rename session…'.encode()),
                         reason='rename action menu did not open')
                output.clear()
                os.write(master, b'\x1b[B\x1b[B\r')
                wait_for(predicate=lambda: shown(text=b'New name> bindings') and shown(text=b'Rename bindings.'),
                         reason='rename prompt did not start from the current name')
                output.clear()
                os.write(master, b'\x15renamed\r')
                wait_for(predicate=lambda: shown(text=b'open  renamed') and b'1/1' in output,
                         reason='picker did not refresh with the new name')
                self.assertEqual(command(args=['list-sessions', '-F', '#S']).splitlines(), ['decoy', 'renamed'])
                self.assertEqual(command(args=['display-message', '-c', os.ttyname(slave), '-p', '#{client_session}']),
                                 'renamed')
                os.write(master, b'\x1b')
                time.sleep(0.4)
                # Failure must be visible on the initiating client, not swallowed
                # by the background job. Normal cases above always used real dev/fzf.
                dev.write_text('#!/bin/sh\necho "test picker startup failure" >&2\nexit 47\n')
                output.clear()
                os.write(master, b"\x02w")
                wait_for(predicate=lambda: b"dev switch failed" in output,
                         reason="background picker failure was not visible")
                self.assertEqual(key_table(), "root")
            finally:
                subprocess.run([*base, "kill-server"], env=env, capture_output=True, timeout=3)
                if client is not None:
                    try:
                        client.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        client.kill()
                        client.wait(timeout=2)
                if other_client is not None:
                    other_client.wait(timeout=3)
                os.close(other_master)
                os.close(other_slave)
                os.close(master)
                os.close(slave)


if __name__ == "__main__":
    signal.alarm(45)
    unittest.main(verbosity=2)
