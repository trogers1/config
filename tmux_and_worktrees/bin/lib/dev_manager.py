#!/usr/bin/env python3
"""Let one dev session manage others: membership, a state file and child status.

Managers and children are dev sessions keyed by checkout path, as in the dev
registry. Membership is coordination, not access control. This never reads
transcript contents.
"""
import argparse
import json
from pathlib import Path
import stat
import os
import subprocess
import sys

from dev_agent_activity import ACTIVITY_OPTIONS, active_sessions
from dev_launch import private_file, write_private
from dev_registry import STATE, load, locked, open_session, slug, text, tracked_session_record, write_state_json

MANAGERS = STATE / "managers.json"
MANAGER_FILES = STATE / "managers"
STATE_NAME = "state.md"
SCHEMA_VERSION = 1
IDLE, SAVED, CLOSED = "idle", "saved", "closed"
STATE_TEMPLATE = """# Manager state: {name}

Keep this current: a fresh manager starts from this file, `dev manager status`
and live sources (Jira, git), never from an earlier transcript. Record facts and
Taylor's decisions; never secret values.

## Goal

## Stages and dependencies

## Sessions
<!-- one line per child: session, ticket/branch, status, next step -->

## Waiting on Taylor
<!-- logins, approvals, infra commands, decisions -->

## Open questions
"""


def absolute(*, value, name):
    text(value=value, name=name)
    if not Path(value).is_absolute():
        raise ValueError(f"{name} must be an absolute path")
    return value


def state_root():
    if not STATE.is_absolute():
        raise ValueError("XDG_STATE_HOME must be an absolute path")
    return MANAGER_FILES.resolve()


def contained_state_file(*, value):
    path = Path(absolute(value=value, name="manager state_file"))
    if path.name != STATE_NAME or path.parent.parent != state_root() or path != path.resolve():
        raise ValueError(f"Manager state file must be {state_root()}/<name>/{STATE_NAME}, without symlinks: {path}")
    return path


def validate(*, data):
    if (not isinstance(data, dict) or set(data) != {"version", "managers"}
            or type(data["version"]) is not int or data["version"] != SCHEMA_VERSION
            or not isinstance(data["managers"], dict)):
        raise ValueError(f"Invalid manager schema: {MANAGERS}; fix or remove it before retrying")
    state_files = set()
    owners = {}
    for path, manager in data["managers"].items():
        absolute(value=path, name="manager path")
        if not isinstance(manager, dict) or set(manager) != {"children", "state_file"}:
            raise ValueError(f"Invalid manager record for {path}")
        contained_state_file(value=manager["state_file"])
        if manager["state_file"] in state_files:
            raise ValueError(f"Two managers share the state file {manager['state_file']}")
        state_files.add(manager["state_file"])
        children = manager["children"]
        if not isinstance(children, list):
            raise ValueError(f"Manager children must be a list for {path}")
        if len(set(children)) != len(children) or path in children:
            raise ValueError(f"Manager children must be unique and exclude the manager for {path}")
        for child in children:
            absolute(value=child, name="manager child")
            if child in owners:
                raise ValueError(f"{child} is managed by both {owners[child]} and {path}")
            owners[child] = path
    for child, path in owners.items():
        if child in data["managers"]:
            raise ValueError(f"Manager {path} cannot manage another manager: {child}")
    return data


def load_managers():
    state_root()
    try:
        raw = MANAGERS.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {"version": SCHEMA_VERSION, "managers": {}}
    return validate(data=json.loads(raw))


def save_managers(*, data):
    write_state_json(path=MANAGERS, data=validate(data=data))


def registry_sessions():
    with locked(name="registry.lock"):
        return load()["sessions"]


def owner_of(*, data, path):
    return next((manager for manager, entry in data["managers"].items() if path in entry["children"]), None)


