"""Exercise the request workflow's inline Python without making GitHub writes."""

from pathlib import Path
import textwrap
import unittest
from unittest.mock import patch


WORKFLOW = Path(__file__).resolve().parents[1] / '.github/workflows/request-release.yml'


def load_script():
	text = WORKFLOW.read_text()
	source = text.split("python3 - <<'PY'\n", 1)[1].rsplit('\n          PY', 1)[0]
	module = {'__name__': 'request_release_test'}
	exec(compile(textwrap.dedent(source), str(WORKFLOW), 'exec'), module)
	return module


class RequestTests(unittest.TestCase):
	def setUp(self):
		self.script = load_script()
		self.data = dict(claim='a' * 32, manifest_digest='b' * 64, run_id='123', attempt='2', revision='c' * 40,
			digest='sha256:' + 'd' * 64, proposed_version='v2026.12.15', changelog='- Fix playback.')
		self.prefix = self.script['PREFIX']
		self.api_url = self.script['API_URL']
		self.title, self.body, self.text = self.script['render'](self.data)
		created = '2026-12-15T07:11:12Z'
		self.issue = dict(number=9, id=31, node_id='I_1', title=self.title, body=self.body, state='open',
			url=f'{self.api_url}/issues/9', repository_url=self.api_url, user=self.script['BOT'], created_at=created)
		self.comment = dict(id=45, node_id='IC_1', body=self.text, url=f'{self.api_url}/issues/comments/45',
			issue_url=self.issue['url'], user=self.script['BOT'], created_at=created, updated_at=created)
		self.issue_edits = dict(__typename='Issue', id='I_1', body=self.body, lastEditedAt=None,
			userContentEdits=dict(totalCount=0), timelineItems=dict(totalCount=0), title=self.title, state='OPEN')
		self.comment_edits = dict(__typename='IssueComment', id='IC_1', body=self.text, lastEditedAt=None,
			userContentEdits=dict(totalCount=0), issue=dict(id='I_1'))
		self.issues = []
		self.comments = []
		self.repository_comments = []
		self.writes = []

	def read(self, path, payload=None):
		if path == 'graphql':
			self.assertEqual(payload['variables'], dict(issue='I_1', comment='IC_1'))
			return dict(data=dict(issue=self.issue_edits, comment=self.comment_edits))
		if path == f'{self.prefix}/issues?state=all&per_page=100&page=1':
			return self.issues
		if path == f'{self.prefix}/issues/9/comments?per_page=100&page=1':
			return self.comments
		if path == f'{self.prefix}/issues/comments?per_page=100&page=1':
			return self.repository_comments
		self.writes.append((path, payload))
		if path == f'{self.prefix}/issues' and payload == dict(title=self.title, body=self.body):
			self.issues.append(self.issue)
			return self.issue
		if path == f'{self.prefix}/issues/9/comments' and payload == dict(body=self.text):
			self.comments.append(self.comment)
			self.repository_comments.append(self.comment)
			return self.comment
		self.fail(f'Unexpected GitHub call: {path}')

	def request(self, dispatch_attempt=1):
		with patch.dict(self.script, verified_publish=lambda data, read: None):
			return self.script['request'](self.data, self.read, dispatch_attempt=dispatch_attempt)

	def test_render_binds_candidate(self):
		title, body, comment = self.title, self.body, self.text
		self.assertEqual(title, f"Mediatheka release request: {self.data['proposed_version']} ({self.data['claim']})")
		self.assertEqual(body, f"Request `{self.data['claim']}`\n\nSee the bot’s approval comment for the candidate and changelog.")
		self.assertEqual(comment.splitlines()[0], f"Request `{self.data['claim']}`")
		self.assertIn(f"- Manifest SHA-256 `{self.data['manifest_digest']}`\n", comment)
		self.assertTrue(comment.endswith('## Changelog\n\n- Fix playback.'))

	def test_failed_validation_cannot_write(self):
		for key, value in (('claim', 'A' * 32), ('attempt', '00'), ('revision', 'main'),
			('proposed_version', 'v2026.02.29'), ('changelog', "A change\nRequest `another`")):
			with self.subTest(key=key), patch.dict(self.data, {key: value}), self.assertRaises(ValueError):
				self.request()
		self.assertEqual(self.writes, [])

	def test_create_and_recover_exact_request(self):
		created = self.request()
		self.assertEqual(len(self.writes), 2)
		self.assertEqual(created['comment_id'], 45)
		self.writes.clear()
		self.assertEqual(self.request(dispatch_attempt=2), created)
		self.assertEqual(self.writes, [])

	def test_existing_partial_or_ambiguous_request_cannot_write(self):
		self.issues[:] = [self.issue]
		with self.assertRaisesRegex(ValueError, 'exactly one bot'):
			self.request()
		self.issues.append(dict(self.issue, id=32))
		with self.assertRaisesRegex(ValueError, 'Multiple issues'):
			self.request()
		self.assertEqual(self.writes, [])

	def test_matching_text_does_not_hide_edits(self):
		self.issues[:] = [self.issue]
		self.comments[:] = [self.comment]
		self.repository_comments[:] = [self.comment]
		for record in (self.issue_edits, self.comment_edits):
			with patch.dict(record, userContentEdits=dict(totalCount=1)), self.assertRaisesRegex(ValueError, 'edited'):
				self.request()
		self.assertEqual(self.writes, [])

	def test_orphaned_claim_on_a_bot_comment_blocks_creation(self):
		self.issues[:] = [dict(self.issue, title='Renamed issue', body='Edited issue body')]
		self.repository_comments[:] = [self.comment]
		with self.assertRaisesRegex(ValueError, 'unmatched bot comment'):
			self.request()
		self.assertEqual(self.writes, [])

	def test_duplicate_or_unbound_repository_comment_blocks_recovery(self):
		self.issues[:] = [self.issue, dict(self.issue, number=10, id=32, title='Renamed', body='Edited')]
		self.comments[:] = [self.comment]
		other = dict(self.comment, id=46, issue_url=f'{self.api_url}/issues/10')
		for candidates in ([self.comment, other], [other], [dict(self.comment, issue_url=other['issue_url'])], []):
			self.repository_comments[:] = candidates
			with self.subTest(candidates=candidates), self.assertRaisesRegex(ValueError, 'repository-wide bot comment'):
				self.request(dispatch_attempt=2)
		self.assertEqual(self.writes, [])

	def test_rerun_cannot_create_a_missing_request(self):
		with self.assertRaisesRegex(ValueError, 'rerun cannot create'):
			self.request(dispatch_attempt=2)
		self.assertEqual(self.writes, [])

	def test_publish_verification_binds_source_run_attempt_and_digest(self):
		repo = dict(id=self.script['REPO_ID'], full_name=self.script['REPO'])
		actor = dict(id=self.script['OWNER_ID'])
		workflow = self.script['WORKFLOW']
		revision = self.data['revision']
		run = dict(id=123, run_attempt=2, workflow_id=self.script['WORKFLOW_ID'], path=workflow, head_sha=revision,
			head_branch='main', event='push', status='completed', conclusion='success', repository=repo,
			head_repository=repo, actor=actor, triggering_actor=actor)
		jobs = [dict(id=index, name=name, run_id=123, run_attempt=2, head_sha=revision,
			head_branch='main', status='completed', conclusion='success')
			for index, name in enumerate(sorted(self.script['JOBS']), 10)]
		publish = next(job for job in jobs if job['name'] == 'publish')
		step = dict(name='Publish the tested image to GHCR', status='completed', conclusion='success')
		publish['steps'] = [step]
		root = f'{self.prefix}/actions/runs/123/attempts/2'
		logs = f"{self.prefix}/actions/jobs/{publish['id']}/logs"
		timestamp = '2026-12-15T07:11:12Z '
		header = f"{timestamp}The push refers to repository [{self.script['IMAGE']}]\n"
		digest = self.data['digest']
		log = ''.join(f'{header}{timestamp}{tag}: digest: {digest} size: 3267\n' for tag in ('build-123-2', 'edge'))
		records = {self.prefix: repo, root: run, f'{root}/jobs?per_page=20': dict(total_count=len(jobs), jobs=jobs),
			f'{self.prefix}/contents/{workflow}?ref={revision}': dict(sha=self.script['WORKFLOW_BLOB'], path=workflow, type='file'),
			logs: log.encode()}

		def read(path, *, raw=False):
			self.assertEqual(raw, path == logs)
			return records[path]

		verify = self.script['verified_publish']
		verify(self.data, read)
		for obj, key, value in ((run, 'id', 124), (run, 'run_attempt', 1), (run, 'head_sha', 'e' * 40),
			(publish, 'run_attempt', 1), (step, 'conclusion', 'skipped'), (self.data, 'digest', 'sha256:' + 'e' * 64)):
			with self.subTest(key=key), patch.dict(obj, {key: value}), self.assertRaises(ValueError):
				verify(self.data, read)

	def test_pushes_must_bind_the_run_tag_and_edge_to_the_requested_digest(self):
		prefix = b'2026-12-15T07:11:12.123Z '
		image = self.script['IMAGE'].encode()
		digest = self.data['digest'].encode()
		head = prefix + b'The push refers to repository [' + image + b']\n'
		build = prefix + b'build-123-2: digest: ' + digest + b' size: 3267\n'
		edge = prefix + b'edge: digest: ' + digest + b' size: 3267\n'
		log = head + build + head + edge
		self.script['verify_pushes'](log, 'build-123-2', self.data['digest'])
		for rejected in (log + head + build, head + build, log.replace(image, b'ghcr.io/example/image')):
			with self.subTest(log=rejected), self.assertRaises(ValueError):
				self.script['verify_pushes'](rejected, 'build-123-2', self.data['digest'])


if __name__ == '__main__':
	unittest.main()
