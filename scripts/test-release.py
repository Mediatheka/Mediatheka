import importlib.util
import json
import pathlib
import re
import unittest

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
		self.tags = {PRIOR: PRIOR_SHA}
		self.images = {PRIOR: PRIOR_DIGEST, 'latest': PRIOR_DIGEST}
		self.releases = {PRIOR: dict(tag_name=PRIOR, draft=False, prerelease=False, author=BOT, body='')}
		self.runs = {}
		self.add_edge(EDGE, SHA, DIGEST)
		RELEASE.gh, RELEASE.image, RELEASE.tag_image = self.gh, self.images.get, self.tag_image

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
			author=RELEASE.BOT, user=BOT, edited=None, events=[], reactions=[])
		return self.issues[number]

	def create_release(self, payload):
		tag = payload['tag_name']
		if tag in self.releases or payload['make_latest'] != 'true':
			raise AssertionError('Expected one new release that becomes the latest')
		self.tags.setdefault(tag, payload['target_commitish'])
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
			if args[:2] != ('--method', 'PATCH'):
				raise AssertionError(f'Unexpected write to {path}')
			return self.write('close', lambda: self.issues[int(path.removeprefix('issues/'))].update(payload))
		path = re.sub(r'[?&]per_page=\d+', '', path)
		if path.startswith('compare/'):
			result = self.compare(*path.removeprefix('compare/').split('...'))
		elif path.startswith('git/matching-refs/tags/'):
			result = [dict(ref=f'refs/tags/{tag}', object=dict(type='commit', sha=sha)) for tag, sha in self.tags.items()
				if tag.startswith(path.removeprefix('git/matching-refs/tags/'))]
		elif path == 'releases':
			result = list(self.releases.values())
		elif path == 'issues?state=open':
			result = [issue for issue in self.issues.values() if issue['state'] == 'open']
		elif path.startswith('issues/'):
			result = self.issues[int(path.removeprefix('issues/'))]
		elif path.startswith('releases/tags/'):
			result = self.releases[path.removeprefix('releases/tags/')]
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
		self.assertIn('issue number 40', RELEASE.request(EDGE))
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
					self.assertIn(f"Not confirmed: {', '.join(missing[index:])}. Start this workflow again", str(stopped.exception))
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
		with self.assertRaisesRegex(ValueError, f'release {VERSION}, image tag latest.*another day.*newer edge.*start this workflow again'):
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

	def test_every_job_starts_only_for_the_maintainer_on_main_with_its_own_permissions(self):
		workflow = (ROOT / '.github/workflows/release.yml').read_text(encoding='utf-8')
		self.assertIn('\npermissions: {}\n', workflow)
		request, promote = workflow.split('\n  request:\n')[1].split('\n  promote:\n')
		for job, start, writes in ((request, "inputs.issue == ''", ['issues']),
				(promote, "inputs.issue != ''", ['contents', 'issues', 'packages'])):
			self.assertIn(f"    if: {start} && github.repository == 'Mediatheka/Mediatheka' && github.ref == 'refs/heads/main' "
				f"&& github.actor_id == '{RELEASE.MAINTAINER}' && github.triggering_actor == github.actor\n", job)
			self.assertEqual(re.findall(r'^      (\w+): write$', job, re.M), writes)


if __name__ == '__main__':
	unittest.main()
