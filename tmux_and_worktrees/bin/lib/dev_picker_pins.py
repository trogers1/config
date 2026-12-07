#!/usr/bin/env python3
"""Checkout bookmarks, independent of tmux sessions and restore intent."""
import json
from pathlib import Path
import sys

from dev_registry import STATE, locked, text, write_state_json


PINS = STATE / 'picker-pins.json'


def validate_path(*, path):
    if not Path(text(value=path, name='picker pin')).is_absolute():
        raise ValueError('picker pin must be an absolute checkout path')


def load_pins():
    if not STATE.is_absolute():
        raise ValueError('XDG_STATE_HOME must be an absolute path')
    try:
        data = json.loads(PINS.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return set()
    if not isinstance(data, list):
        raise ValueError(f'Expected a list of checkout paths in {PINS}')
    for path in data:
        validate_path(path=path)
    return set(data)


def toggle_pin(*, path):
    validate_path(path=path)
    with locked(name='picker-pins.lock'):
        pins = load_pins()
        pins.symmetric_difference_update({path})
        write_state_json(path=PINS, data=sorted(pins))


if __name__ == '__main__':
    try:
        if len(sys.argv) != 2:
            raise ValueError('expected one checkout path')
        toggle_pin(path=sys.argv[1])
    except (OSError, ValueError) as error:
        sys.exit(f'dev switch: could not toggle pin: {error}')
