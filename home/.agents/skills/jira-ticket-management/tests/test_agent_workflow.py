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
from unittest.mock import patch

import httpx
from jira_ticket import cli, workflow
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

    def handle(self, request):
        path = request.url.path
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
