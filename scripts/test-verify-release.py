"""Verify approval and build rechecks with public API response fixtures."""

from datetime import datetime, timezone
import json
from hashlib import sha256
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch


SCRIPT = runpy.run_path(str(Path(__file__).with_name('verify-release.py')))


class VerifyReleaseTests(unittest.TestCase):
	def setUp(self):
		self.contract = SCRIPT['request_contract']()
		self.prefix = self.contract['PREFIX']
		api_url = self.contract['API_URL']
		repository = dict(id=self.contract['REPO_ID'], full_name=self.contract['REPO'])
		owner = dict(id=self.contract['OWNER_ID'])
		bot = self.contract['BOT']
		self.revision, self.head = 'a' * 40, 'b' * 40
		self.digest = 'sha256:' + 'c' * 64
		self.data = dict(run_id='123', attempt='2', revision=self.revision, digest=self.digest,
			proposed_version='v2026.12.15', claim='d' * 32, manifest_digest='e' * 64,
			changelog='- Fix résumé playback.')
		title, body, text = self.contract['render'](self.data)
		thread_time = '2026-12-15T20:00:00Z'
		reaction_time = '2026-12-15T23:01:00Z'
		self.inputs = dict(run_id='123', attempt='2', revision=self.revision, digest=self.digest,
			issue_number='9', comment_id='45', reaction_id='78', version='v2026.12.16')
		record = dict(self.inputs, title=title, body=body, comment=text, issue_id=31,
			issue_number=9, comment_id=45, reaction_id=78, issue_created_at=thread_time,
			comment_created_at=thread_time, created_at=reaction_time)
		self.inputs['approval_digest'] = sha256(json.dumps(record, sort_keys=True,
			separators=(',', ':'), allow_nan=False).encode()).hexdigest()
		issue_url = f'{api_url}/issues/9'
		self.issue = dict(number=9, id=31, node_id='I_1', title=title, body=body,
			state='open', url=issue_url, repository_url=api_url, user=bot, created_at=thread_time)
		self.comment = dict(id=45, node_id='IC_1', body=text, url=f'{api_url}/issues/comments/45',
			issue_url=issue_url, user=bot, created_at=thread_time, updated_at=thread_time)
		self.issue_edits = dict(__typename='Issue', id='I_1', body=body, lastEditedAt=None,
			userContentEdits=dict(totalCount=0), timelineItems=dict(totalCount=0), title=title, state='OPEN')
		self.comment_edits = dict(__typename='IssueComment', id='IC_1', body=text, lastEditedAt=None,
			userContentEdits=dict(totalCount=0), issue=dict(id='I_1'))
		self.reaction = dict(id=78, content='+1', user=owner, created_at=reaction_time)
		self.reactions = [self.reaction]
		workflow = self.contract['WORKFLOW']
		self.run = dict(id=123, run_attempt=2, workflow_id=self.contract['WORKFLOW_ID'], path=workflow,
			head_sha=self.revision, head_branch='main', event='push', status='completed',
			conclusion='success', repository=repository, head_repository=repository, actor=owner, triggering_actor=owner)
		jobs = [dict(id=index, name=name, run_id=123, run_attempt=2, head_sha=self.revision,
			head_branch='main', status='completed', conclusion='success')
			for index, name in enumerate(sorted(self.contract['JOBS']), 10)]
		publish = next(job for job in jobs if job['name'] == 'publish')
		publish['steps'] = [dict(name='Publish the tested image to GHCR', status='completed', conclusion='success')]
		attempt = f'{self.prefix}/actions/runs/123/attempts/2'
		self.log_path = f"{self.prefix}/actions/jobs/{publish['id']}/logs"
		timestamp = '2026-12-15T07:11:12Z '
		header = f"{timestamp}The push refers to repository [{self.contract['IMAGE']}]\n"
		log = ''.join(f'{header}{timestamp}{tag}: digest: {self.digest} size: 3267\n'
			for tag in ('build-123-2', 'edge'))
		self.comparison = dict(status='ahead', merge_base_commit=dict(sha=self.revision))
		self.main = dict(ref='refs/heads/main', object=dict(type='commit', sha=self.head))
		self.reaction_path = f'{self.prefix}/issues/comments/45/reactions?content=%2B1&per_page=100&page='
		self.records = {
			f'{self.prefix}/issues/9': self.issue,
			f'{self.prefix}/issues/comments/45': self.comment,
			self.reaction_path + '1': self.reactions,
			self.prefix: repository,
			attempt: self.run,
			f'{self.prefix}/actions/runs/123/attempts/3': self.run,
			f'{attempt}/jobs?per_page=20': dict(total_count=len(jobs), jobs=jobs),
			f'{self.prefix}/contents/{workflow}?ref={self.revision}':
				dict(sha=self.contract['WORKFLOW_BLOB'], path=workflow, type='file'),
			self.log_path: log.encode(),
			f'{self.prefix}/git/ref/heads/main': self.main,
			f'{self.prefix}/compare/{self.revision}...{self.head}?per_page=1': self.comparison,
		}

	def read(self, path, payload=None, *, raw=False):
		if path == 'graphql':
			self.assertEqual(payload['variables'], dict(issue='I_1', comment='IC_1'))
			return dict(data=dict(issue=self.issue_edits, comment=self.comment_edits))
		self.assertIsNone(payload)
		self.assertEqual(raw, path == self.log_path)
		return self.records[path]

	def verify(self):
		return SCRIPT['verify'](self.inputs, self.contract, self.read, main_sha=self.head,
			now=datetime(2026, 12, 16, tzinfo=timezone.utc))

	def test_exact_approval_promotes_its_build_with_the_berlin_date(self):
		self.assertEqual(self.verify(), dict(revision=self.revision, digest=self.digest,
			changelog=self.data['changelog'], version='v2026.12.16', approved_date='2026-12-16'))

	def test_rejects_reaction_from_another_actor_or_replaced_after_binding(self):
		for replacement in (dict(user=dict(id=42)), dict(id=79),
			dict(created_at='2026-12-15T23:02:00Z'), dict(created_at='2026-12-15T20:00:00Z'),
			dict(created_at='2026-12-16T00:01:00Z')):
			with self.subTest(replacement=replacement), patch.dict(self.reaction, replacement), self.assertRaises(ValueError):
				self.verify()

	def test_reaction_on_a_later_page_is_verified(self):
		other = [dict(id=index, content='+1', user=dict(id=index)) for index in range(1000, 1100)]
		with patch.dict(self.records, {self.reaction_path + '1': other, self.reaction_path + '2': self.reactions}):
			self.assertEqual(self.verify()['approved_date'], '2026-12-16')
			self.reactions.append(dict(self.reaction, id=79))
			with self.assertRaisesRegex(ValueError, 'ambiguous'):
				self.verify()

	def test_rejects_edited_rest_and_graphql_content(self):
		for record, key, value in (
			(self.issue_edits, 'timelineItems', dict(totalCount=1)),
			(self.comment_edits, 'userContentEdits', dict(totalCount=1)),
			(self.comment, 'updated_at', '2026-12-15T20:01:00Z'),
			(self.comment, 'issue_url', self.issue['url'] + '1'),
			(self.issue, 'state', 'closed'),
		):
			with self.subTest(key=key), patch.dict(record, {key: value}), self.assertRaises(ValueError):
				self.verify()

	def test_rejects_substituted_issue_identity_or_changelog_even_when_edit_history_is_clean(self):
		with patch.dict(self.issue, id=32), self.assertRaisesRegex(ValueError, 'controller binding'):
			self.verify()
		changed = self.comment['body'].replace('playback', 'gallery')
		with patch.dict(self.comment, body=changed), patch.dict(self.comment_edits, body=changed):
			with self.assertRaisesRegex(ValueError, 'controller binding'):
				self.verify()

	def test_rejects_wrong_version_or_digest_and_wrong_attempt(self):
		for key, value in (('version', 'v2026.12.15'), ('version', 'v2026.12.16.2'),
			('digest', 'sha256:' + 'f' * 64), ('attempt', '3')):
			with self.subTest(key=key, value=value), patch.dict(self.inputs, {key: value}), self.assertRaises(ValueError):
				self.verify()

	def test_rejects_changed_run_proof_or_main(self):
		for record, key, value in ((self.run, 'run_attempt', 3), (self.main['object'], 'sha', self.revision),
			(self.comparison, 'status', 'diverged'),
			(self.records, self.log_path, self.records[self.log_path].replace(b'c' * 64, b'f' * 64))):
			with self.subTest(key=key), patch.dict(record, {key: value}), self.assertRaises(ValueError):
				self.verify()


if __name__ == '__main__':
	unittest.main()
