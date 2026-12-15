#!/usr/bin/env python3
"""Real fzf reload/transform smoke in a controlling PTY; isolated Git/tmux/state.

Run: python3 tests/dev-picker.fzf.test.py (30s suite, 10s per picker).
"""
import errno
import importlib.util
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import struct
import termios
import fcntl
import json
import time
import unittest

spec = importlib.util.spec_from_file_location('picker_tests', Path(__file__).with_name('dev-picker.test.py'))
fixtures = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixtures)


@unittest.skipUnless(shutil.which('fzf'), 'real fzf is required')
class RealFzfTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.DevPickerTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        (self.fixture.bin / 'fzf').unlink()
        (self.fixture.bin / 'fzf').symlink_to(shutil.which('fzf'))
        self.fixture.env.update(TERM='xterm-256color', SHELL='/bin/sh')

    def picker(self, *, empty_open):
        f = self.fixture
        if not empty_open:
            f.dev(args=['new', str(f.repo)])
        registry = Path(f.env['XDG_STATE_HOME']) / 'dev/sessions.json'
        before_registry = registry.read_bytes() if registry.exists() else None
        before_sessions = f.sessions()
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(f.repo)
            os.execve(str(fixtures.DEV), [str(fixtures.DEV), 'switch'], f.env)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 180, 0, 0))
        output = bytearray()
        deadline = time.monotonic() + 10

        def wait_for(*, text, since=None):
            start = len(output) if since is None else since
            while time.monotonic() < deadline:
                if text in output[start:]:
                    return
                ready, _, _ = select.select([fd], [], [], 0.1)
                if ready:
                    try:
                        data = os.read(fd, 65536)
                    except OSError as error:
                        if error.errno == errno.EIO:
                            break
                        raise
                    if not data:
                        break
                    output.extend(data)
                    if text in output[start:]:
                        return
            self.fail(f'fzf did not show {text!r}: {bytes(output)!r}')

        try:
            wait_for(text=b'show ALL')
            os.write(fd, b"'topic")  # Exact substring, not fuzzy matches in temp paths.
            marker = len(output)
            os.write(fd, b'\x01')  # Ctrl+A: OPEN -> ALL, preserving query.
            wait_for(text=b'show OPEN', since=marker)
            wait_for(text=b'1/3', since=marker)  # Reload finished, one exact match.
            marker = len(output)
            os.write(fd, b'\x01')  # ALL -> OPEN, no state mutations.
            wait_for(text=b'show ALL', since=marker)
            wait_for(text=b'0/0' if empty_open else b'0/1', since=marker)
            self.assertEqual(f.sessions(), before_sessions)
            self.assertEqual(registry.read_bytes() if registry.exists() else None, before_registry)
            marker = len(output)
            os.write(fd, b'\x01')
            wait_for(text=b'show OPEN', since=marker)
            wait_for(text=b'1/3', since=marker)
            os.write(fd, b'\r')
            while time.monotonic() < deadline:
                done, status = os.waitpid(pid, os.WNOHANG)
                if done:
                    pid = None
                    self.assertEqual(os.waitstatus_to_exitcode(status), 0, bytes(output))
                    break
                ready, _, _ = select.select([fd], [], [], 0.05)
                if ready:
                    try:
                        output.extend(os.read(fd, 65536))
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
            else:
                self.fail(f'dev switch did not exit within ten seconds: {bytes(output)!r}')
            # With no query, fzf would select the primary checkout, not topic.
            self.assertIn(str(f.worktree), [s['DTREE_WORKTREE_PATH'] for s in f.sessions().values()], bytes(output))
            self.assertEqual(f.log()[-1][0], 'attach-session')
        finally:
            os.close(fd)
            if pid:
                os.killpg(pid, signal.SIGKILL)
                os.waitpid(pid, 0)

    def test_saved_order_default_and_standard_query_ranking(self):
        started = time.monotonic()
        f = self.fixture
        projects = [f.root / name for name in ('zulu-target', 'target')]
        for project in projects:
            project.mkdir()
            (project / 'devConfig.jsonc').write_text((f.repo / 'devConfig.jsonc').read_text())
            f.dev(args=['new', str(project)])
        names = list(f.sessions())
        # Empty query selects the earliest opening (not alphabetical); a query
        # still favors fzf's stronger word-start match, not saved input order.
        for query, expected in ((b'', names[0]), (b'target', names[1])):
            pid, fd = pty.fork()
            if pid == 0:
                os.chdir(f.root)
                os.execve(str(fixtures.DEV), [str(fixtures.DEV), 'switch'], f.env)
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 180, 0, 0))
            deadline = time.monotonic() + 8
            output = bytearray()
            phase = 'initial'
            marker = 0
            try:
                while time.monotonic() < deadline:
                    done, status = os.waitpid(pid, os.WNOHANG)
                    if done:
                        pid = None
                        self.assertEqual(os.waitstatus_to_exitcode(status), 0, bytes(output))
                        break
                    if select.select([fd], [], [], 0.05)[0]:
                        try:
                            output.extend(os.read(fd, 65536))
                        except OSError as error:
                            if error.errno != errno.EIO:
                                raise
                    if phase == 'initial' and b'2/2' in output and b'show ALL' in output:
                        marker = len(output)
                        os.write(fd, query + b' !zulu' if query else b'\x10')
                        phase = 'narrow' if query else 'pinned'
                    elif phase == 'pinned' and '★'.encode() in output[marker:] and b'2/2' in output[marker:]:
                        os.write(fd, b'\r')
                        phase = 'accept'
                    elif phase == 'narrow' and b'1/2' in output[marker:]:
                        # Remove the exclusion and wait for both candidates to
                        # be ranked before accepting (Enter can beat async search).
                        marker = len(output)
                        os.write(fd, b'\x17')  # Ctrl+W deletes !zulu.
                        phase = 'rank'
                    elif phase == 'rank' and b'2/2' in output[marker:]:
                        os.write(fd, b'\r')
                        phase = 'accept'
                else:
                    self.fail(f'ordering/query picker timed out: {bytes(output)!r}')
                self.assertEqual(f.log()[-1], ['attach-session', '-t', '=' + expected])
            finally:
                os.close(fd)
                if pid:
                    os.killpg(pid, signal.SIGKILL)
                    os.waitpid(pid, 0)
        print(f'  saved-order/default + query-ranking: {time.monotonic() - started:.2f}s', flush=True)

    def test_fold_managed_sessions(self):
        f = self.fixture
        f.dev(args=['new', str(f.repo)])
        f.dev(args=['new', str(f.worktree)])
        # The fake tmux can't identify panes for dev manager, so membership is
        # written directly; the picker still validates it with the CLI's schema.
        state = Path(f.env['XDG_STATE_HOME']).resolve() / 'dev'
        (state / 'managers.json').write_text(json.dumps({'version': 1, 'managers': {str(f.repo): {
            'children': [str(f.worktree)], 'state_file': str(state / 'managers/boss/state.md')}}}))
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(f.repo)
            os.execve(str(fixtures.DEV), [str(fixtures.DEV), 'switch'], f.env)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 180, 0, 0))
        output = bytearray()
        deadline = time.monotonic() + 10

        def wait_for(*, text, since):
            while time.monotonic() < deadline:
                if text in output[since:]:
                    return
                if select.select([fd], [], [], 0.1)[0]:
                    try:
                        output.extend(os.read(fd, 65536))
                    except OSError as error:
                        if error.errno == errno.EIO:
                            break
                        raise
            self.fail(f'fzf did not show {text!r}: {bytes(output)!r}')

        try:
            wait_for(text=b'2/2', since=0)
            wait_for(text=b'fold managed sessions', since=0)
            wait_for(text='◆ open'.encode(), since=0)
            wait_for(text='└ open'.encode(), since=0)
            for header, count in ((b'show managed sessions', b'1/1'), (b'fold managed sessions', b'2/2')):
                marker = len(output)
                os.write(fd, b'\x06')  # Ctrl+F folds, then unfolds.
                wait_for(text=header, since=marker)
                wait_for(text=count, since=marker)
            os.write(fd, b'\x1b')
            while time.monotonic() < deadline:
                done, status = os.waitpid(pid, os.WNOHANG)
                if done:
                    pid = None
                    self.assertEqual(os.waitstatus_to_exitcode(status), 0, bytes(output))
                    break
                if select.select([fd], [], [], 0.05)[0]:
                    try:
                        output.extend(os.read(fd, 65536))
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
            else:
                self.fail(f'dev switch did not exit within ten seconds: {bytes(output)!r}')
        finally:
            os.close(fd)
            if pid:
                os.killpg(pid, signal.SIGKILL)
                os.waitpid(pid, 0)

    def test_empty_open_toggle_and_retained_query(self):
        self.picker(empty_open=True)

    def test_open_toggle_and_retained_query(self):
        self.picker(empty_open=False)


if __name__ == '__main__':
    signal.alarm(30)
    unittest.main(verbosity=2)