def resolve(*, sessions, names, session_ids):
    """Checkout paths for dev session names and conversation IDs, each matching exactly one.

    A name matches a live session's current tmux name, or the recorded name of
    a registered session that is not running.
    """
    live = {path: open_session(path=path) for path in sessions} if names else {}
    paths = []
    for kind, wanted in [("name", name) for name in names] + [("session ID", sid) for sid in session_ids]:
        if kind == "name":
            matches = [path for path, record in sessions.items()
                       if (live[path] or record["name"]) == wanted]
        else:
            matches = [path for path, record in sessions.items()
                       if record["conversation"] and record["conversation"]["session_id"] == wanted]
        if len(matches) != 1:
            found = "No" if not matches else f"{len(matches)}"
            raise ValueError(f"{found} registered dev sessions with {kind} {wanted!r}; check dev switch or dev --list")
        paths.append(matches[0])
    return list(dict.fromkeys(paths))


def current_manager():
    return tracked_session_record(command="dev manager", role="manager")


def target_manager(*, manager_path):
    """The current session, or an unregistered manager checkout given by path."""
    if manager_path is None:
        record = current_manager()
        return {"path": record["path"], "name": record["name"]}
    absolute(value=manager_path, name="--manager-path")
    if manager_path in registry_sessions():
        raise ValueError(f"{manager_path} is a registered dev session; run this from a pane in that session instead")
    return {"path": manager_path, "name": manager_path}


def check_state_file(*, path):
    # The agent and editors may rewrite the file, so only ownership and type are required.
    private_file(path=path, name="Manager state file", require_private=False)


def ensure_state_file(*, path, name):
    """Create the state file privately, or keep an existing one (and its notes)."""
    state_root().mkdir(parents=True, exist_ok=True, mode=0o700)
    path.parent.mkdir(exist_ok=True, mode=0o700)
    metadata = path.parent.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) != 0o700:
        raise ValueError(f"Manager directory must be owned and private (0700): {path.parent}")
    try:
        write_private(path=path, content=STATE_TEMPLATE.format(name=name).encode("utf-8"))
    except FileExistsError:
        check_state_file(path=path)


def create(*, names, session_ids):
    if not names and not session_ids:
        raise ValueError("Name at least one child with --session or --session-id")
    manager = current_manager()
    with locked(name="managers.lock"):
        data = load_managers()
        if manager["path"] in data["managers"]:
            raise ValueError(f"{manager['name']} is already a manager; use dev manager add")
        owner = owner_of(data=data, path=manager["path"])
        if owner is not None:
            raise ValueError(f"{manager['name']} is managed by {owner}; remove it there first")
        state_file = state_root() / slug(value=manager["name"]) / STATE_NAME
        data["managers"][manager["path"]] = {"children": [], "state_file": str(state_file)}
        add_children(data=data, manager=manager, names=names, session_ids=session_ids)
        validate(data=data)
        ensure_state_file(path=state_file, name=manager["name"])
        save_managers(data=data)
    status()


def add_children(*, data, manager, names, session_ids):
    sessions = registry_sessions()
    record = data["managers"][manager["path"]]
    for path in resolve(sessions=sessions, names=names, session_ids=session_ids):
        if path == manager["path"]:
            raise ValueError("A manager cannot manage itself")
        if path in data["managers"]:
            raise ValueError(f"{sessions[path]['name']} is a manager; managers cannot manage other managers")
        owner = owner_of(data=data, path=path)
        if owner == manager["path"]:
            raise ValueError(f"{sessions[path]['name']} is already managed here")
        if owner is not None:
            raise ValueError(f"{sessions[path]['name']} is already managed by {owner}; remove it there first")
        record["children"].append(path)


def require_manager(*, data, manager):
    if manager["path"] not in data["managers"]:
        raise ValueError(f"{manager['name']} is not a manager; start one with dev manager --session NAME")
    return data["managers"][manager["path"]]


def add(*, names, session_ids):
    if not names and not session_ids:
        raise ValueError("Name at least one child with --session or --session-id")
    manager = current_manager()
    with locked(name="managers.lock"):
        data = load_managers()
        require_manager(data=data, manager=manager)
        add_children(data=data, manager=manager, names=names, session_ids=session_ids)
        save_managers(data=data)
    status()


