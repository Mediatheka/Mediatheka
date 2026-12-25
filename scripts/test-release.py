import importlib.util
import contextlib
import io
import json
import os
import pathlib
import re
import subprocess
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('release', ROOT / 'scripts/release.py')
RELEASE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RELEASE)

PRIOR, PRIOR_SHA, PRIOR_DIGEST = 'v2026.12.17', 'a' * 40, 'sha256:' + '1' * 64
EDGE, SHA, DIGEST = 'v2026.12.21-edge.200', 'b' * 40, 'sha256:' + '2' * 64
NEWER, NEWER_SHA, NEWER_DIGEST = 'v2026.12.22-edge.300', 'c' * 40, 'sha256:' + '3' * 64
HISTORY = [PRIOR_SHA, SHA, NEWER_SHA]
BOT = {'id': RELEASE.BOT}
VERSION = 'v2026.12.23'
NOTES = f'''## Changes in Mediatheka/Mediatheka

Since [v2026.12.17](https://github.com/Mediatheka/Mediatheka/releases/tag/v2026.12.17) on stable.

1 commit — features (1).

### Features

- `add ˋshowsˋ for ＠everyone` [bbbbbbbbbbbb](https://github.com/Mediatheka/Mediatheka/commit/{SHA})

Verified edge [{EDGE}](https://github.com/Mediatheka/Mediatheka/releases/tag/{EDGE}).

Container image ghcr.io/mediatheka/mediatheka@{DIGEST}'''


class GitHub:
	"""GitHub and the registry with the state a release reads and changes."""

	def __init__(self):
		self.writes = []
		self.fail_before = self.fail_after = None
		self.issues = {}
		self.clock = 0
		self.release_lag = self.lookup_lag = self.tag_lag = self.issue_lag = 0
		self.listed_at = {}
		self.tags = {PRIOR: PRIOR_SHA}
		self.images = {PRIOR: PRIOR_DIGEST, 'latest': PRIOR_DIGEST}
		self.releases = {PRIOR: dict(tag_name=PRIOR, draft=False, prerelease=False, author=BOT, body='')}
		self.runs = {}
		self.add_edge(EDGE, SHA, DIGEST)
		RELEASE.gh, RELEASE.image, RELEASE.tag_image, RELEASE.sleep = self.gh, self.images.get, self.tag_image, self.sleep

	def sleep(self, seconds):
		self.clock += seconds

	def listed(self, name):
		return self.listed_at.get(name, 0) <= self.clock

	def add_edge(self, tag, sha, digest):
		run = tag.rsplit('.', 1)[1]
		self.tags[tag] = sha
		self.images[f'build-{run}-1'] = self.images['edge'] = digest
		self.runs[f'{run}/attempts/1'] = dict(workflow_id=RELEASE.CI_WORKFLOW, event='push', head_branch='main',
			conclusion='success', head_sha=sha, head_repository={'full_name': RELEASE.REPO})
		self.releases[tag] = dict(tag_name=tag, draft=False, prerelease=True, author=BOT,
			body=f'Notes\n\nCI build {RELEASE.URL}/actions/runs/{run}/attempts/1\nContainer image {RELEASE.IMAGE}@{digest}')

	def write(self, name, change):
		if self.fail_before == name:
			raise OSError('Interrupted')
		self.writes.append(name)
		result = change()
		if self.fail_after == name:
			raise OSError('Response lost')
		return result

	def tag_image(self, tag, digest):
		self.write('latest' if tag == 'latest' else 'dated', lambda: self.images.update({tag: digest}))

	def create_issue(self, payload):
		number = 40 + len(self.issues)
		self.issues[number] = dict(payload, number=number, state='open', html_url=f'{RELEASE.URL}/issues/{number}',
			author=RELEASE.BOT, user=BOT, edited=None, events=[], reactions=[], comments=[], closed_by=None)
		self.listed_at[number] = self.clock + self.issue_lag
		return self.issues[number]

	def create_release(self, payload):
		tag = payload['tag_name']
		if tag in self.releases or payload['make_latest'] != 'true':
			raise AssertionError('Expected one new release that becomes the latest')
		if tag not in self.tags:
			self.tags[tag] = payload['target_commitish']
			self.listed_at[f'refs/tags/{tag}'] = self.clock + self.tag_lag
		self.listed_at[tag] = self.clock + self.release_lag
		self.listed_at[f'releases/tags/{tag}'] = self.clock + self.lookup_lag
		self.releases[tag] = dict(payload, draft=False, prerelease=False, author=BOT)

	def compare(self, base, head):
		base, head = (HISTORY.index(self.tags.get(ref, NEWER_SHA if ref == 'main' else ref)) for ref in (base, head))
		commits = [dict(sha=sha, commit={'message': 'add `shows`\nfor @everyone\n\nDetails'}) for sha in HISTORY[base + 1:head + 1]]
		return dict(status='ahead' if base < head else 'behind' if base > head else 'identical',
			total_commits=len(commits), commits=commits)

	def gh(self, path, *args, payload=None):
		if path == 'graphql':
			issue = self.issues[int(args[-1].removeprefix('number='))]
			reactions = issue['reactions']
			return [{'data': {'repository': {'issue': dict(title=issue['title'], body=issue['body'],
				state=issue['state'].upper(), lastEditedAt=issue['edited'], author={'databaseId': issue['author']},
				timelineItems={'nodes': issue['events']}, reactions={'nodes': [dict(createdAt=at, user={'databaseId': user})
					for user, at in reactions[start:start + 100]]})}}} for start in range(0, len(reactions) or 1, 100)]
		path = path.removeprefix(f'repos/{RELEASE.REPO}/')
		if payload is not None:
			json.dumps(payload)
			if path == 'issues':
				return self.write('request', lambda: self.create_issue(payload))
			if path == 'releases':
				return self.write('release', lambda: self.create_release(payload))
			if path.endswith('/comments'):
				return self.write('comment', lambda: self.issues[int(path.split('/')[1])]['comments'].append(dict(payload, user=BOT)))
			if args[:2] != ('--method', 'PATCH'):
				raise AssertionError(f'Unexpected write to {path}')
			return self.write('close', lambda: self.issues[int(path.removeprefix('issues/'))].update(payload, closed_by=BOT))
		path = re.sub(r'[?&]per_page=\d+', '', path)
		if path.startswith('compare/'):
			result = self.compare(*path.removeprefix('compare/').split('...'))
		elif path.startswith('git/matching-refs/tags/'):
			result = [dict(ref=f'refs/tags/{tag}', object=dict(type='commit', sha=sha)) for tag, sha in self.tags.items()
				if tag.startswith(path.removeprefix('git/matching-refs/tags/')) and self.listed(f'refs/tags/{tag}')]
		elif path == 'releases':
			result = [release for tag, release in self.releases.items() if self.listed(tag)]
		elif path == 'issues?state=open':
			result = [issue for issue in self.issues.values() if issue['state'] == 'open' and self.listed(issue['number'])]
		elif path.startswith('issues?state=all'):
			# Everything, as if GitHub ignored the creator filter.
			result = [{key: value for key, value in issue.items() if key != 'closed_by'} for issue in self.issues.values()
				if self.listed(issue['number'])]
		elif path.endswith('/comments'):
			result = self.issues[int(path.split('/')[1])]['comments']
		elif path.startswith('issues/'):
			result = self.issues[int(path.removeprefix('issues/'))]
		elif path.startswith('releases/tags/'):
			result = self.releases.get(path.removeprefix('releases/tags/'))
			if not result or result['draft'] or not self.listed(path):
				raise subprocess.CalledProcessError(1, 'gh', '{"message":"Not Found","status":"404"}')
		else:
			result = self.runs[path.removeprefix('actions/runs/')]
		return [result] if '--slurp' in args else result


