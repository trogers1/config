"""Strict, non-secret, project-scoped CLI preferences."""
import os
from pathlib import Path

from .core import Failure, strict_json

PREFERENCES_SCHEMA = {
    '$schema': 'https://json-schema.org/draft/2020-12/schema',
    'type': 'object', 'additionalProperties': False,
    'required': ['version', 'projects'],
    'properties': {
        'version': {'const': 1, 'type': 'integer'},
        'projects': {
            'type': 'object',
            'propertyNames': {'pattern': '^[A-Za-z0-9_-]+$'},
            'additionalProperties': {
                'type': 'object', 'additionalProperties': False,
                'properties': {
                    'issue_type': {'type': 'string', 'pattern': '\\S'},
                    'board': {'type': 'string', 'pattern': '^[0-9]+$'},
                },
            },
        },
    },
}


def load_preferences():
    path = Path(os.environ.get('XDG_CONFIG_HOME', str(Path.home() / '.config'))) / 'jira-ticket/config.json'
    if not path.exists():
        return {'version': PREFERENCES_SCHEMA['properties']['version']['const'], 'projects': {}}
    try:
        value = strict_json(text=path.read_text(encoding='utf-8'))
    except (OSError, UnicodeError, ValueError):
        raise Failure('CLI preferences must be readable UTF-8 JSON.') from None
    if (not isinstance(value, dict) or set(value) != set(PREFERENCES_SCHEMA['required']) or
            type(value['version']) is not int or value['version'] != PREFERENCES_SCHEMA['properties']['version']['const'] or
            not isinstance(value['projects'], dict)):
        raise Failure('CLI preferences require version 1 and a projects object.')
    allowed = PREFERENCES_SCHEMA['properties']['projects']['additionalProperties']['properties']
    for project, preference in value['projects'].items():
        if (not project or not project.isascii() or not all(c.isalnum() or c in '-_' for c in project) or
                not isinstance(preference, dict) or set(preference) - set(allowed) or
                any(not isinstance(v, str) or not v.strip() for v in preference.values())):
            raise Failure('Invalid project-scoped CLI preferences.')
        if 'board' in preference and (not preference['board'].isascii() or not preference['board'].isdigit()):
            raise Failure('Preferred board must be a numeric string.')
    return value
