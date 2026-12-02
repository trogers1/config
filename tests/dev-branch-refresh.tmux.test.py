#!/usr/bin/env python3
"""Real dev/config scheduler on private tmux servers; bounded delayed callback."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

DEV = Path(__file__).resolve().parents[1] / "tmux_and_worktrees/bin/dev"
sys.path.insert(0, str(DEV.parent / "lib"))
import dev_branch_refresh as scheduler


@unittest.skipUnless(shutil.which("tmux"), "tmux required")
class RefreshTests(unittest.TestCase):
    def test_timeout_and_signal_clean_descendants(self):
        with tempfile.TemporaryDirectory(prefix='dev-refresh-cleanup-') as temporary:
            root = Path(temporary)
            socket = root / 'tmux.sock'
            bin_dir = root / 'bin'
            bin_dir.mkdir()
            gate = root / 'gate'
            pid_file = root / 'child'
            git = bin_dir / 'git'
            git.write_text('#!' + sys.executable + '\n'
                           'import os, time\nfrom pathlib import Path\n'
                           'Path(os.environ["CHILD_FILE"]).write_text(str(os.getpid()))\n'
                           'while not Path(os.environ["GATE"]).exists(): time.sleep(0.05)\n'
                           'os.execv(os.environ["REAL_GIT"], [os.environ["REAL_GIT"], *__import__("sys").argv[1:]])\n')
            git.chmod(0o755)
            env = dict(os.environ, TMUX=f'{socket},0,0', PATH=f'{bin_dir}:{os.environ["PATH"]}',
                       XDG_STATE_HOME=str(root / 'state'), CHILD_FILE=str(pid_file),
                       GATE=str(gate), REAL_GIT=shutil.which('git'))
            env.pop('TMUX_PANE', None)

            def tmux(*, args):
                return subprocess.run(['tmux', '-S', str(socket), *args], env=env,
                                      text=True, capture_output=True, check=True, timeout=10).stdout.strip()

            subprocess.run([env['REAL_GIT'], 'init', '-qb', 'main', str(root / 'repo')], check=True)
            tmux(args=['-f', '/dev/null', 'new-session', '-d', '-s', 'managed'])
            try:
                tmux(args=['set-environment', '-t', '=managed', 'DTREE_WORKTREE_PATH', str(root / 'repo')])
                for interrupt in ('term', 'kill', 'timeout'):
                    pid_file.unlink(missing_ok=True)
                    tmux(args=['set-option', '-gu', scheduler.OPTION])
                    job = subprocess.Popen([str(DEV), '_refresh-branches', '--schedule'], env=env,
                                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    try:
                        deadline = time.monotonic() + 5
                        while not pid_file.exists() and time.monotonic() < deadline:
                            time.sleep(0.02)
                        self.assertTrue(pid_file.exists(), 'Git descendant never started')
                        child = int(pid_file.read_text())
                        if interrupt == 'term':
                            job.send_signal(signal.SIGTERM)
                        elif interrupt == 'kill':
                            group = os.getpgid(child)
                            job.kill()
                        self.assertNotEqual(job.wait(timeout=scheduler.REFRESH_TIMEOUT + 10), 0)
                        if interrupt == 'kill':
                            self.assertEqual(json.loads(tmux(args=['show-options', '-gqv', scheduler.OPTION]))['phase'], 'running')
                            # SIGKILL cannot execute cleanup. The test owns and
                            # removes that orphan group before checking recovery.
                            os.killpg(group, signal.SIGKILL)
                            gate.touch()
                            subprocess.run([str(DEV), '_refresh-branches', '--schedule'], env=env,
                                           check=True, timeout=10)
                            gate.unlink()
                        else:
                            with self.assertRaises(ProcessLookupError):
                                os.kill(child, 0)
                        self.assertEqual(json.loads(tmux(args=['show-options', '-gqv', scheduler.OPTION]))['phase'], 'queued')
                    finally:
                        if job.poll() is None:
                            job.kill()
                            job.wait(timeout=5)
            finally:
                gate.touch()
                tmux(args=['kill-server'])

    def test_timer_recovers_and_isolates_servers(self):
        with tempfile.TemporaryDirectory(prefix="dev-refresh-") as temporary:
            root = Path(temporary)
            env = dict(os.environ, XDG_STATE_HOME=str(root / "state"))
            env.pop("TMUX_PANE", None)
            servers = []

            def run(*, args, socket):
                return subprocess.run(args, env=dict(env, TMUX=f"{socket},0,0"), text=True,
                                      capture_output=True, check=True, timeout=10).stdout.strip()

            def tmux(*, args, socket):
                return run(args=["tmux", "-S", str(socket), *args], socket=socket)

            def lease(*, socket):
                return json.loads(tmux(args=["show-options", "-gqv", scheduler.OPTION], socket=socket))

            try:
                for index in range(2):
                    socket = root / f"tmux-{index}.sock"
                    repo = root / f"repo-{index}"
                    run(args=["git", "init", "-qb", f"original-{index}", str(repo)], socket=socket)
                    tmux(args=["-f", "/dev/null", "new-session", "-d", "-s", "managed"], socket=socket)
                    servers.append(socket)
                    tmux(args=["set-environment", "-t", "=managed", "DTREE_WORKTREE_PATH", str(repo)], socket=socket)
                    # Concurrent config-start equivalents must agree on one chain.
                    jobs = [subprocess.Popen([str(DEV), "_refresh-branches", "--schedule"],
                            env=dict(env, TMUX=f"{socket},0,0")) for _ in range(2)]
                    for job in jobs:
                        self.assertEqual(job.wait(timeout=10), 0)
                    before = lease(socket=socket)
                    run(args=[str(DEV), "_refresh-branches", "--schedule"], socket=socket)
                    self.assertEqual(lease(socket=socket), before)
                    run(args=["git", "-C", str(repo), "symbolic-ref", "HEAD", f"refs/heads/ADR-488-{index}"], socket=socket)
                # Exercise the real delayed command rather than invoking --tick.
                deadline = time.monotonic() + scheduler.INTERVAL + scheduler.LEASE_GRACE
                pending = set(servers)
                while pending and time.monotonic() < deadline:
                    for index, socket in enumerate(servers):
                        value = tmux(args=["show-environment", "-t", "=managed", "DTREE_BRANCH"], socket=socket)
                        if value == f"DTREE_BRANCH=ADR-488-{index}":
                            pending.discard(socket)
                    time.sleep(0.1)
                self.assertFalse(pending, "delayed callbacks did not refresh both servers")
                # An expired interrupted callback can be replaced; its obsolete
                # delayed callback must not be able to spawn another chain.
                socket = servers[0]
                old = lease(socket=socket)
                tmux(args=["set-option", "-g", scheduler.OPTION,
                           json.dumps(dict(old, expires=0))], socket=socket)
                run(args=[str(DEV), "_refresh-branches", "--schedule"], socket=socket)
                recovered = lease(socket=socket)
                self.assertNotEqual(old['token'], recovered['token'])
                run(args=[str(DEV), "_refresh-branches", "--tick", old['token']], socket=socket)
                self.assertEqual(lease(socket=socket), recovered)
            finally:
                for socket in servers:
                    tmux(args=["kill-server"], socket=socket)


if __name__ == "__main__":
    unittest.main(verbosity=2)
