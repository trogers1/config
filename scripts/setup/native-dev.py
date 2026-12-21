"""Select a native dev executable once, never run brew from agent hooks."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

FORMULA = 'trogers1/tap/dev'
REQUIRED = {'claude-event-v1', 'agent-health-v1', 'work-report-v1', 'board-workspace-v1'}
# SemVer: no leading zeroes in numeric release or prerelease identifiers.
NUMBER = r'(?:0|[1-9][0-9]*)'
PRE = rf'(?:{NUMBER}|[0-9]*[a-zA-Z-][a-zA-Z0-9-]*)'
SEMVER = re.compile(rf'{NUMBER}\.{NUMBER}\.{NUMBER}(?:-{PRE}(?:\.{PRE})*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?')


def probe(*, binary):
    if not binary.is_absolute() or not binary.is_file() or not os.access(binary, os.X_OK):
        raise ValueError(f'Expected an absolute executable path: {binary}')
    result = subprocess.run([binary, 'version', '--json'], check=True, timeout=10,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    data = json.loads(result.stdout.decode('utf-8'))
    if (not isinstance(data, dict) or data.get('name') != 'dev'
            or type(data.get('schema_version')) is not int or data['schema_version'] != 1
            or not isinstance(data.get('version'), str) or not SEMVER.fullmatch(data['version'])):
        raise ValueError('Invalid or unsupported dev version --json response')
    capabilities = data.get('capabilities')
    if not isinstance(capabilities, list) or not all(isinstance(item, str) for item in capabilities):
        raise ValueError('Expected a list of dev capabilities')
    missing = REQUIRED.difference(capabilities)
    if missing:
        raise ValueError(f"dev {data['version']} lacks: {', '.join(sorted(missing))}")
    print(f"Native dev {data['version']} (compatible): {binary}")


def homebrew_binary():
    if not shutil.which('brew'):
        raise ValueError('Install Homebrew (https://brew.sh) or select --dev-binary /absolute/path/to/dev')
    # Avoid upgrading a previously installed formula on a fresh config install.
    prefix = ['brew', '--prefix', '--installed', FORMULA]
    result = subprocess.run(prefix, capture_output=True, text=True)
    if result.returncode:
        subprocess.run(['brew', 'install', FORMULA], check=True,
                       env=dict(os.environ, HOMEBREW_NO_INSTALL_UPGRADE='1'))
        result = subprocess.run(prefix, stdout=subprocess.PIPE, text=True, check=True)
    return Path(result.stdout.strip()) / 'bin/dev'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('operation', choices=['install', 'status', 'verify'])
    parser.add_argument('--dry-run', action='store_true')
    source = parser.add_mutually_exclusive_group()
    source.add_argument('--dev-homebrew', action='store_true')
    source.add_argument('--dev-binary', type=Path)
    args = parser.parse_args()
    home = Path.home()
    link = home / '.local/opt/dev/bin/dev'
    for parent in link.parents:
        if parent == home:
            break
        if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
            raise ValueError(f'Unsafe native dev directory: {parent}')
    existing = link.exists() or link.is_symlink()
    if args.operation != 'install' or (existing and not args.dev_homebrew and not args.dev_binary):
        probe(binary=link)
        return
    if existing and not link.is_symlink():
        raise ValueError(f'Refusing to replace a non-symlink: {link}')
    if args.dry_run and not args.dev_binary:
        print(f'PLAN: brew install {FORMULA} if missing, validate capabilities and link {link}')
        return
    binary = args.dev_binary or homebrew_binary()
    if not binary.is_absolute():
        raise ValueError(f'Expected an absolute executable path: {binary}')
    # Resolve directory aliases when comparing targets, but keep Homebrew's opt
    # path in the installed symlink so upgrades do not pin a Cellar version.
    if binary.parent.resolve() / binary.name == link.parent.resolve() / link.name:
        raise ValueError('The native dev link cannot point to itself')
    for wrapper in (home / 'bin/dev', Path(__file__).resolve().parents[2] / 'tmux_and_worktrees/bin/dev'):
        if binary.exists() and wrapper.exists() and binary.samefile(wrapper):
            raise ValueError(f'Select a native executable, not a dispatcher: {binary}')
    probe(binary=binary)
    if args.dry_run:
        print(f'PLAN: link {link} -> {binary}')
        return
    link.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=link.parent) as temp:
        staged = Path(temp) / 'dev'
        staged.symlink_to(binary)
        if link.exists() and not link.is_symlink():
            raise ValueError(f'Refusing to replace a non-symlink: {link}')
        staged.replace(link)
    print(f'Linked {link} -> {binary}')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f'Native dev: {error}. Rebuild your local dev, use ./setup.sh --dev-homebrew, '
                         f'or upgrade an old formula with brew upgrade {FORMULA}.') from error
