"""Agent-facing CLI flows against the shared in-memory Jira HTTP service."""
import copy
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import call, patch

import httpx
from jira_ticket import cli, workflow
from jira_ticket.core import CREATED_ESTIMATION_RETRY_DELAYS, DEFAULT_CREATE_LABELS
from test_sprint_updates import SprintJira


class AgentJira(SprintJira):
    def __init__(self):
        super().__init__()
        self.types[0]['name'] = 'Feature'
        self.statuses[0]['name'] = 'Backlog'
        self.statuses[1]['name'] = 'Code'
        self.actual['issuetype']['name'] = self.types[0]['name']
        self.actual['status'] = copy.deepcopy(self.statuses[0])
        self.transitions = [{'id': '141', 'to': copy.deepcopy(self.statuses[1]), 'fields': {}},
                            {'id': '21', 'to': copy.deepcopy(self.statuses[1]), 'fields': {}}]
        self.transition_posts = []
        self.board_active = None
        self.deny_create_metadata = False
        self.sprint_automation = None
        self.metadata_error = None
        self.estimation_responses = []

    def handle(self, request):
        path = request.url.path
        if path.endswith('/estimation') and request.method == 'GET' and self.estimation_responses:
            response = self.estimation_responses.pop(0)
            if response != 200:
                self.requests.append(('GET', 'estimation_unavailable'))
                if response == 'timeout':
                    raise httpx.ReadTimeout('SECRET', request=request)
                return httpx.Response(response, json={'SECRET': 'private server response'})
        malformed = {
            'project': ('/rest/api/3/project/ADR', {'id': '../unsafe', 'key': 'ADR'}),
            'status': ('/rest/api/3/project/42/statuses', [{'id': '3', 'statuses': [{'id': '10', 'name': False}]}]),
            'board': ('/configuration', {'columnConfig': {'columns': [False]}}),
        }
        if self.metadata_error:
            suffix, value = malformed[self.metadata_error]
            if path.endswith(suffix):
                self.requests.append((request.method, 'malformed_metadata'))
                return httpx.Response(200, json=value)
        if self.deny_create_metadata and '/createmeta/' in path:
            self.requests.append((request.method, 'forbidden_create_metadata'))
            return httpx.Response(403)
        if self.board_active is not None and '/board/' in path and path.endswith('/sprint'):
            self.requests.append((request.method, 'active_sprints'))
            identity = path.split('/')[-2]
            values = [s for s in self.sprints if s['id'] in self.board_active[identity]]
            return httpx.Response(200, json={'values': values, 'isLast': True})
        if path.endswith('/configuration'):
            self.requests.append((request.method, 'board_configuration'))
            return httpx.Response(200, json={
                'estimation': {'type': 'field', 'field': {'fieldId': self.board_field, 'displayName': self.board_name}},
                'columnConfig': {'columns': [{'name': 'Development', 'statuses': [{'id': self.statuses[1]['id']}]}]}})
        if path == '/rest/api/3/issue' and request.method == 'POST':
            self.requests.append(('POST', 'issue'))
            if self.create_timeout:
                raise httpx.ReadTimeout('SECRET', request=request)
            self.actual.update(json.loads(request.content)['fields'])
            self.actual['status'] = copy.deepcopy(self.statuses[0])
            return httpx.Response(201, json={'id': '999', 'key': self.key})
        if path.endswith('/transitions') and request.method == 'POST':
            self.requests.append(('POST', 'transition'))
            self.transition_posts.append(json.loads(request.content)['transition']['id'])
            self.actual['status'] = copy.deepcopy(self.statuses[1])
            return httpx.Response(204)
        response = super().handle(request)
        if self.sprint_automation and request.method == 'POST' and '/sprint/' in path and path.endswith('/issue'):
            name, value = self.sprint_automation
            self.actual[name] = copy.deepcopy(value)
            self.key = 'ADR-1000'
        return response


class AgentWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.jira = AgentJira()
        self.config = SimpleNamespace(default_project_key_or_id='ADR', jira_base_url='https://browser.example',
                                      jira_api_base_url='https://jira.example')
        self.preferences = {'version': 1, 'projects': {'ADR': {'issue_type': self.jira.types[0]['name'],
                                                             'board': str(self.jira.boards[0]['id'])}}}
        self.preferences_path = self.root / 'config/jira-ticket/config.json'
        self.preferences_path.parent.mkdir(parents=True)
        self.preferences_path.write_text(json.dumps(self.preferences))
        env = patch.dict(os.environ, {'XDG_CONFIG_HOME': str(self.root / 'config'), 'XDG_STATE_HOME': str(self.root / 'state')})
        env.start()
        self.addCleanup(env.stop)
        self.draft = {'summary': 'Proposed work', 'description': 'Complete acceptance criteria',
                      'status': 'code', 'story_points': 3, 'sprint': {'select': 'current'}}
        self.plan = self.root / 'plan.json'

    def invoke(self, *, args):
        output = io.StringIO()
        client = httpx.Client(base_url=self.config.jira_api_base_url + '/', transport=httpx.MockTransport(self.jira.handle))
        with patch.object(workflow, 'configuration', return_value=self.config), patch.object(workflow, 'client_for', return_value=client), redirect_stdout(output):
            code = cli.main(args)
        result = json.loads(output.getvalue())
        self.assertNotIn('SECRET', output.getvalue())
        return code, result

    def prepare(self, *, issue=None):
        path = self.root / 'draft.json'
        path.write_text(json.dumps(self.draft))
        return self.invoke(args=['prepare', '--draft', str(path), '--save-plan', str(self.plan)] + (['--issue', issue] if issue else []))

    def assert_no_writes(self):
        self.assertTrue(all(method == 'GET' for method, _ in self.jira.requests))

    def test_discover_prepare_execute_feature_points_current_sprint_and_no_replay(self):
        code, info = self.invoke(args=['get-info'])
        self.assertEqual(code, 0, info)
        self.assertEqual(info['effective_defaults']['issue_type']['value'], self.preferences['projects']['ADR']['issue_type'])
        self.assertIn('No workflow graph', info['capabilities']['routing'])
        code, prepared = self.prepare()
        self.assertEqual(code, 0, prepared)
        self.assert_no_writes()
        self.assertEqual(self.plan.stat().st_mode & 0o777, 0o600)
        self.assertTrue(prepared['approval_required'])
        self.assertEqual(prepared['plan']['draft']['sprint']['id'], self.jira.sprints[0]['id'])
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 0, result)
        self.assertEqual(result['outcome'], 'created')
        self.assertEqual(self.jira.actual['customfield_10004'], self.draft['story_points'])
        self.assertEqual(self.jira.transition_posts, ['21'])
        self.assertEqual(len(self.jira.sprint_posts), 1)
        self.assertEqual(self.jira.requests.count(('POST', 'issue')), 1)
        code, replay = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, replay)
        self.assertEqual(self.jira.requests.count(('POST', 'issue')), 1)

    def test_existing_issue_info_and_partial_update_for_normal_types(self):
        for name in ('Feature', 'Refactor', 'Research'):
            with self.subTest(name=name):
                self.jira.types[0]['name'] = name
                self.jira.actual['issuetype']['name'] = name
                self.jira.actual['status'] = copy.deepcopy(self.jira.statuses[0])
                code, info = self.invoke(args=['get-info', self.jira.key])
                self.assertEqual(code, 0, info)
                self.assertEqual(info['current']['details']['type']['name'], name)
                self.assertEqual(len(info['transitions']['transitions']), len(self.jira.transitions))
                self.draft = {'status': 'Development'}
                self.plan = self.root / (name + '.json')
                code, result = self.prepare(issue=self.jira.key)
                self.assertEqual(code, 0, result)
                code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
                self.assertEqual(code, 0, result)
                self.assertEqual(result['outcome'], 'updated')
        self.assertNotIn(('POST', 'issue'), self.jira.requests)

    def test_ambiguous_current_sprint_and_missing_route_never_write(self):
        self.jira.active_ids.add(self.jira.sprints[1]['id'])
        code, result = self.prepare()
        self.assertEqual(code, 1, result)
        self.assertIn('exactly one active sprint', result['message'])
        self.jira.active_ids = {self.jira.sprints[0]['id']}
        self.jira.transitions = []
        self.draft = {'status': 'code'}
        code, result = self.prepare(issue=self.jira.key)
        self.assertEqual(code, 1, result)
        self.assertIn('Cannot establish route', result['message'])
        self.assert_no_writes()

    def test_rollover_binding_and_plan_tampering_rejected_before_writes(self):
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        original = self.plan.read_text()
        self.jira.active_ids = {self.jira.sprints[1]['id']}
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, result)
        self.jira.active_ids = {self.jira.sprints[0]['id']}
        plan = json.loads(original)
        plan['prepared']['payload']['fields']['summary'] = 'Not the approved draft'
        self.plan.write_text(json.dumps(plan))
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, result)
        self.plan.write_text(original)
        self.config.jira_base_url = 'https://different.example'
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, result)
        self.assert_no_writes()

    def test_sprint_failure_reports_created_issue_and_never_recreates(self):
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        self.jira.sprint_failure = 'timeout'
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, result)
        self.assertEqual(result['outcome'], 'partial_failure')
        self.assertEqual(result['key'], self.jira.key)
        self.assertEqual(result['uncertain_operation'], 'sprint_update')
        self.assertIn('remaining_action', result)
        self.assertEqual(self.jira.requests.count(('POST', 'issue')), 1)
        self.assertEqual(len(self.jira.sprint_posts), 1)

    def test_create_unknown_is_claimed_and_does_not_retry(self):
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        self.jira.create_timeout = True
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(result['outcome'], 'unknown', result)
        self.assertEqual(code, 1)
        self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(self.jira.requests.count(('POST', 'issue')), 1)

    def test_invalid_intent_and_preferences_and_no_clobber(self):
        for value in (False, None, {}, []):
            self.draft['status'] = value
            code, result = self.prepare()
            self.assertEqual(code, 1, result)
            self.assert_no_writes()
            self.assertEqual(self.jira.requests, [])
        self.draft['status'] = 'code'
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        original = self.plan.read_bytes()
        code, result = self.prepare()
        self.assertEqual(code, 1, result)
        self.assertEqual(self.plan.read_bytes(), original)
        self.preferences['projects']['ADR']['board'] = '999999'
        self.preferences_path.write_text(json.dumps(self.preferences))
        code, result = self.invoke(args=['get-info'])
        self.assertEqual(code, 1, result)
        self.assertIn('preferred board', result['message'])

    def test_shipped_preferences_schema_matches_runtime_contract(self):
        from jira_ticket.preferences import PREFERENCES_SCHEMA
        schema = Path(__file__).parents[1] / 'assets/preferences.schema.json'
        self.assertEqual(json.loads(schema.read_text()), PREFERENCES_SCHEMA)

    def test_required_transition_fields_and_post_create_missing_route_stop(self):
        for transition in self.jira.transitions:
            transition['fields'] = {'resolution': {'required': True, 'hasDefaultValue': False}}
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, result)
        self.assertEqual(result['outcome'], 'partial_failure')
        self.assertEqual(result['key'], self.jira.key)
        self.assertEqual(self.jira.transition_posts, [])
        self.assertEqual(self.jira.sprint_posts, [])
        self.assertIn('pending_sprint', result)

    def test_invalid_preferences_do_not_silently_fall_back(self):
        for value in ({'version': True, 'projects': {}}, {'version': 1, 'projects': {'ADR': {'board': 6988}}},
                      {'version': 1, 'projects': {}, 'unknown': 'SECRET'}):
            self.preferences_path.write_text(json.dumps(value))
            code, result = self.invoke(args=['get-info'])
            self.assertEqual(code, 1, result)
        self.assertEqual(self.jira.requests, [])

    def test_issue_project_preferences_override_configured_project_not_other_way_round(self):
        self.config.default_project_key_or_id = 'OTHER'
        code, result = self.invoke(args=['get-info', self.jira.key])
        self.assertEqual(code, 0, result)
        self.assertEqual(result['project']['key'], 'ADR')
        self.assertEqual(result['preferences'], self.preferences['projects']['ADR'])
        self.assert_no_writes()

    def test_exact_sprint_update_freezes_preferred_board_with_multiple_boards(self):
        self.jira.boards.append({'id': 8888, 'name': 'Other Scrum board', 'type': 'scrum'})
        for action in ('add', 'remove'):
            self.plan = self.root / (action + '.json')
            self.draft = {'sprint': {'action': action, 'id': self.jira.sprints[0]['id']}}
            code, result = self.prepare(issue=self.jira.key)
            self.assertEqual(code, 0, result)
            self.assertEqual(result['plan']['draft']['board'], self.preferences['projects']['ADR']['board'])
            code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
            self.assertEqual(code, 0, result)
        self.assertNotIn(('POST', 'issue'), self.jira.requests)

    def test_unique_current_sprint_across_boards_freezes_selected_board_for_create(self):
        preferred = self.preferences['projects']['ADR'].pop('board')
        self.preferences_path.write_text(json.dumps(self.preferences))
        self.jira.boards.append({'id': 8888, 'name': 'Inactive Scrum board', 'type': 'scrum'})
        self.jira.board_active = {preferred: {self.jira.sprints[0]['id']}, str(self.jira.boards[1]['id']): set()}
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        self.assertEqual(result['plan']['draft']['board'], preferred)
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 0, result)
        self.assertEqual(result['outcome'], 'created')

    def test_creation_defaults_and_additional_labels_are_approved_and_verified(self):
        for index, labels in enumerate((None, [], [*DEFAULT_CREATE_LABELS, 'security'], ['backend', 'audit'])):
            with self.subTest(labels=labels):
                self.plan = self.root / f'labels-{index}.json'
                self.draft['summary'] = f'Independent label creation {index}'
                if labels is None:
                    self.draft.pop('labels', None)
                else:
                    self.draft['labels'] = labels
                expected = list(dict.fromkeys((*DEFAULT_CREATE_LABELS, *(labels or []))))
                code, preview = self.prepare()
                self.assertEqual(code, 0, preview)
                self.assertEqual(preview['plan']['prepared']['payload']['fields']['labels'], expected)
                code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
                self.assertEqual(code, 0, result)
                self.assertEqual(self.jira.actual['labels'], expected)

    def test_update_labels_are_additive_atomic_and_do_not_inject_creation_defaults(self):
        self.jira.actual['labels'] = ['existing']
        self.draft = {'labels': ['security', 'existing']}
        code, preview = self.prepare(issue=self.jira.key)
        self.assertEqual(code, 0, preview)
        prepared = preview['plan']['prepared']
        self.assertEqual(prepared['requested_fields']['labels'], ['existing', 'security'])
        self.assertNotIn('labels', prepared['payload']['fields'])
        self.assertEqual(prepared['payload']['update']['labels'], [{'add': 'security'}])
        original = self.jira.handle

        def concurrent_label(*, request):
            if request.method == 'PUT' and request.url.path.endswith('/issue/999'):
                self.jira.actual['labels'].append('concurrent')
            return original(request)

        self.jira.handle = lambda request: concurrent_label(request=request)
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 0, result)
        self.assertEqual(set(self.jira.actual['labels']), {'existing', 'security', 'concurrent'})
        self.assertNotIn(DEFAULT_CREATE_LABELS[0], self.jira.actual['labels'])
        self.assertEqual(len(self.jira.puts), 1)

    def test_update_omitted_empty_and_already_present_labels_do_not_write_labels(self):
        self.jira.actual['labels'] = ['existing']
        for index, draft in enumerate(({'summary': 'Changed summary'}, {'labels': []}, {'labels': ['existing']})):
            self.plan = self.root / f'no-label-write-{index}.json'
            self.draft = draft
            before = len(self.jira.puts)
            code, preview = self.prepare(issue=self.jira.key)
            self.assertEqual(code, 0, preview)
            code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
            self.assertEqual(code, 0, result)
            self.assertEqual(self.jira.actual['labels'], ['existing'])
            if 'summary' not in draft:
                self.assertEqual(result['outcome'], 'unchanged')
                self.assertEqual(len(self.jira.puts), before)
            else:
                self.assertEqual(self.jira.puts[-1], {'fields': draft})

    def test_invalid_labels_fail_locally_without_requests(self):
        creation = dict(self.draft)
        for labels in (None, 'MCP', [''], ['two words'], ['tab\there'], ['newline\nhere'], [1], [{}], ['same', 'same']):
            for existing in (False, True):
                with self.subTest(labels=labels, existing=existing):
                    self.draft = {'labels': labels} if existing else creation | {'labels': labels}
                    self.jira.requests.clear()
                    code, result = self.prepare(issue=self.jira.key if existing else None)
                    self.assertEqual(code, 1, result)
                    self.assertEqual(result['errors'][0]['fields'], ['labels'])
                    self.assertEqual(self.jira.requests, [])

    def test_creation_requires_explicit_label_set_operation(self):
        field = next(field for field in self.jira.fields if field['fieldId'] == 'labels')
        for index, operations in enumerate((None, [], 'set', ['add'], ['set', 1])):
            with self.subTest(operations=operations):
                self.plan = self.root / f'label-operation-{index}.json'
                if operations is None:
                    field.pop('operations', None)
                else:
                    field['operations'] = operations
                code, result = self.prepare()
                self.assertEqual(code, 1, result)
                self.assertIn('set operation', result['message'])
                self.assert_no_writes()

    def test_shared_label_schema_and_allowed_values_on_create_and_update(self):
        creation = dict(self.draft)
        cases = [
            ({'schema': {'type': 'array'}}, False),
            ({'schema': {'type': 'array', 'items': 'number'}}, False),
            ({'allowedValues': None}, False),
            ({'allowedValues': []}, False),
            ({'allowedValues': 'security'}, False),
            ({'allowedValues': {}}, False),
            ({'allowedValues': [*DEFAULT_CREATE_LABELS, 'security']}, True),
            ({'allowedValues': [{'value': label} for label in (*DEFAULT_CREATE_LABELS, 'security')]}, True),
        ]
        for existing in (False, True):
            for index, (metadata, valid) in enumerate(cases):
                with self.subTest(existing=existing, metadata=metadata):
                    self.jira = AgentJira()
                    self.plan = self.root / f'shared-label-metadata-{existing}-{index}.json'
                    self.draft = ({} if existing else creation) | {'labels': ['security']}
                    field = (self.jira.edit['labels'] if existing else
                             next(field for field in self.jira.fields if field['fieldId'] == 'labels'))
                    field.update(metadata)
                    code, result = self.prepare(issue=self.jira.key if existing else None)
                    self.assertEqual(code, 0 if valid else 1, result)
                    self.assert_no_writes()

    def test_creation_enforces_present_label_allowed_values_even_when_empty(self):
        field = next(field for field in self.jira.fields if field['fieldId'] == 'labels')
        for index, allowed in enumerate(([], None, 'MCP', {}, ['different-label'])):
            with self.subTest(allowed=allowed):
                self.plan = self.root / f'label-allowed-invalid-{index}.json'
                field['allowedValues'] = allowed
                code, result = self.prepare()
                self.assertEqual(code, 1, result)
                self.assertIn('labels', result['message'].casefold())
                self.assert_no_writes()
        field['allowedValues'] = list(DEFAULT_CREATE_LABELS)
        self.plan = self.root / 'label-allowed-valid.json'
        code, preview = self.prepare()
        self.assertEqual(code, 0, preview)
        self.assertEqual(preview['plan']['prepared']['payload']['fields']['labels'], list(DEFAULT_CREATE_LABELS))
        self.assert_no_writes()
        self.plan = self.root / 'label-allowed-extra.json'
        self.draft['labels'] = ['not-permitted']
        code, result = self.prepare()
        self.assertEqual(code, 1, result)
        self.assert_no_writes()

    def test_label_readback_subset_and_failures_through_creation_and_update(self):
        creation = dict(self.draft)
        for existing in (False, True):
            for mode in ('reordered', 'missing', 'malformed'):
                with self.subTest(existing=existing, mode=mode):
                    self.jira = AgentJira()
                    self.plan = self.root / f'label-readback-{existing}-{mode}.json'
                    target = next(iter(self.jira.targets.values()))
                    self.draft = ({} if existing else creation) | {
                        'labels': ['security'], 'status': 'code', 'story_points': 3,
                        'summary': f'Independent label readback {existing} {mode}',
                        'sprint': {'select': 'current'},
                        'links': [{'type': self.jira.link_catalog['issueLinkTypes'][0]['id'],
                                   'direction': 'outward', 'issue': target['key']}]}
                    if mode == 'reordered':
                        self.draft.pop('links')
                    if existing:
                        self.jira.actual['labels'] = ['preserved']
                        self.jira.edit.pop('customfield_10004')
                    code, preview = self.prepare(issue=self.jira.key if existing else None)
                    self.assertEqual(code, 0, preview)
                    original = self.jira.handle

                    def readback(*, request):
                        response = original(request)
                        wrote = bool(self.jira.puts) if existing else ('POST', 'issue') in self.jira.requests
                        if (wrote and request.method == 'GET' and
                                request.url.path in ('/rest/api/3/issue/999', '/rest/api/3/issue/' + self.jira.key)):
                            body = response.json()
                            if 'labels' not in body['fields']:
                                return response
                            labels = body['fields']['labels']
                            if mode == 'reordered':
                                body['fields']['labels'] = ['automation', *reversed(labels)]
                            elif mode == 'missing':
                                unwanted = 'security' if existing else DEFAULT_CREATE_LABELS[0]
                                body['fields']['labels'] = [label for label in labels if label != unwanted]
                            else:
                                body['fields']['labels'] = 'not-an-array'
                            return httpx.Response(200, json=body)
                        return response

                    self.jira.handle = lambda request: readback(request=request)
                    code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
                    if mode == 'reordered':
                        self.assertEqual(code, 0, result)
                        self.assertIn(result['outcome'], ('created', 'updated'))
                    else:
                        self.assertEqual(code, 1, result)
                        self.assertEqual(result['outcome'], 'partial_failure')
                        self.assertTrue(Path(result['execution_claim']).exists())
                        self.assertEqual(self.jira.sprint_posts, [])
                        self.assertEqual(self.jira.link_posts, [])
                        if existing:
                            self.assertEqual(len(self.jira.puts), 1)
                            self.assertEqual(self.jira.transition_posts, [])
                            self.assertFalse(any(method == 'PUT' and path.endswith('/estimation')
                                                 for method, path in self.jira.requests))

    def test_missing_or_unwritable_label_metadata_prevents_mutation(self):
        self.jira.fields = [field for field in self.jira.fields if field['fieldId'] != 'labels']
        code, result = self.prepare()
        self.assertEqual(code, 1, result)
        self.assert_no_writes()
        self.draft = {'labels': ['security']}
        self.jira.edit['labels']['operations'] = ['set']
        code, result = self.prepare(issue=self.jira.key)
        self.assertEqual(code, 1, result)
        self.assert_no_writes()

    def test_label_write_timeout_is_not_retried_or_followed_by_other_writes(self):
        self.draft = {'labels': ['security'], 'status': 'code'}
        code, preview = self.prepare(issue=self.jira.key)
        self.assertEqual(code, 0, preview)
        self.jira.failure = 'put_timeout'
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, result)
        self.assertEqual(result['outcome'], 'partial_failure')
        self.assertEqual(result['uncertain_operation'], 'field_update')
        self.assertEqual(len(self.jira.puts), 1)
        self.assertEqual(self.jira.transition_posts, [])
        self.assertTrue(Path(result['execution_claim']).exists())

    def test_existing_work_does_not_require_create_permission(self):
        self.jira.deny_create_metadata = True
        code, result = self.invoke(args=['get-info', self.jira.key])
        self.assertEqual(code, 0, result)
        self.draft = {'summary': 'Approved replacement'}
        code, result = self.prepare(issue=self.jira.key)
        self.assertEqual(code, 0, result)
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 0, result)
        self.assertEqual(result['outcome'], 'updated')
        self.assertEqual(self.jira.actual['summary'], self.draft['summary'])
        self.assertNotIn(('GET', 'forbidden_create_metadata'), self.jira.requests)
        self.assertNotIn(('POST', 'issue'), self.jira.requests)

    def test_agile_estimate_fallback_create_and_sprint(self):
        self.jira.estimate = None
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        self.assertEqual(result['plan']['prepared']['post_create_estimate']['board_id'], self.preferences['projects']['ADR']['board'])
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 0, result)
        self.assertEqual(result['outcome'], 'created')
        self.assertEqual(self.jira.actual['customfield_10004'], self.draft['story_points'])
        self.assertEqual(len(self.jira.sprint_posts), 1)

    def test_new_issue_estimation_visibility_recovers_without_repeating_writes(self):
        self.jira.estimate = None
        code, prepared = self.prepare()
        self.assertEqual(code, 0, prepared)
        self.jira.estimation_responses = [404] * len(CREATED_ESTIMATION_RETRY_DELAYS)
        with patch('jira_ticket.core.time.sleep') as sleep:
            code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(sleep.call_args_list, [call(delay) for delay in CREATED_ESTIMATION_RETRY_DELAYS])
        self.assertEqual(code, 0, result)
        self.assertEqual(result['outcome'], 'created')
        self.assertEqual(self.jira.actual['customfield_10004'], self.draft['story_points'])
        self.assertEqual(self.jira.requests.count(('POST', 'issue')), 1)
        self.assertEqual(len(self.jira.sprint_posts), 1)
        estimate_writes = [(method, path) for method, path in self.jira.requests
                           if method == 'PUT' and path.endswith('/estimation')]
        self.assertEqual(len(estimate_writes), 1)

    def test_persistent_estimation_404_retains_claim_and_stops_all_followup_writes(self):
        target = next(iter(self.jira.targets.values()))
        self.draft['links'] = [{'type': self.jira.link_catalog['issueLinkTypes'][0]['id'],
                                'direction': 'outward', 'issue': target['key']}]
        self.jira.estimate = None
        code, prepared = self.prepare()
        self.assertEqual(code, 0, prepared)
        checks = len(CREATED_ESTIMATION_RETRY_DELAYS) + 1
        self.jira.estimation_responses = [404] * (checks + 1)
        with patch('jira_ticket.core.time.sleep') as sleep:
            code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(sleep.call_args_list, [call(delay) for delay in CREATED_ESTIMATION_RETRY_DELAYS])
        self.assertEqual(code, 1, result)
        self.assertEqual(result['outcome'], 'partial_failure')
        self.assertEqual(result['failed_step'], 'estimate_precheck')
        self.assertEqual(result['key'], self.jira.key)
        self.assertTrue(result['link'].endswith('/' + self.jira.key))
        self.assertIn(self.preferences['projects']['ADR']['board'], result['message'])
        self.assertIn('Jira created the ticket successfully', result['message'])
        self.assertIn(f'{checks} read-only checks', result['message'])
        self.assertIn(f'{sum(CREATED_ESTIMATION_RETRY_DELAYS):g} seconds of waiting', result['message'])
        self.assertIn('while Jira updates its indexes', result['message'])
        self.assertIn('cause is unconfirmed', result['message'])
        self.assertIn('No estimate write', result['message'])
        self.assertIn('Wait a few seconds, then recheck', result['message'])
        self.assertIn('do not rerun creation', result['message'])
        self.assertIn('pending_sprint', result)
        self.assertEqual(self.jira.requests.count(('GET', 'estimation_unavailable')), checks)
        self.assertEqual([(method, path) for method, path in self.jira.requests if method != 'GET'],
                         [('POST', 'issue')])
        claim = Path(result['execution_claim'])
        receipt = claim.with_name(claim.name.replace('.claim.json', '.receipt.json'))
        self.assertTrue(claim.exists())
        saved = json.loads(receipt.read_text())
        self.assertEqual(saved['failed_step'], 'estimate_precheck')
        self.assertEqual(saved['remaining_action'], result['remaining_action'])
        self.assertIn('Wait a few seconds, then recheck', result['remaining_action'])
        self.assertIn('read-only', result['remaining_action'])
        self.assertIn('new remaining-work plan', result['remaining_action'])
        self.assertIn('explicit approval before any estimate, transition, link or sprint mutation',
                      result['remaining_action'])
        self.assertNotIn('Manually', result['remaining_action'])
        self.assertEqual(result['links'][0]['status'], 'pending')
        self.assertEqual(result['links'][0]['issue']['key'], target['key'])
        self.assertEqual(saved['links'], result['links'])
        self.assertEqual(saved['pending_sprint'], result['pending_sprint'])
        code, replay = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, replay)
        self.assertEqual(self.jira.requests.count(('POST', 'issue')), 1)

    def test_estimation_permission_timeout_and_postwrite_404_are_not_retried(self):
        for failure in (403, 'timeout', 'postwrite'):
            with self.subTest(failure=failure):
                self.plan = self.root / (str(failure) + '.json')
                self.draft['summary'] = 'Independent estimation failure: ' + str(failure)
                self.jira.estimate = None
                code, prepared = self.prepare()
                self.assertEqual(code, 0, prepared)
                self.jira.requests.clear()
                self.jira.estimation_responses = [200, 404] if failure == 'postwrite' else [failure, 200]
                with patch('jira_ticket.core.time.sleep') as sleep:
                    code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
                sleep.assert_not_called()
                self.assertEqual(code, 1, result)
                self.assertEqual(result['failed_step'],
                                 'estimate_verification' if failure == 'postwrite' else 'estimate_precheck')
                self.assertEqual(self.jira.requests.count(('GET', 'estimation_unavailable')), 1)
                self.assertEqual(self.jira.requests.count(('POST', 'issue')), 1)
                writes = [(method, path) for method, path in self.jira.requests
                          if method == 'PUT' and path.endswith('/estimation')]
                self.assertEqual(len(writes), 1 if failure == 'postwrite' else 0)
                self.jira.estimation_responses = []

    def test_existing_issue_estimation_404_is_not_retried(self):
        self.jira.edit.pop('customfield_10004')
        self.draft = {'story_points': 3}
        self.jira.estimation_responses = [404, 404]
        with patch('jira_ticket.core.time.sleep') as sleep:
            code, result = self.prepare(issue=self.jira.key)
        self.assertEqual(code, 1, result)
        self.assertIn('HTTP 404', result['message'])
        self.assertEqual(self.jira.requests.count(('GET', 'estimation_unavailable')), 1)
        sleep.assert_not_called()
        self.assert_no_writes()
        self.assertFalse(self.plan.exists())

    def test_sprint_automation_drift_is_partial_with_refreshed_canonical_identity(self):
        for name, value in (('summary', 'Automation changed summary'), ('status', self.jira.statuses[0])):
            with self.subTest(field=name):
                self.plan = self.root / (name + '.json')
                self.draft['summary'] = 'Independent automation scenario: ' + name
                self.jira.sprint_automation = (name, value)
                code, result = self.prepare()
                self.assertEqual(code, 0, result)
                previous_creates = self.jira.requests.count(('POST', 'issue'))
                code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
                self.assertEqual(code, 1, result)
                self.assertEqual(result['outcome'], 'partial_failure')
                self.assertEqual(result['failed_step'], 'final_verification')
                self.assertEqual(result['key'], self.jira.key)
                self.assertTrue(result['link'].endswith('/' + self.jira.key))
                self.assertTrue(Path(result['execution_claim']).exists())
                self.assertEqual(self.jira.requests.count(('POST', 'issue')), previous_creates + 1)
                # Reset fake canonical alias and memberships for the next independent creation.
                self.jira.key = 'ADR-999'
                self.jira.actual[self.jira.sprint_field] = [copy.deepcopy(self.jira.sprints[2])]

    def test_malformed_metadata_fails_specifically_without_writes(self):
        for kind in ('project', 'status', 'board'):
            self.jira.metadata_error = kind
            for args in (['get-info'], None):
                code, result = self.prepare() if args is None else self.invoke(args=args)
                self.assertEqual(code, 1, result)
                self.assertIn('metadata', result['message'])
                self.assertNotIn('Configuration, input', result['message'])
                self.assert_no_writes()

    def test_plan_and_execution_claim_persistence_failures_prevent_writes(self):
        self.plan = self.root / 'missing' / 'plan.json'
        code, result = self.prepare()
        self.assertEqual(code, 1, result)
        self.assert_no_writes()
        self.plan = self.root / 'plan.json'
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        real_open = os.open
        def fail_claim(path, *args, **kwargs):
            if str(path).endswith('.claim.json'):
                raise OSError('SECRET')
            return real_open(path, *args, **kwargs)
        with patch('os.open', side_effect=fail_claim):
            code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, result)
        self.assert_no_writes()

    def test_receipt_failure_preserves_result_claim_and_replay_protection(self):
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        real_open = os.open
        def fail_receipt(path, *args, **kwargs):
            if str(path).endswith('.receipt.json'):
                raise OSError('SECRET')
            return real_open(path, *args, **kwargs)
        with patch('os.open', side_effect=fail_receipt):
            code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 0, result)
        self.assertEqual(result['outcome'], 'created')
        self.assertEqual(result['key'], self.jira.key)
        self.assertIn('receipt_error', result)
        self.assertTrue(Path(result['execution_claim']).exists())
        code, result = self.invoke(args=['execute', '--plan', str(self.plan)])
        self.assertEqual(code, 1, result)
        self.assertEqual(self.jira.requests.count(('POST', 'issue')), 1)


if __name__ == '__main__':
    unittest.main()