def remove(*, names, session_ids, paths, manager_path):
    if not names and not session_ids and not paths:
        raise ValueError("Name at least one child with --session, --session-id or --path")
    manager = target_manager(manager_path=manager_path)
    with locked(name="managers.lock"):
        data = load_managers()
        record = require_manager(data=data, manager=manager)
        # Closed children are no longer in the registry, so --path removes them.
        targets = list(dict.fromkeys(
            resolve(sessions=registry_sessions(), names=names, session_ids=session_ids) + list(paths)))
        for path in targets:
            if path not in record["children"]:
                raise ValueError(f"{path} is not managed by {manager['name']}")
        record["children"] = [child for child in record["children"] if child not in targets]
        save_managers(data=data)
    if manager_path is None:
        status()
    else:
        print(f"Removed {len(targets)} from {manager['name']}; {len(record['children'])} remain")


def stop(*, manager_path):
    manager = target_manager(manager_path=manager_path)
    with locked(name="managers.lock"):
        data = load_managers()
        record = require_manager(data=data, manager=manager)
        if record["children"]:
            raise ValueError(f"{manager['name']} still manages {len(record['children'])} sessions; "
                             "remove them with dev manager remove before dev manager stop")
        del data["managers"][manager["path"]]
        save_managers(data=data)
    print(f"{manager['name']} is no longer a manager. Its state file is kept: {record['state_file']}")


def child_activity(*, live, activity):
    if live is None:
        return SAVED
    return next((kind for kind in ACTIVITY_OPTIONS if live in activity[kind]), IDLE)


def status():
    manager = current_manager()
    with locked(name="managers.lock"):
        record = require_manager(data=load_managers(), manager=manager)
    check_state_file(path=Path(record["state_file"]))
    sessions = registry_sessions()
    activity = active_sessions()
    print(f"Manager: {manager['name']} ({manager['path']})")
    print(f"State file: {record['state_file']}")
    print(f"Children (activity: {', '.join([*ACTIVITY_OPTIONS, IDLE])}; {SAVED} = not running, "
          f"resume with dev switch; {CLOSED} = closed with dev close):")
    if not record["children"]:
        print("  none")
    for path in record["children"]:
        child = sessions.get(path)
        if child is None:
            print(f"  {path}\t{CLOSED}")
            continue
        live = open_session(path=path)
        conversation = child["conversation"]
        session_id = conversation["session_id"] if conversation else "no conversation recorded"
        print(f"  {live or child['name']}\t{child_activity(live=live, activity=activity)}\t"
              f"{child['agent'] or 'no agent'}\t{child['branch'] or 'no branch'}\t{path}\t{session_id}")


def main():
    parser = argparse.ArgumentParser(prog="dev manager", description=(
        "Make this dev session a manager of other dev sessions, or change and show what it manages. "
        "Run from any pane of the manager's dev session."))
    operations = parser.add_subparsers(dest="operation")

    def options(*, command, children=True, closed=False):
        if children:
            command.add_argument("--session", action="append", default=[], metavar="NAME",
                                 help="Dev session name, as shown by dev switch")
            command.add_argument("--session-id", action="append", default=[], metavar="ID", help="Agent conversation ID")
        if closed:
            if children:
                command.add_argument("--path", action="append", default=[], metavar="PATH",
                                     help="Checkout path of a closed child")
            command.add_argument("--manager-path", metavar="PATH",
                                 help="Checkout path of a manager that is no longer a registered dev session")

    options(command=parser)
    options(command=operations.add_parser("add", help="Manage more dev sessions"))
    options(command=operations.add_parser("remove", help="Stop managing dev sessions"), closed=True)
    options(command=operations.add_parser("stop", help="Stop being a manager once no sessions are managed; keeps the state file"),
            children=False, closed=True)
    operations.add_parser("status", help="Show the state file and each child's activity")
    args = parser.parse_args()
    if args.operation is None:
        create(names=args.session, session_ids=args.session_id)
    elif args.operation == "add":
        add(names=args.session, session_ids=args.session_id)
    elif args.operation == "remove":
        remove(names=args.session, session_ids=args.session_id, manager_path=args.manager_path,
               paths=[absolute(value=path, name="--path") for path in args.path])
    elif args.operation == "stop":
        stop(manager_path=args.manager_path)
    else:
        status()


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        detail = error.stderr.strip() if isinstance(error, subprocess.CalledProcessError) else str(error)
        print(f"dev manager: {detail}", file=sys.stderr)
        raise SystemExit(1)
