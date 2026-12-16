#!/usr/bin/env python3
"""Persistent dev intent and exact agent metadata. Never read transcript contents."""
import argparse
import contextlib
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import unicodedata
import uuid

from dev_launch import STATE, pending_launch_command, state_directory, state_path

LIB = Path(__file__).resolve().parent
REGISTRY = STATE / "sessions.json"
SCHEMA_VERSION = 6


def empty_registry():
    return {"version": SCHEMA_VERSION, "sessions": {}}


@contextlib.contextmanager
def locked(*, name):
    with (state_directory() / name).open("a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            yield lock
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def text(*, value, name, empty=False):
    if not isinstance(value, str) or (not value and not empty) or any(c in value for c in "\n\r\t\0"):
        raise ValueError(f"{name} must be a {'possibly empty ' if empty else 'non-empty '}single-line string")
    return value


def conversation(*, value):
    if value is None:
        return None
    if not isinstance(value, dict) or value.get("agent") not in ("pi", "claude"):
        raise ValueError("conversation.agent must be pi or claude")
    text(value=value.get("session_id"), name="conversation.session_id")
    if "transcript_path" not in value:
        raise ValueError("conversation.transcript_path is missing (use null for ephemeral Pi)")
    file = value["transcript_path"]
    if file is not None:
        text(value=file, name="conversation.transcript_path")
        if not Path(file).is_absolute():
            raise ValueError("conversation.transcript_path must be absolute")
    if value["agent"] == "claude" and not re.fullmatch(r"[a-zA-Z0-9_-]+", value["session_id"]):
        raise ValueError("Claude session_id must contain only letters, digits, underscores or hyphens")
    return value


def load():
    if not REGISTRY.exists():
        return empty_registry()
    return validate(data=json.loads(REGISTRY.read_text(encoding="utf-8")))


def validate(*, data):
    if (not isinstance(data, dict) or type(data.get("version")) is not int
            or data["version"] not in (1, 2, 3, 4, 5, SCHEMA_VERSION) or not isinstance(data.get("sessions"), dict)):
        raise ValueError(f"Invalid registry schema: {REGISTRY}; restore its backup before retrying")
    # Old boot metadata no longer governs intent. Migrate without filtering or
    # reordering any records, even when that obsolete metadata is missing/stale.
    migrating = data["version"] != SCHEMA_VERSION
    data = dict(data, version=SCHEMA_VERSION)
    data.pop("boot_id", None)
    for key, record in data["sessions"].items():
        if not isinstance(record, dict) or key != record.get("path") or not Path(key).is_absolute():
            raise ValueError("Invalid registry session path")
        for field in ("name", "path", "branch", "nvim_command", "agent", "pane", "server"):
            text(value=record.get(field), name=f"registry.{field}", empty=field in ("branch", "nvim_command", "agent", "pane"))
        for field in ("stage_agent", "agent_enabled"):
            if not isinstance(record.get(field), bool):
                raise ValueError(f"registry.{field} must be boolean")
        if "conversation" not in record:
            raise ValueError("registry.conversation is missing")
        conversation(value=record["conversation"])
        if migrating:
            record.setdefault("launch_manifest", None)
            record.setdefault("earlier_conversations", [])
            record.setdefault("agent_title", None)
        earlier = record.get("earlier_conversations")
        if not isinstance(earlier, list):
            raise ValueError("registry.earlier_conversations must be a list")
        for item in earlier:
            if conversation(value=item) is None or item["transcript_path"] is None:
                raise ValueError("registry.earlier_conversations entries need a saved transcript")
        # The session title last synced with this conversation's agent; see sync_agent_title.
        if "agent_title" not in record:
            raise ValueError("registry.agent_title is missing")
        synced = record["agent_title"]
        if synced is not None:
            if not isinstance(synced, dict) or set(synced) != {"session_id", "title"}:
                raise ValueError("registry.agent_title must be null or {session_id, title}")
            text(value=synced["session_id"], name="registry.agent_title.session_id")
            text(value=synced["title"], name="registry.agent_title.title")
        if "launch_manifest" not in record:
            raise ValueError("registry.launch_manifest is missing")
        manifest = record["launch_manifest"]
        if manifest is not None:
            text(value=manifest, name="registry.launch_manifest")
            if not Path(manifest).is_absolute():
                raise ValueError("registry.launch_manifest must be absolute")
    return data


def save(*, data):
    write_state_json(path=REGISTRY, data=validate(data=data))


def write_state_json(*, path, data):
    fd, temporary = tempfile.mkstemp(prefix=f"{path.stem}-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(data, output, indent=2)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def tmux(*, args, check=True):
    return subprocess.run(["tmux", *args], text=True, capture_output=True, check=check)


def identity(*, target, optional=False):
    result = tmux(args=["display-message", "-p", "-t", target,
                        "#{session_name}\t#{pane_id}\t#{socket_path}\t#{pid}"], check=False)
    # Recording is best-effort when an inherited tmux target has disappeared.
    # Session creation still requires a live target and fails on any error.
    missing_target = (
        result.stderr.strip() == f"can't find pane: {target}"
        or re.fullmatch(r"no server running on [^\n]+", result.stderr.strip())
        or re.fullmatch(r"error connecting to [^\n]+ \((?:No such file or directory|Connection refused)\)", result.stderr.strip())
    )
    if optional and result.returncode == 1 and missing_target:
        return None
    result.check_returncode()
    result = result.stdout.strip().split("\t")
    if len(result) != 4 or not re.fullmatch(r"%[0-9]+", result[1]) or not result[2] or not result[3].isdigit():
        raise ValueError(f"Cannot identify configured dev agent pane: {target}")
    return {"name": result[0], "pane": result[1], "server": f"{result[2]},{result[3]}"}


def shell(*, script, args):
    return subprocess.run(["bash", "-euc", '. "$1/tmux_worktree.sh"; shift; ' + script,
                           "dev-registry", str(LIB), *args], text=True, capture_output=True, check=True).stdout.rstrip("\n")


def open_session(*, path):
    """Name of the live managed tmux session for a checkout path, or None."""
    return shell(script='tmux_worktree_find_session_for_worktree_path "$1" || true', args=[path]) or None


def slug(*, value, limit=None):
    """Filesystem- and branch-safe lowercase name; raises when nothing is left."""
    result = re.sub(r"[^a-z0-9]+", "-", value.lower())[:limit].strip("-")
    if not result:
        raise ValueError(f"Cannot derive a name from {value!r}")
    return result


def register(*, args):
    if len(args) not in (8, 9):
        raise ValueError("register requires eight arguments and an optional launch manifest")
    name, path, branch, nvim, stage, agent, enabled, pane = args[:8]
    manifest = args[8] if len(args) == 9 and args[8] else None
    binding = identity(target=pane or name)
    with locked(name="registry.lock"):
        data = load()
        previous = data["sessions"].get(path)
        # A retry/adoption of the same live pane must not erase its conversation.
        same = previous and all(previous[k] == binding[k] for k in ("pane", "server"))
        preserving = previous is not None and (same or os.environ.get("DEV_RESUMING") == "true")
        data["sessions"][path] = {
            "name": name, "path": path, "branch": branch, "nvim_command": nvim,
            "stage_agent": stage == "true", "agent": agent, "agent_enabled": enabled == "true",
            "pane": binding["pane"] if pane else "", "server": binding["server"],
            "conversation": previous["conversation"] if preserving else None,
            "earlier_conversations": previous["earlier_conversations"] if preserving else [],
            "launch_manifest": previous["launch_manifest"] if preserving else manifest,
            "agent_title": previous["agent_title"] if preserving else None,
        }
        save(data=data)


def bind(*, agent):
    if not tracked_agent_environment():
        return
    if agent == "claude":
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict) or payload.get("hook_event_name") != "SessionStart":
            raise ValueError("Claude registry hook requires SessionStart metadata")
        if payload.get("agent_id") is not None:
            return
        if payload.get("source") not in ("startup", "resume", "clear", "compact", "fork"):
            raise ValueError("Claude SessionStart.source is missing or unsupported")
        text(value=payload.get("transcript_path"), name="Claude SessionStart.transcript_path")
        metadata = {"agent": agent, "session_id": payload.get("session_id"),
                    "transcript_path": payload.get("transcript_path")}
    else:
        metadata = json.load(sys.stdin)
    metadata = conversation(value=metadata)
    if metadata is None or metadata["agent"] != agent:
        raise ValueError("Agent metadata does not match the recording agent")
    with locked(name="registry.lock"):
        data = load()
        binding = identity(target=os.environ["TMUX_PANE"], optional=True)
        if binding is None:
            return
        record = pane_record(data=data, binding=binding)
        if record is None:
            return
        # The pane runs whichever agent was started in it, not
        # necessarily the one it was created for; track that agent.
        record["name"] = binding["name"]
        record["agent"] = agent
        # Keep every saved transcript this pane has run, oldest first,
        # so a retrospective sees work from before a fork, compact or new chat.
        current = record["conversation"]
        earlier = [item for item in record["earlier_conversations"]
                   if item["transcript_path"] != metadata["transcript_path"]]
        if (current and current["transcript_path"]
                and current["transcript_path"] != metadata["transcript_path"]):
            earlier = [item for item in earlier
                       if item["transcript_path"] != current["transcript_path"]] + [current]
        record["earlier_conversations"] = earlier
        record["conversation"] = metadata
        save(data=data)


def registry_sessions():
    with locked(name="registry.lock"):
        return load()["sessions"]


def resolve(*, sessions, names, session_ids):
    """Checkout paths for dev session names and conversation IDs, each matching exactly one.

    A name matches a live session's current tmux name, or the recorded name of
    a registered session that is not running.
    """
    current = {path: session_name(path=path, record=record) for path, record in sessions.items()} if names else {}
    paths = []
    for kind, wanted in [("name", name) for name in names] + [("session ID", sid) for sid in session_ids]:
        if kind == "name":
            matches = [path for path in sessions if current[path] == wanted]
        else:
            matches = [path for path, record in sessions.items()
                       if record["conversation"] and record["conversation"]["session_id"] == wanted]
        if len(matches) != 1:
            found = "No" if not matches else f"{len(matches)}"
            raise ValueError(f"{found} registered dev sessions with {kind} {wanted!r}; check dev switch or dev --list")
        paths.append(matches[0])
    return list(dict.fromkeys(paths))


def session_name(*, path, record):
    """A dev session's current name: its live tmux name, else its recorded name."""
    return open_session(path=path) or record["name"]


# dev message's name for this session's manager, so no session may use it.
MANAGER_ALIAS = "manager"
RESERVED_NAMES = (MANAGER_ALIAS,)
# Characters tmux can't use in a session name; tmux_worktree_make_session_name
# turns them into '-' for generated names.
TMUX_UNSAFE = ":./"
# A leading character that tmux reads as an option or a $session, @window,
# %pane or =exact target rather than as part of a name.
TMUX_TARGET_PREFIXES = "-$%@="
# Characters that can fake a line break, reorder or hide displayed text, or
# can't be encoded (lone surrogates from undecodable argv bytes). Joiners such
# as U+200D (emoji sequences) and the soft hyphen stay allowed.
BIDI_CONTROLS = {*range(0x202A, 0x202F), *range(0x2066, 0x206A), 0x200E, 0x200F, 0x061C}
INVISIBLE = {0x200B, 0xFEFF}


def bad_character(*, value, allow_newlines):
    """The first character of value that names and messages refuse, or None."""
    allowed = "\n\t" if allow_newlines else ""
    for character in value:
        code = ord(character)
        if character in allowed:
            continue
        if (code < 32 or 0x7F <= code <= 0x9F or code in BIDI_CONTROLS or code in INVISIBLE
                or 0xD800 <= code <= 0xDFFF or unicodedata.category(character) in ("Zl", "Zp")):
            return character
    return None


def session_name_error(*, name):
    """Why name can't be a dev session name, or None when it can."""
    if not name.strip() or name != name.strip():
        return "use a non-empty name without surrounding spaces"
    if any(character in TMUX_UNSAFE for character in name):
        return f"use a name without {', '.join(map(repr, TMUX_UNSAFE))}"
    bad = bad_character(value=name, allow_newlines=False)
    if bad is not None:
        return f"it contains U+{ord(bad):04X}; use a name without control, bidi, invisible or line-separator characters"
    if name[0] in TMUX_TARGET_PREFIXES:
        return f"don't start a name with any of {' '.join(TMUX_TARGET_PREFIXES)}"
    if name in RESERVED_NAMES:
        return f"{name!r} is reserved by dev message; choose another name"
    return None


def rename_locked(*, data, path, name):
    """Rename a session in tmux and in data; the caller holds registry.lock and saves.

    Returns a one-line summary.
    """
    error = session_name_error(name=name)
    if error is not None:
        raise ValueError(f"Invalid session name {name!r}: {error}")
    record = data["sessions"].get(path)
    live = open_session(path=path)
    if record is None and live is None:
        raise ValueError(f"No open or saved dev session for {path}")
    current = live or record["name"]
    if current == name:
        return f"Already named {name}"
    # Names address sessions in dev switch, dev manager and dev message,
    # and a saved session resumes under its recorded name.
    for other, existing in data["sessions"].items():
        if other != path and session_name(path=other, record=existing) == name:
            raise ValueError(f"{name!r} is already the name of the dev session at {other}")
    if tmux(args=["has-session", "-t", f"={name}"], check=False).returncode == 0:
        raise ValueError(f"tmux session name {name!r} is already in use")
    if live:
        tmux(args=["rename-session", "-t", f"={live}", "--", name])
    if record is not None:
        record["name"] = name
    return f"Renamed {current} to {name}"


def rename(*, path, name):
    """Rename an open or saved dev session: its tmux session and its recorded name.

    Updating the record keeps the new name across save and resume. The agent
    picks up the name through sync_agent_title.
    """
    with locked(name="registry.lock"):
        data = load()
        summary = rename_locked(data=data, path=path, name=name)
        save(data=data)
    return summary


def agent_title_name(*, title):
    """The dev session name for an agent title: tmux-unsafe characters become '-'."""
    return "".join("-" if character in TMUX_UNSAFE else character for character in title.strip())


def sync_agent_title(*, session_id, title, provisional):
    """Keep this pane's agent session title and its dev session name the same.

    The dev name is the source of truth. A title that changed since the last
    sync of this conversation was renamed in the agent (Claude /rename, Pi
    /name), so it renames the dev session. Anything else, including a new or
    resumed conversation's own title, is replaced by the dev name. A
    provisional sync only proposes the title and records nothing, for when the
    agent might not apply it (Claude SessionStart); the next sync confirms it.
    Returns (title the agent should set or None, message for the user or None).

    Runs under registry.lock only, not lifecycle.lock: a prompt or SessionStart
    hook must never wait behind a dev tree or resume-all launching this agent.
    """
    if not tracked_agent_environment():
        return None, None
    text(value=session_id, name="agent session_id")
    binding = identity(target=os.environ["TMUX_PANE"], optional=True)
    if binding is None:
        return None, None
    with locked(name="registry.lock"):
        data = load()
        record = pane_record(data=data, binding=binding)
        if record is None:
            return None, None
        live = binding["name"]
        synced = record["agent_title"]
        last = synced["title"] if synced and synced["session_id"] == session_id else None
        pending = bool(title) and last is not None and title not in (last, live)
        if pending and provisional:
            # A rename made in the agent since the last sync (Claude /rename
            # before exiting). Proposing the dev name would overwrite it, so
            # leave it for the first prompt to apply and record.
            return None, None
        name, wanted, message = live, (live if title != live else None), None
        if pending:
            candidate = agent_title_name(title=title)
            try:
                rename_locked(data=data, path=record["path"], name=candidate)
            except (ValueError, subprocess.CalledProcessError) as error:
                detail = error.stderr.strip() if isinstance(error, subprocess.CalledProcessError) else str(error)
                message = f"Kept dev session name {live}: {detail}"
            else:
                name, wanted = candidate, (candidate if candidate != title else None)
                message = f"Renamed dev session {live} to {candidate} from the agent title"
        remembered = {"session_id": session_id, "title": name}
        if not provisional and (record["agent_title"] != remembered or name != live):
            record["agent_title"] = remembered
            save(data=data)
    return wanted, message


def agent_title(*, agent):
    """Hook adapter for sync_agent_title. Claude passes its SessionStart or
    UserPromptSubmit input (only session_id, session_title and the event are
    used) and gets hook output; Pi passes {session_id, title} and gets
    {title, message}. Prints nothing when there is nothing to do."""
    payload = json.load(sys.stdin)
    if not isinstance(payload, dict):
        raise ValueError("Agent title input must be a JSON object")
    title = payload.get("session_title" if agent == "claude" else "title")
    if title is not None:
        text(value=title, name="agent title", empty=True)
    if agent == "claude":
        event = payload.get("hook_event_name")
        if event not in ("SessionStart", "UserPromptSubmit"):
            raise ValueError("Claude title hook requires SessionStart or UserPromptSubmit input")
        if payload.get("agent_id") is not None:
            return
        # Claude may not apply a SessionStart title, so only a prompt confirms it.
        wanted, message = sync_agent_title(session_id=payload.get("session_id"), title=title,
                                           provisional=event == "SessionStart")
        output = {}
        if wanted is not None:
            output["hookSpecificOutput"] = {"hookEventName": event, "sessionTitle": wanted}
        if message is not None:
            output["systemMessage"] = message
    else:
        wanted, message = sync_agent_title(session_id=payload.get("session_id"), title=title, provisional=False)
        output = {key: value for key, value in (("title", wanted), ("message", message)) if value is not None}
    if output:
        print(json.dumps(output))


def current_session_path():
    if not os.environ.get("TMUX"):
        raise ValueError("Run dev rename inside a dev session, or pass --path PATH")
    session = tmux(args=["display-message", "-p", "-t", os.environ.get("TMUX_PANE", ""), "#S"]).stdout.strip()
    path = shell(script='tmux_worktree_get_session_worktree_path "$1" || true', args=[session])
    if not path:
        raise ValueError(f"tmux session {session!r} is not a dev session; pass --path PATH")
    return path


def tracked_agent_environment():
    """Whether this process could be a dev session's tracked agent: in a tmux
    pane and not a subagent. Non-tmux agents and subagents are outside the
    registry."""
    return (bool(os.environ.get("TMUX") and os.environ.get("TMUX_PANE"))
            and os.environ.get("PI_SUBAGENT_DEPTH", "0") == "0")


def pane_record(*, data, binding):
    """The registry record whose tracked agent pane is binding's pane, or None."""
    records = [record for record in data["sessions"].values()
               if all(record[k] == binding[k] for k in ("pane", "server"))]
    if len(records) > 1:
        raise ValueError(f"Pane {binding['pane']} is tracked by {len(records)} dev sessions")
    return records[0] if records else None


def own_agent_record():
    """Registry record whose tracked agent pane is this pane, or None outside one."""
    if not tracked_agent_environment():
        return None
    binding = identity(target=os.environ["TMUX_PANE"], optional=True)
    if binding is None:
        return None
    with locked(name="registry.lock"):
        return pane_record(data=load(), binding=binding)


def tracked_session_record(*, command, role):
    """Registry record of the tracked agent pane in the caller's tmux session."""
    pane = os.environ.get("TMUX_PANE")
    if not os.environ.get("TMUX") or not pane:
        raise ValueError(f"Run {command} from a pane in the {role} dev session")
    source = identity(target=pane)
    panes = tmux(args=["list-panes", "-s", "-t", source["pane"], "-F", "#{pane_id}"]).stdout.splitlines()
    with locked(name="registry.lock"):
        records = [record for record in load()["sessions"].values()
                   if record["server"] == source["server"] and record["pane"] in panes]
    if len(records) != 1:
        raise ValueError("Could not identify one tracked agent pane in this dev session")
    return records[0]


def tracked_learning_source():
    record = tracked_session_record(command="dev learn", role="source")
    metadata = conversation(value=record["conversation"])
    if not metadata or not metadata["transcript_path"]:
        raise ValueError("No readable saved transcript for this dev session. Start its tracked agent and complete a turn first")
    return {**metadata, "source_worktree": record["path"],
            "earlier_transcript_paths": [item["transcript_path"] for item in record["earlier_conversations"]]}


def learn(*, session_file):
    handoff = (tracked_learning_source() if session_file is None
               else {"transcript_path": str(Path(session_file).expanduser().resolve())})
    transcript = Path(handoff["transcript_path"])
    if not transcript.is_file() or not os.access(transcript, os.R_OK) or transcript.stat().st_size == 0:
        raise ValueError(f"No readable saved transcript at {transcript}")

    bin_dir = LIB.parent
    config = bin_dir.parents[1]
    label = Path(handoff.get("source_worktree", "transcript")).name
    try:
        name = slug(value=label, limit=32)
    except ValueError:
        name = "session"
    branch = f"learn/{name}-{uuid.uuid4().hex[:12]}"
    # Pi's @file adapter wraps this text, so a leading slash command would
    # not expand. Ask Pi to load the skill rather than duplicating its body.
    prompt = (
        "Read and follow ~/.agents/skills/session-retrospective/SKILL.md. "
        "Review this source session. Handoff metadata: " + json.dumps(handoff)
    )
    with tempfile.TemporaryDirectory(prefix="dev-learn-") as temporary:
        handoff_file = Path(temporary) / "handoff.md"
        handoff_file.write_text(prompt, encoding="utf-8")
        # dev tree snapshots the assignment before launching, so the temporary
        # handoff can go away even if Pi has not yet read its startup prompt.
        result = subprocess.run(
            [str(bin_dir / "dev"), "tree", "--no-attach", "--agent", "pi", "--prompt-file",
             str(handoff_file), "--", branch, "HEAD"],
            cwd=config, text=True, stdout=subprocess.PIPE,
        )
        if result.returncode:
            raise ValueError(f"Could not start learning worktree ({result.returncode}); see dev tree output above")
    print(f"Started {branch} at {result.stdout.strip()}. Open it with dev switch.")


def forget(*, path):
    with locked(name="registry.lock"):
        data = load()
        data["sessions"].pop(path, None)
        save(data=data)


def inventory():
    state_path()
    if not REGISTRY.exists():
        return
    with locked(name="registry.lock"):
        records = load()["sessions"]
    # JSON/dict insertion order is the first successful opening order. Updating
    # an existing record preserves its position; forgetting then reopening appends.
    for path, record in records.items():
        print(f"{path}\t{record['name']}")


def prepare_workspace(*, target, no_attach):
    with locked(name="registry.lock"):
        data = load()
    if not data["sessions"] or shell(
            script='tmux_worktree_find_last_used_managed_session || true', args=[]):
        print("keep")
        return
    guidance = "Saved workspace preserved. Run dev resume-all (or dev switch and select a saved session) to recover it, or retry dev new/open/tree interactively to confirm a fresh start."
    print(f"No running managed dev sessions. Saved workspace: {len(data['sessions'])} recovery record(s):", file=sys.stderr)
    for record in data["sessions"].values():
        branch = f" [branch: {record['branch']}]" if record["branch"] else ""
        print(f"  {record['name']} — {record['path']}{branch}", file=sys.stderr)
    print("Fresh start replaces this ENTIRE saved workspace's recovery records only.\n"
          "No checkouts/worktrees or conversations are deleted.\n"
          f"Requested target {target} will be re-added only after success.", file=sys.stderr)
    if no_attach:
        raise ValueError(f"--no-attach cannot confirm a fresh start. {guidance}")
    try:
        with open("/dev/tty", "w", encoding="utf-8") as output, open("/dev/tty", "r", encoding="utf-8") as terminal:
            output.write("Start a fresh saved workspace? [y/N] ")
            output.flush()
            answer = terminal.readline().strip().lower()
    except OSError as error:
        raise ValueError(f"Cannot read fresh-start confirmation. {guidance}") from error
    if answer not in ("y", "yes"):
        raise ValueError(guidance)
    print("fresh")


def commit_workspace(*, mode, path):
    if mode not in ("fresh", "keep"):
        raise ValueError("Invalid workspace decision")
    with locked(name="registry.lock"):
        data = load()
        if path not in data["sessions"]:
            raise ValueError(f"Successful workspace target was not registered: {path}")
        if mode == "fresh":
            data["sessions"] = {path: data["sessions"][path]}
        save(data=data)


def resume_all(*, path=None):
    with locked(name="registry.lock"):
        data = load()
        sessions = data["sessions"]
        if path is not None and path not in sessions:
            raise ValueError(f"No registered dev session for {path!r}; use dev new/dev tree to create one")
        records = list(sessions.values()) if path is None else [sessions[path]]
    failures = []
    for record in records:
        path, name = record["path"], record["name"]
        try:
            existing = open_session(path=path)
            if existing:
                print(f"Already open: {existing}")
                continue
            if tmux(args=["has-session", "-t", f"={name}"], check=False).returncode == 0:
                raise ValueError(f"tmux name {name!r} is occupied by another session; rename it and retry")
            if not Path(path).is_dir():
                raise ValueError(f"checkout missing: {path}; restore it at that path and retry")
            if record["agent_enabled"] and not record["pane"]:
                raise ValueError("session predates tracking; its configured agent/pane cannot be inferred. Run dev close from that checkout, then dev new/dev tree to bootstrap tracking")
            windows = shell(script='tmux_worktree_dev_config_windows_for_path "$1" "$2"', args=[path, record["agent"]])
            lines = [line.split("\t", 2) for line in windows.splitlines()]
            agent_lines = [line for line in lines if line[0] == "agent" and line[2]]
            recorded = conversation(value=record["conversation"])
            recovery_manifest = None
            if record["agent_enabled"]:
                if len(agent_lines) != 1:
                    raise ValueError("configured agent window is missing/disabled; restore devConfig.jsonc and retry")
                if recorded is None:
                    if record["launch_manifest"] is not None:
                        if not record["stage_agent"]:
                            raise ValueError("initial launch has no exact conversation and was not staged; refusing to replay its prompt/profile. Restore the exact conversation or dev close then start intentionally afresh")
                        pending_launch_command(manifest_path=record["launch_manifest"])
                        recovery_manifest = record["launch_manifest"]
                    elif not record["stage_agent"]:
                        raise ValueError("exact agent conversation was never recorded; load the registry integration in the original agent, or dev close then dev new to intentionally start over")
                else:
                    if recorded["agent"] != record["agent"]:
                        raise ValueError("recorded conversation does not match selected agent")
                    transcript = recorded["transcript_path"]
                    if not transcript or not Path(transcript).is_file() or not os.access(transcript, os.R_OK) or Path(transcript).stat().st_size == 0:
                        raise ValueError(f"exact {record['agent']} transcript missing/empty: {transcript!r}; restore that file and retry (ephemeral sessions cannot resume)")
                    # Never retain a --continue / fallback-to-fresh command on resume.
                    command = (["pi", "--session", transcript] if record["agent"] == "pi"
                               else ["claude", "--resume", recorded["session_id"]])
                    quoted_file = shlex.quote(transcript)
                    failure = shlex.quote(f"dev resume: exact transcript missing/empty/unreadable: {transcript}; restore that file and retry dev resume-all")
                    # Check again when Enter is pressed, especially for staged
                    # commands that may sit at the prompt for hours.
                    agent_lines[0][2] = (
                        f"if [ -r {quoted_file} ] && [ -s {quoted_file} ]; then {shlex.join(command)}; "
                        f"else printf '%s\\n' {failure} >&2; fi"
                    )
            else:
                # A config change must not introduce an untracked fresh conversation.
                for line in agent_lines:
                    line[2] = ""
            windows = "\n".join("\t".join(line) for line in lines)
            arguments = [name, path, record["branch"], record["nvim_command"], windows,
                         str(record["stage_agent"]).lower(), record["agent"]]
            # Only pending launches receive the eighth argument: the shell
            # adapter rewrites that window. Exact resumes must never be rewritten.
            if recovery_manifest is not None:
                arguments.append(recovery_manifest)
            shell(script='DEV_RESUMING=true tmux_worktree_create_standard_session "$@"', args=arguments)
            print(f"Resumed detached: {name}")
        except (ValueError, OSError, subprocess.CalledProcessError) as error:
            detail = error.stderr.strip() if isinstance(error, subprocess.CalledProcessError) else str(error)
            failures.append(f"{name}: {detail}")
    if failures:
        raise ValueError("Resume failed (records retained):\n" + "\n".join(failures))


def inside_initializer():
    """A live initializer ancestor is waiting for us; acquiring its lock deadlocks."""
    marker = os.environ.get("DEV_INITIALIZER_PID", "")
    if not marker.isdigit():
        return False
    ancestor = os.getppid()
    while ancestor > 1:
        if ancestor == int(marker):
            return True
        parent = subprocess.run(["ps", "-o", "ppid=", "-p", str(ancestor)],
                                text=True, capture_output=True, check=False).stdout.strip()
        if not parent.isdigit():
            return False  # The initializer has exited; descendants lock normally.
        ancestor = int(parent)
    return False


def main():
    command, *args = sys.argv[1:]
    if command in ("external", "initialize"):
        # subprocess closes inherited descriptors, not just their environment
        # markers. Project scripts and a newly spawned tmux server must never
        # retain the lifecycle lock or the ability to unlock it.
        env = dict(os.environ)
        for key in ("DEV_LIFECYCLE_LOCK_FD", "DEV_RESUMING", "DEV_INITIALIZER_PID"):
            env.pop(key, None)
        if command == "initialize":
            env["DEV_INITIALIZER_PID"] = str(os.getpid())
        raise SystemExit(subprocess.run(args, env=env, close_fds=True).returncode)
    elif command == "run":
        if inside_initializer():
            raise ValueError("dev lifecycle commands cannot run synchronously inside an active worktree initializer; run them after dev tree finishes")
        # Serialize intentional lifecycle operations, separately from hook writes.
        with locked(name="lifecycle.lock") as lock:
            # fd 3 is reserved by dev tree --no-attach for caller stdout.
            descriptor = fcntl.fcntl(lock.fileno(), fcntl.F_DUPFD_CLOEXEC, 10)
            try:
                env = dict(os.environ, DEV_LIFECYCLE_LOCK_FD=str(descriptor))
                raise SystemExit(subprocess.run(args, env=env, pass_fds=(descriptor,)).returncode)
            finally:
                os.close(descriptor)
    elif command == "unlock":
        if os.environ.get("DEV_LIFECYCLE_LOCK_FD"):
            fcntl.flock(int(os.environ["DEV_LIFECYCLE_LOCK_FD"]), fcntl.LOCK_UN)
    elif command == "check":
        with locked(name="registry.lock"):
            load()
    elif command == "prepare-workspace":
        prepare_workspace(target=args[0], no_attach=args[1] == "true")
    elif command == "commit-workspace":
        commit_workspace(mode=args[0], path=args[1])
    elif command == "checkpoint":
        with locked(name="registry.lock"):
            print(json.dumps(load()["sessions"].get(args[0])))
    elif command == "restore":
        path, previous = args
        with locked(name="registry.lock"):
            data = load()
            record = json.loads(previous)
            if record is None:
                data["sessions"].pop(path, None)
            else:
                data["sessions"][path] = record
            save(data=data)
    elif command == "register":
        register(args=args)
    elif command == "adopt":
        name, path, branch = args
        with locked(name="registry.lock"):
            data = load()
            if path not in data["sessions"]:
                # Exact session name: a bare name could match a longer session by prefix.
                binding = identity(target=f"={name}:")
                data["sessions"][path] = {
                    "name": name, "path": path, "branch": branch, "nvim_command": "",
                    "stage_agent": False, "agent": "", "agent_enabled": True,
                    "pane": "", "server": binding["server"], "conversation": None,
                    "earlier_conversations": [], "launch_manifest": None, "agent_title": None,
                }
                save(data=data)
    elif command == "bind":
        bind(agent=args[0])
    elif command == "learn":
        parser = argparse.ArgumentParser(prog="dev learn", description="Launch a retrospective for this dev session or a specified transcript.")
        parser.add_argument("--session-file", metavar="PATH", help="Saved Pi or Claude transcript; defaults to the tracked dev session")
        learn(session_file=parser.parse_args(args).session_file)
    elif command == "rename":
        parser = argparse.ArgumentParser(prog="dev rename", description="Rename an open or saved dev session. The new name is kept across save and resume.")
        parser.add_argument("--path", metavar="PATH", help="Checkout of the session to rename; defaults to the current dev session")
        parser.add_argument("name", metavar="NAME")
        parsed = parser.parse_args(args)
        print(rename(path=os.path.abspath(parsed.path) if parsed.path else current_session_path(), name=parsed.name))
    elif command == "agent-title":
        parser = argparse.ArgumentParser(prog="dev _agent-title", description="Sync this agent pane's session title with its dev session name (hooks only).")
        parser.add_argument("agent", choices=("claude", "pi"))
        agent_title(agent=parser.parse_args(args).agent)
    elif command == "forget":
        forget(path=args[0])
    elif command == "list":
        if args:
            raise ValueError("Usage: dev_registry.py list")
        inventory()
    elif command == "resume":
        if len(args) != 1:
            raise ValueError("Usage: dev_registry.py resume <absolute registered path>")
        resume_all(path=args[0])
    elif command == "resume-all":
        resume_all()
    else:
        raise ValueError(f"Unknown registry operation: {command}")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f"dev registry: {error}", file=sys.stderr)
        raise SystemExit(1)