class ReleaseTests(unittest.TestCase):
	def setUp(self):
		self.github = GitHub()

	def request(self, edge=EDGE, approved='2026-12-23T10:00:00Z'):
		RELEASE.request(edge)
		number = max(self.github.issues)
		if approved:
			self.github.issues[number]['reactions'] = [(RELEASE.MAINTAINER, approved)]
		self.github.writes.clear()
		return number

	def refuse(self, action, *args, message):
		with self.assertRaisesRegex(ValueError, message):
			action(*args)
		self.assertEqual(self.github.writes, [])

	def stable(self):
		return [tag for tag in self.github.releases if re.fullmatch(RELEASE.STABLE, tag)]

	def test_request_names_the_exact_build_and_its_notes(self):
		self.assertIn('issues/40', RELEASE.request(EDGE))
		issue = self.github.issues[40]
		self.assertEqual(issue['title'], f'Release {EDGE}')
		self.assertIn(f'- Commit `{SHA}`\n- Image `{DIGEST}`\n\n{NOTES}', issue['body'])
		self.assertEqual(self.github.writes, ['request'])

	def test_promotes_the_approved_image_with_the_requested_notes(self):
		number = self.request()
		self.assertIn(VERSION, RELEASE.promote(str(number)))
		self.assertEqual(self.github.writes, ['dated', 'release', 'latest', 'close'])
		self.assertEqual((self.github.images[VERSION], self.github.images['latest']), (DIGEST, DIGEST))
		self.assertEqual(self.github.tags[VERSION], SHA)
		release = self.github.releases[VERSION]
		self.assertEqual((release['name'], release['body']), (f'Mediatheka {VERSION}', NOTES))
		self.github.writes.clear()
		self.refuse(RELEASE.promote, str(number), message='is closed')
		self.refuse(RELEASE.request, EDGE, message='already stable')

	def test_newer_edge_does_not_change_what_is_approved(self):
		number = self.request()
		self.github.add_edge(NEWER, NEWER_SHA, NEWER_DIGEST)
		RELEASE.promote(str(number))
		self.assertEqual((self.github.tags[VERSION], self.github.images['latest']), (SHA, DIGEST))

	def test_version_is_the_berlin_approval_date_with_a_daily_counter(self):
		for approved, taken, expected in (
			('2026-12-23T22:59:59Z', (), 'v2026.12.23'),
			('2026-12-23T23:00:00Z', (), 'v2026.12.24'),
			('2026-07-01T22:00:00Z', (), 'v2026.07.02'),
			('2026-12-23T10:00:00Z', ('v2026.12.23',), 'v2026.12.23.1'),
			('2026-12-23T10:00:00Z', ('v2026.12.23', 'v2026.12.23.9', 'v2026.12.23.10'), 'v2026.12.23.11'),
			('2026-12-23T10:00:00Z', ('v2026.12.23.1',), 'v2026.12.23.2'),
		):
			with self.subTest(approved=approved, taken=taken):
				self.github = GitHub()
				number = self.request(approved=approved)
				self.github.tags.update(dict.fromkeys(taken, PRIOR_SHA))
				RELEASE.promote(str(number))
				self.assertEqual(self.stable(), [PRIOR, expected])

	def test_refuses_anything_but_the_untouched_request_approved_by_the_maintainer(self):
		for name, change in {
			'missing or withdrawn': dict(reactions=[]),
			'foreign approval': dict(reactions=[(7, '2026-12-23T10:00:00Z')]),
			'edited and restored': dict(edited='2026-12-23T09:00:00Z'),
			'edited body': dict(body='Something else'),
			'foreign issue': dict(author=RELEASE.MAINTAINER),
			'closed': dict(state='closed'),
			'renamed or reopened': dict(events=[{'__typename': 'ReopenedEvent'}]),
			'other edge': dict(title=f'Release {NEWER}'),
			'other issue': dict(title='A bug'),
		}.items():
			with self.subTest(name):
				self.github = GitHub()
				self.github.add_edge(NEWER, NEWER_SHA, NEWER_DIGEST)
				number = self.request()
				self.github.issues[number].update(change)
				self.refuse(RELEASE.promote, str(number), message='Request #|Enter an edge tag')

	def test_refuses_a_build_that_is_not_the_verified_edge(self):
		def run(**change):
			return lambda github: github.runs['200/attempts/1'].update(change)
		for name, change in {
			'replaced image': lambda github: github.images.update({'build-200-1': NEWER_DIGEST}),
			'missing image': lambda github: github.images.pop('build-200-1'),
			'other commit': lambda github: github.tags.update({EDGE: PRIOR_SHA}),
			'foreign author': lambda github: github.releases[EDGE].update(author={'id': 7}),
			'no prerelease': lambda github: github.releases[EDGE].update(prerelease=False),
			'no image': lambda github: github.releases[EDGE].update(body='Notes'),
			'failed run': run(conclusion='failure'),
			'pull request': run(event='pull_request'),
			'other branch': run(head_branch='other'),
			'other workflow': run(workflow_id=1),
			'fork': run(head_repository={'full_name': 'someone/Mediatheka'}),
		}.items():
			with self.subTest(name):
				self.github = GitHub()
				number = self.request()
				change(self.github)
				self.refuse(RELEASE.request, EDGE, message=EDGE)
				self.refuse(RELEASE.promote, str(number), message=EDGE)

	def test_refuses_an_edge_older_than_the_current_stable(self):
		old = self.request()
		self.github.add_edge(NEWER, NEWER_SHA, NEWER_DIGEST)
		RELEASE.promote(str(self.request(NEWER)))
		self.github.writes.clear()
		self.refuse(RELEASE.promote, str(old), message='not newer than the current stable')
		self.refuse(RELEASE.request, EDGE, message='not newer than the current stable')

	def test_refuses_a_second_open_request_and_unusable_input(self):
		self.request()
		self.refuse(RELEASE.request, EDGE, message='already open')
		self.refuse(RELEASE.request, PRIOR, message='Enter an edge tag')
		self.refuse(RELEASE.promote, '../1', message='Enter the number')

	def test_never_replaces_a_dated_image_of_another_build(self):
		number = self.request()
		self.github.images[VERSION] = NEWER_DIGEST
		RELEASE.promote(str(number))
		self.assertEqual(self.github.images[VERSION], NEWER_DIGEST)
		self.assertEqual(self.stable(), [PRIOR, f'{VERSION}.1'])

	def test_starting_again_finishes_the_same_release_after_every_interruption(self):
		steps = ['dated', 'release', 'latest', 'close']
		missing = [f'image tag {VERSION}', f'release {VERSION}', 'image tag latest', 'closing request #40']
		for index, step in enumerate(steps):
			for moment in ('fail_before', 'fail_after'):
				with self.subTest(step=step, moment=moment):
					self.github = GitHub()
					number = self.request()
					setattr(self.github, moment, step)
					with self.assertRaises(ValueError) as stopped:
						RELEASE.promote(str(number))
					self.assertIn(f"Not confirmed: {', '.join(missing[index:])}. The next scheduled run tries again", str(stopped.exception))
					self.assertEqual(self.github.images['latest'],
						DIGEST if index > 2 or (step, moment) == ('latest', 'fail_after') else PRIOR_DIGEST)
					self.github.fail_before = self.github.fail_after = None
					self.github.writes.clear()
					if (step, moment) == ('close', 'fail_after'):
						self.refuse(RELEASE.promote, str(number), message='is closed')
					else:
						RELEASE.promote(str(number))
						self.assertEqual(self.github.writes, steps[index + (moment == 'fail_after'):])
					self.assertEqual(self.stable(), [PRIOR, VERSION])
					self.assertEqual((self.github.images[VERSION], self.github.images['latest']), (DIGEST, DIGEST))

	def test_uses_the_tag_already_on_the_approved_commit_only_on_the_approval_day(self):
		number = self.request()
		self.github.tags[f'{VERSION}.1'] = SHA
		RELEASE.promote(str(number))
		self.assertEqual(self.stable(), [PRIOR, f'{VERSION}.1'])
		self.github = GitHub()
		number = self.request(approved='2026-12-24T10:00:00Z')
		self.github.tags[VERSION] = SHA
		self.refuse(RELEASE.promote, str(number), message=f'Tag {VERSION} already marks')

	def test_tag_or_release_changed_during_publication_never_moves_latest(self):
		def tag(github):
			github.tags[VERSION] = PRIOR_SHA

		def release(**change):
			return lambda github: (github.tags.update({VERSION: SHA}), github.releases.update({VERSION: dict(
				tag_name=VERSION, name=f'Mediatheka {VERSION}', author=BOT, body=NOTES, draft=False, prerelease=False) | change}))

		for name, step, change, writes in (
			('tag before the release', 'dated', tag, ['dated']),
			('tag after the release', 'release', tag, ['dated', 'release']),
			('foreign release', 'dated', release(author={'id': 7}), ['dated']),
			('other name', 'dated', release(name='Other'), ['dated']),
			('other notes', 'dated', release(body='Other'), ['dated']),
			('draft', 'dated', release(draft=True), ['dated']),
			('prerelease', 'dated', release(prerelease=True), ['dated']),
		):
			with self.subTest(name):
				self.github = github = GitHub()
				number = self.request()
				write = github.write

				def changed(name, action):
					write(name, action)
					if name == step:
						change(github)

				github.write = changed
				with self.assertRaisesRegex(ValueError, 'points to another commit|is not the approved one'):
					RELEASE.promote(str(number))
				self.assertEqual((github.writes, github.images['latest']), (writes, PRIOR_DIGEST))

	def test_checks_the_tag_after_reading_the_approval(self):
		approval_day = RELEASE.approval_day
		self.addCleanup(setattr, RELEASE, 'approval_day', approval_day)
		for writes in (['dated'], ['dated', 'release']):
			with self.subTest(writes=writes):
				self.github = GitHub()
				number = self.request()

				def move_tag(*args):
					day = approval_day(*args)
					if self.github.writes == writes:
						self.github.tags[VERSION] = PRIOR_SHA
					return day

				RELEASE.approval_day = move_tag
				with self.assertRaisesRegex(ValueError, 'points to another commit'):
					RELEASE.promote(str(number))
				self.assertEqual((self.github.writes, self.github.images['latest']), (writes, PRIOR_DIGEST))
				RELEASE.approval_day = approval_day

	def test_approval_withdrawn_while_a_step_looks_for_its_result_stops_that_write(self):
		steps = ['dated', 'release', 'latest', 'close']
		for index, (target, lookups) in enumerate((
			(VERSION, 3),  # Choosing the version and checking its image tag come first.
			('releases?per_page=100', 1), ('latest', 1), ('issues/40', 1),
		)):
			with self.subTest(steps[index]):
				self.github = github = GitHub()
				number = self.request()
				seen = []

				def withdrawing(read):
					def lookup(reference, *args, **kwargs):
						result = read(reference, *args, **kwargs)
						if github.writes == steps[:index] and reference.removeprefix(f'repos/{RELEASE.REPO}/') == target:
							seen.append(target)
							if len(seen) == lookups:
								github.issues[number]['reactions'] = []
						return result
					return lookup

				RELEASE.image, RELEASE.gh = withdrawing(RELEASE.image), withdrawing(RELEASE.gh)
				with self.assertRaisesRegex(ValueError, 'Not confirmed.*no 👍'):
					RELEASE.promote(str(number))
				self.assertEqual(github.writes, steps[:index])

	def test_approval_given_again_on_another_day_stops_the_old_date(self):
		number = self.request()
		write = self.github.write

		def approve_again(name, change):
			write(name, change)
			self.github.issues[number]['reactions'] = [(RELEASE.MAINTAINER, '2026-12-24T10:00:00Z')]

		self.github.write = approve_again
		with self.assertRaisesRegex(ValueError, f'release {VERSION}, image tag latest.*another day.*newer edge.*next scheduled run publishes'):
			RELEASE.promote(str(number))
		self.assertEqual((self.stable(), self.github.images['latest']), ([PRIOR], PRIOR_DIGEST))
		RELEASE.promote(str(number))
		self.assertEqual(self.stable(), [PRIOR, 'v2026.12.24'])

	def test_finds_the_approval_behind_a_hundred_others(self):
		number = self.request()
		self.github.issues[number]['reactions'][:0] = [(7, '2026-12-22T10:00:00Z')] * 100
		RELEASE.promote(str(number))
		self.assertEqual(self.stable(), [PRIOR, VERSION])

	def test_a_strangers_issue_with_the_same_title_does_not_block_a_request(self):
		self.request()
		self.github.issues[40]['user'] = {'id': 7}
		RELEASE.request(EDGE)
		self.assertEqual(self.github.writes, ['request'])

	def test_approval_withdrawn_during_publication_stops_before_the_next_write(self):
		number = self.request()
		images = self.github.images

		def withdraw(tag, digest):
			images[tag] = digest
			self.github.issues[number]['reactions'] = []

		RELEASE.tag_image = withdraw
		with self.assertRaisesRegex(ValueError, f'release {VERSION}, image tag latest.*no 👍'):
			RELEASE.promote(str(number))
		self.assertEqual((self.stable(), images['latest']), ([PRIOR], PRIOR_DIGEST))

	def run_workflow(self, event='schedule', edge='', issue=''):
		"""Run the jobs as the workflow connects them and return the exit status of each."""
		with tempfile.TemporaryDirectory() as folder:
			output = pathlib.Path(folder, 'output')
			output.touch()

			def job(edge, issue):
				with mock.patch.dict(os.environ, EDGE=edge, ISSUE=issue, GITHUB_EVENT_NAME=event, GITHUB_RUN_ID='1',
						GITHUB_OUTPUT=str(output), GITHUB_STEP_SUMMARY=os.devnull), contextlib.redirect_stdout(io.StringIO()) as printed:
					status = RELEASE.main()
				self.printed = printed.getvalue()
				return status

			self.github.writes.clear()
			statuses = [] if issue else [job(edge, '')]
			issue = issue or output.read_text(encoding='utf-8').strip().removeprefix('issue=')
			return statuses + [job('', issue)] if issue else statuses

	def approve(self, number, at='2026-12-23T10:00:00Z'):
		self.github.issues[number]['reactions'] = [(RELEASE.MAINTAINER, at)]

	def close(self, number, user=RELEASE.MAINTAINER):
		self.github.issues[number].update(state='closed', closed_by={'id': user})

	def open_requests(self):
		return [number for number, issue in self.github.issues.items() if issue['state'] == 'open']

	def test_the_approval_is_the_only_manual_step(self):
		self.assertEqual(self.run_workflow('workflow_run'), [0])
		self.assertEqual((self.github.writes, self.github.issues[40]['title']), (['request'], f'Release {EDGE}'))
		for event in ('schedule', 'workflow_run'):
			self.assertEqual((self.run_workflow(event), self.github.writes), ([0], []))
		self.approve(40)
		self.assertEqual(self.run_workflow(), [0, 0])
		self.assertEqual((self.github.writes, self.stable()), (['dated', 'release', 'latest', 'close'], [PRIOR, VERSION]))
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))

	def test_nothing_is_published_for_a_strangers_approval_or_issue(self):
		body = RELEASE.candidate(EDGE)['body']
		stranger = self.github.create_issue(dict(title=f'Release {EDGE}', body=body))
		stranger.update(user={'id': 7}, author=7, reactions=[(RELEASE.MAINTAINER, '2026-12-23T10:00:00Z')])
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['request']))
		self.github.issues[41]['reactions'] = [(7, '2026-12-23T10:00:00Z')]
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))
		self.assertEqual(self.open_requests(), [40, 41])
		# Closing the foreign issue cancels nothing.
		self.close(41, RELEASE.BOT)
		self.close(40)
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['request']))

	def test_a_newer_edge_replaces_the_request_without_approval(self):
		self.run_workflow()
		self.github.add_edge(NEWER, NEWER_SHA, NEWER_DIGEST)
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['close', 'comment', 'request']))
		self.assertEqual(self.open_requests(), [41])
		self.assertEqual(self.github.issues[40]['comments'][0]['body'], f'Closed automatically: {NEWER} is newer.')
		self.approve(40)
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))
		self.github.issues[40].update(state='open', events=[{'__typename': 'ReopenedEvent'}])
		self.assertEqual((self.run_workflow(), self.github.writes), ([1], ['comment']))
		self.assertEqual(self.stable(), [PRIOR])

	def test_an_older_approved_request_is_published_and_the_newest_gets_a_fresh_one(self):
		self.run_workflow()
		self.github.add_edge(NEWER, NEWER_SHA, NEWER_DIGEST)
		self.approve(40)
		self.assertEqual(self.run_workflow(), [0, 0])
		self.assertEqual((self.github.images['latest'], self.open_requests()), (DIGEST, [41]))
		self.assertIn(f'Since [{PRIOR}]', self.github.issues[41]['body'])
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['close', 'comment', 'request']))
		self.assertIn(f'Since [{VERSION}]', self.github.issues[42]['body'])
		self.assertEqual((self.run_workflow(), self.github.writes, self.open_requests()), ([0], [], [42]))

	def test_an_approved_request_that_no_longer_matches_stays_open_beside_a_fresh_one(self):
		self.github.add_edge(NEWER, NEWER_SHA, NEWER_DIGEST)
		self.run_workflow()
		self.approve(40)
		# The same happens to a request with the text of an earlier version of this script.
		self.github.issues[40]['body'] = 'Earlier text'
		self.assertEqual((self.run_workflow(), self.github.writes), ([1], ['comment', 'request']))
		self.assertIn('no longer matches', self.github.issues[40]['comments'][0]['body'])
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))
		self.assertIn('::warning::Request #40', self.printed)
		self.assertEqual((self.open_requests(), self.stable()), ([40, 41], [PRIOR]))
		# Closing the outdated request does not cancel the fresh one.
		self.close(40)
		self.close(41, RELEASE.BOT)
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['request']))

	def test_the_newest_of_two_approved_requests_is_published(self):
		self.run_workflow()
		self.approve(40)
		self.github.add_edge(NEWER, NEWER_SHA, NEWER_DIGEST)
		RELEASE.request(NEWER)
		self.approve(41)
		self.assertEqual(self.run_workflow(), [0, 0])
		self.assertEqual((self.github.images['latest'], self.open_requests()), (NEWER_DIGEST, [40]))
		self.assertEqual((self.run_workflow(), self.github.writes), ([1], ['comment']))
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))
		self.assertEqual(self.github.images['latest'], NEWER_DIGEST)

	def test_an_approval_just_before_closing_keeps_the_request(self):
		self.run_workflow()
		self.github.add_edge(NEWER, NEWER_SHA, NEWER_DIGEST)
		read, reads = RELEASE.read_request, []
		self.addCleanup(setattr, RELEASE, 'read_request', read)

		def approved_after_the_first_read(number):
			if number == 40:
				reads.append(number)
				if len(reads) == 2:
					self.approve(40)
			return read(number)

		RELEASE.read_request = approved_after_the_first_read
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['request']))
		self.assertEqual(self.run_workflow(), [0, 0])
		self.assertEqual(self.github.images['latest'], DIGEST)

	def test_a_request_closed_by_the_maintainer_is_not_repeated_automatically(self):
		self.run_workflow()
		self.close(40)
		self.assertEqual((self.run_workflow(), self.run_workflow('workflow_run'), self.github.writes), ([0], [0], []))
		self.assertIn('was cancelled', self.printed)
		self.assertEqual((self.run_workflow('workflow_dispatch', edge=EDGE), self.github.writes), ([0], ['request']))
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))
		self.close(41)
		self.github.add_edge(NEWER, NEWER_SHA, NEWER_DIGEST)
		self.assertEqual((self.run_workflow(), self.github.issues[42]['title']), ([0], f'Release {NEWER}'))

	def test_a_request_closed_while_the_list_still_shows_it_open_is_not_repeated(self):
		self.run_workflow()
		read = RELEASE.read_request
		self.addCleanup(setattr, RELEASE, 'read_request', read)
		for closing_read in (1, 2, 3):
			with self.subTest(closing_read=closing_read):
				self.github.issues[40].update(state='open', closed_by=None, body='Outdated')
				reads = []

				def closed_meanwhile(number):
					reads.append(number)
					if len(reads) == closing_read:
						self.close(40)
					return read(number)

				RELEASE.read_request = closed_meanwhile
				self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))
				self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))

	def test_replacing_the_same_request_ends(self):
		self.run_workflow()
		for _ in range(10):
			self.github.issues[max(self.github.issues)]['body'] = 'Never what was sent'
			statuses = self.run_workflow()
		self.assertEqual((statuses, len(self.github.issues)), ([1], RELEASE.MAX_REPLACED))

	def test_a_duplicate_request_is_closed(self):
		self.run_workflow()
		build = RELEASE.candidate(EDGE)
		self.github.create_issue(dict(title=build['title'], body=build['body']))
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['close', 'comment']))
		self.assertEqual((self.run_workflow(), self.github.writes, self.open_requests()), ([0], [], [41]))

	def test_an_interrupted_promotion_continues_and_its_cause_is_reported_once(self):
		self.run_workflow()
		self.approve(40)
		self.github.fail_before = 'latest'
		self.assertEqual((self.run_workflow(), self.github.writes), ([0, 1], ['dated', 'release', 'comment']))
		self.assertEqual((self.run_workflow(), self.github.writes), ([0, 0], []))
		self.assertIn('::warning::Request #40', self.printed)
		self.assertEqual(self.run_workflow('workflow_dispatch', issue='40'), [1])
		self.github.fail_before = None
		self.assertEqual((self.run_workflow(), self.github.writes), ([0, 0], ['latest', 'close']))
		self.assertEqual(self.stable(), [PRIOR, VERSION])

	def test_a_failed_connection_neither_closes_nor_repeats_a_request(self):
		self.run_workflow()
		for approved in (False, True):
			with self.subTest(approved=approved):
				if approved:
					self.approve(40)
				with mock.patch.object(RELEASE, 'image', side_effect=OSError('Offline')):
					self.assertEqual(self.run_workflow(), [1])
				self.assertNotIn('request', self.github.writes)
				self.assertEqual(self.open_requests(), [40])

	def test_waits_until_a_new_release_is_listed_without_writing_again(self):
		for lags in (dict(release_lag=3, lookup_lag=3), dict(tag_lag=3), dict(release_lag=3, lookup_lag=3, tag_lag=50)):
			with self.subTest(lags):
				self.github = GitHub()
				number = self.request()
				vars(self.github).update(lags)
				RELEASE.promote(str(number))
				self.assertEqual(self.github.writes, ['dated', 'release', 'latest', 'close'])

	def test_a_lagging_release_list_never_leads_to_a_second_release(self):
		number = self.request()
		self.github.release_lag, self.github.lookup_lag = 10 ** 6, 100
		with self.assertRaisesRegex(ValueError, 'could not be confirmed'):
			RELEASE.promote(str(number))
		self.assertEqual((self.github.writes, self.github.clock), (['dated', 'release'], sum(RELEASE.DELAYS)))
		self.github.clock = 900
		RELEASE.promote(str(number))
		self.assertEqual((self.github.writes, self.github.clock), (['dated', 'release', 'latest', 'close'], 900))

	def test_a_failed_release_lookup_is_not_a_missing_release(self):
		number = self.request()
		read = RELEASE.gh

		def failing(path, *args, **kwargs):
			if path.endswith(f'releases/tags/{VERSION}'):
				raise subprocess.CalledProcessError(1, 'gh', '{"message":"Server Error","status":"502"}')
			return read(path, *args, **kwargs)

		RELEASE.gh = failing
		with self.assertRaisesRegex(ValueError, 'is incomplete'):
			RELEASE.promote(str(number))
		self.assertEqual(self.github.writes, ['dated'])

	def test_a_real_mismatch_is_not_read_again(self):
		number = self.request()
		create = self.github.create_release

		def foreign(payload):
			create(payload)
			self.github.releases[VERSION]['author'] = {'id': 7}

		self.github.create_release = foreign
		with self.assertRaisesRegex(ValueError, 'is not the approved one'):
			RELEASE.promote(str(number))
		self.assertEqual((self.github.writes, self.github.clock), (['dated', 'release'], 0))

	def test_a_run_ends_only_after_its_request_is_listed(self):
		self.github.issue_lag = 5
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['request']))
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))

	def test_a_duplicate_after_a_long_delay_is_closed_and_published_only_once(self):
		for approved in ((), (40,), (41,), (40, 41)):
			with self.subTest(approved=approved):
				self.github = GitHub()
				self.github.issue_lag = 1000
				self.assertEqual((self.run_workflow(), self.github.writes), ([1], ['request']))
				self.github.issue_lag = 0
				self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['request']))
				self.github.clock = 1000
				for number in approved:
					self.approve(number)
				self.assertEqual(self.run_workflow(), [0, 0] if approved else [0])
				self.run_workflow()
				self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))
				self.assertEqual(self.open_requests(), [] if approved else [41])
				self.assertEqual(self.stable(), [PRIOR, VERSION] if approved else [PRIOR])

	def test_an_unknown_closer_requests_nothing_and_stays_visible(self):
		self.run_workflow()
		for closer in ({'closed_by': None}, {}):
			with self.subTest(closer):
				self.github.issues[40].pop('closed_by', None)
				self.github.issues[40].update(state='closed', **closer)
				self.assertEqual((self.run_workflow(), self.github.writes), ([1], []))
				self.assertIn('does not say who closed request #40', self.printed)
		self.assertEqual(self.run_workflow('workflow_dispatch', edge=EDGE), [0])
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))

	def test_an_approved_request_closed_at_any_point_of_a_run_is_not_replaced(self):
		# An outdated text would otherwise lead to a new request.
		for body in (None, 'Outdated'):
			for moment in range(1, 40):
				with self.subTest(body=body, moment=moment):
					self.github = github = GitHub()
					self.run_workflow()
					self.approve(40)
					if body:
						github.issues[40]['body'] = body
					read, calls = RELEASE.gh, []

					def closing(path, *args, payload=None):
						if payload and path.endswith('/issues'):
							self.assertEqual(github.issues[40]['state'], 'open')
						calls.append(path)
						if len(calls) == moment:
							self.close(40)
						return read(path, *args, payload=payload)

					RELEASE.gh = closing
					self.run_workflow()
					if github.writes.count('request'):
						# Closed only after the new request was sent.
						self.assertGreater(moment, calls.index(f'repos/{RELEASE.REPO}/issues'))

	def test_an_approved_newest_build_that_fails_verification_is_reported_once(self):
		self.run_workflow()
		self.approve(40)
		self.github.images.pop('build-200-1')
		self.assertEqual((self.run_workflow(), self.github.writes), ([1], ['comment']))
		self.assertIn('tested image', self.github.issues[40]['comments'][0]['body'])
		for _ in range(2):
			self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))
		self.assertEqual(self.open_requests(), [40])

	def test_a_second_approved_request_of_a_published_build_is_closed(self):
		self.run_workflow()
		build = RELEASE.candidate(EDGE)
		self.github.create_issue(dict(title=build['title'], body=build['body']))
		self.approve(40)
		self.approve(41, '2026-12-24T10:00:00Z')
		self.assertEqual((self.run_workflow(), self.open_requests()), ([0, 0], [40]))
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], ['close', 'comment']))
		self.assertEqual(self.github.issues[40]['comments'][0]['body'], 'Closed automatically: this build is already stable.')
		self.assertEqual((self.run_workflow(), self.github.writes), ([0], []))
		self.assertEqual(self.stable(), [PRIOR, 'v2026.12.24'])

	def test_an_approved_request_is_not_closed_before_its_promotion_is_complete(self):
		for step in ('release', 'latest'):
			with self.subTest(step):
				self.github = GitHub()
				self.run_workflow()
				self.approve(40)
				self.github.fail_before = step
				self.run_workflow()
				if step == 'release':
					# Even with a tag and latest on this build, its release is missing.
					self.github.tags[VERSION], self.github.images['latest'] = SHA, DIGEST
				self.run_workflow()
				self.assertEqual(self.open_requests(), [40])
				self.github.fail_before = None
				self.assertEqual((self.run_workflow(), self.open_requests()), ([0, 0], []))
				self.assertEqual(self.stable(), [PRIOR, VERSION])

	def test_a_conflicting_release_on_an_existing_tag_stops_before_the_first_write(self):
		for change in (dict(draft=True), dict(author={'id': 7})):
			with self.subTest(change):
				self.github = GitHub()
				number = self.request()
				self.github.tags[VERSION] = SHA
				self.github.releases[VERSION] = dict(tag_name=VERSION, name=f'Mediatheka {VERSION}', author=BOT, body=NOTES,
					draft=False, prerelease=False) | change
				self.refuse(RELEASE.promote, str(number), message='is not the approved one')

	def test_a_tag_made_by_hand_is_used_without_waiting(self):
		number = self.request()
		self.github.tags[VERSION] = SHA
		RELEASE.promote(str(number))
		self.assertEqual((self.github.writes, self.github.clock), (['dated', 'release', 'latest', 'close'], 0))

	def test_every_job_starts_only_for_its_trusted_trigger_with_its_own_permissions(self):
		workflow = (ROOT / '.github/workflows/release.yml').read_text(encoding='utf-8')
		self.assertIn('\npermissions: {}\n', workflow)
		self.assertIn('\nconcurrency:\n  group: mediatheka-release\n  queue: max\n', workflow)
		self.assertIn("    - cron: '7,22,37,52 * * * *'\n", workflow)
		request, promote = workflow.split('\n  request:\n')[1].split('\n  promote:\n')
		here = "github.repository == 'Mediatheka/Mediatheka' && github.ref == 'refs/heads/main' && ("
		maintainer = f"github.actor_id == '{RELEASE.MAINTAINER}' && github.triggering_actor == github.actor)"
		run = 'github.event.workflow_run'
		for job, start, writes in (
			(request, f"{here} github.event_name == 'schedule' "
				f"|| (github.event_name == 'workflow_dispatch' && inputs.issue == '' && {maintainer} "
				f"|| (github.event_name == 'workflow_run' && {run}.conclusion == 'success' && {run}.event == 'workflow_run' "
				f"&& {run}.head_branch == 'main' && {run}.workflow_id == 459720587 && {run}.path == '.github/workflows/edge.yml' "
				f"&& {run}.repository.id == 1496772456 && {run}.head_repository.id == 1496772456))", ['issues']),
			(promote, f"!cancelled() && {here} (github.event_name != 'workflow_dispatch' && needs.request.outputs.issue != '') "
				f"|| (github.event_name == 'workflow_dispatch' && inputs.issue != '' && {maintainer})", ['contents', 'issues', 'packages']),
		):
			condition = re.search(r'^    if: >-\n((?:      .*\n)+)', job, re.M)[1]
			self.assertEqual(' '.join(condition.split()), start)
			self.assertEqual(re.findall(r'^      (\w+): write$', job, re.M), writes)


if __name__ == '__main__':
	unittest.main()
