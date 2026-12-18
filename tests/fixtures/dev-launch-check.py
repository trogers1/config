#!/usr/bin/env python3
"""Black-box checks of the launch state and receipts the native dev CLI leaves.

The registry is validated by the native CLI itself (dev status reads it through
the production validator), resolved through the isolated HOME's native link.
Launch manifests have no public reader, so their on-disk contract is checked
directly: a private directory under dev state's launches/ holding a private
manifest.json and the prompt.txt snapshot its sha256 names.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess

MANIFEST_KEYS = {"version", "agent", "prompt_file", "prompt_sha256", "agent_profile"}

parser = argparse.ArgumentParser(description=__doc__)
commands = parser.add_subparsers(dest="operation", required=True)
manifest = commands.add_parser("manifest")
manifest.add_argument("registry")
manifest.add_argument("checkout")
manifest.add_argument("expected")
receipts = commands.add_parser("receipts")
receipts.add_argument("file")
receipts.add_argument("expected")
receipts.add_argument("agent")
receipts.add_argument("session")
receipts.add_argument("window")
args = parser.parse_args()


def private_file(*, path: Path) -> None:
    info = path.lstat()
    assert stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid(), path
    assert stat.S_IMODE(info.st_mode) == 0o600, path


if args.operation == "manifest":
    state = Path(os.environ["XDG_STATE_HOME"]) / "dev"
    registry = Path(args.registry)
    assert registry == state / "sessions.json", registry
    native = Path(os.environ["HOME"]) / ".local/opt/dev/bin/dev"
    subprocess.run([native, "status", "--json"], check=True, stdout=subprocess.DEVNULL)
    data = json.loads(registry.read_text(encoding="utf-8"))
    record = data["sessions"][args.checkout]
    path = Path(record["launch_manifest"])
    assert path.is_absolute() and path.name == "manifest.json", path
    assert path.parent.parent == (state / "launches").resolve(), path
    assert path.resolve() == path, path
    private_file(path=path)
    directory = path.parent.lstat()
    assert stat.S_ISDIR(directory.st_mode) and directory.st_uid == os.getuid(), path.parent
    assert stat.S_IMODE(directory.st_mode) == 0o700, path.parent
    loaded = json.loads(path.read_text(encoding="utf-8"))
    assert set(loaded) == MANIFEST_KEYS, loaded
    assert loaded["version"] == 1, loaded
    assert loaded["agent"] == record["agent"], loaded
    assert loaded["prompt_file"] == "prompt.txt", loaded
    prompt_path = path.parent / loaded["prompt_file"]
    private_file(path=prompt_path)
    snapshot = prompt_path.read_bytes()
    assert hashlib.sha256(snapshot).hexdigest() == loaded["prompt_sha256"], loaded
    assert snapshot.decode("utf-8") == Path(args.expected).read_text(encoding="utf-8")
    print(path)
else:
    records = [json.loads(line) for line in Path(args.file).read_text(encoding="utf-8").splitlines()]
    matching = [record for record in records if record["session"] == args.session]
    assert len(matching) == 1, matching
    record = matching[0]
    assert record["agent"] == args.agent, record
    assert record["window"] == args.window, record
    assert record["prompt"] == Path(args.expected).read_text(encoding="utf-8"), record
    if args.agent == "pi":
        assert len(record["argv"]) == 1 and record["argv"][0].startswith("@"), record
        assert Path(record["argv"][0][1:]).is_file(), record
    else:
        assert record["argv"] == ["--", record["prompt"]], record
