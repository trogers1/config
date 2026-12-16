#!/usr/bin/env python3
"""Render picker-only columns; never change the raw identity/path snapshot."""
import pathlib
import sys
from typing import NamedTuple
import unicodedata


MAX_NAME_WIDTH = 32


def width(*, text):
    return sum(0 if unicodedata.combining(c) else
               2 if unicodedata.east_asian_width(c) in ('W', 'F') else 1 for c in text)


def shorten(*, text):
    if width(text=text) <= MAX_NAME_WIDTH:
        return text
    used = 0
    end = 0
    for i, character in enumerate(text):
        cells = width(text=character)
        if used + cells > MAX_NAME_WIDTH - width(text='…'):
            break
        used += cells
        end = i + 1
    return text[:end] + '…'


MANAGER_MARK = '◆ '
CHILD_MARK = '└ '


class Entry(NamedTuple):
    number: int  # Raw snapshot row; IDs always address it.
    path: str
    pinned: bool
    pending: bool
    row: list


def render(*, raw, prefix, pins, activity, managers):
    """managers maps a manager checkout path to its child checkout paths."""
    if raw and not raw.endswith('\n'):
        raise ValueError('dev inventory: snapshot must end with a newline')
    rows = [line.split('\t') for line in raw[:-1].split('\n')] if raw else []
    for number, row in enumerate(rows, 1):
        if len(row) != 5 or not all(row):
            raise ValueError(f'dev inventory: expected five nonempty fields in row {number}')
    # Git status is intentionally absent: neither picker scope needs checkout scans.
    listed = {row[4] for row in rows}
    # A child is grouped only when its manager is in this inventory view. A
    # pinned child also needs a pinned manager, so pinned-only views never show
    # an orphaned child; an unpinned child of a pinned manager stays grouped and
    # is simply absent from pinned-only views.
    owner = {child: manager for manager, children in managers.items() if manager in listed
             for child in children if child not in pins or manager in pins}
    entries = []
    for number, (kind, session, branch, _, path) in enumerate(rows, 1):
        pinned = path in pins
        pending = kind == 'open' and session in activity['question']
        working = kind == 'open' and session in activity['working']
        label = f'★ {kind}' if pinned else kind
        if pending:
            label = f'? {label}'
        elif working:
            label = f'● {label}'
        if path in managers:
            label = MANAGER_MARK + label
        elif path in owner:
            label = CHILD_MARK + label
        entries.append(Entry(number=number, path=path, pinned=pinned, pending=pending,
                             row=[label, shorten(text=session), shorten(text=branch), path]))
    # Stable order: questions, then pins, then inventory order. Fzf still
    # ranks typed queries normally. A manager and its children move as one
    # group, manager first; any question in the group lifts the whole group.
    groups = {}
    for entry in entries:
        groups.setdefault(owner.get(entry.path, entry.path), []).append(entry)
    for group, members in groups.items():
        members.sort(key=lambda entry: (entry.path != group, not entry.pending, not entry.pinned, entry.number))
    entries = [entry for members in sorted(groups.values(), key=lambda members: (
        not any(entry.pending for entry in members), not members[0].pinned, members[0].number)) for entry in members]
    labels = ['KIND', 'SESSION', 'BRANCH', 'PATH']
    display_rows = [labels, *(entry.row for entry in entries)]
    widths = [max(width(text=row[i]) for row in display_rows) for i in range(3)]

    def display(*, row):
        return '  '.join(value + ' ' * (widths[i] - width(text=value))
                         for i, value in enumerate(row[:3])) + '  ' + row[3]

    return 'ID\t' + display(row=labels) + '\n' + ''.join(
        f'{prefix}{entry.number}{"p" if entry.pinned else ""}\t{display(row=entry.row)}\n'
        for entry in entries)


if __name__ == '__main__':
    from dev_picker_pins import load_pins
    from dev_agent_activity import active_sessions
    from dev_manager import load_managers

    try:
        managers = {path: manager['children'] for path, manager in load_managers()['managers'].items()}
        print(render(raw=pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'),
                     prefix=sys.argv[2], pins=load_pins(), activity=active_sessions(),
                     managers=managers), end='')
    except (OSError, ValueError) as error:
        sys.exit(f'dev switch: {error}')
