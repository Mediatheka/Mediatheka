import importlib.util
import pathlib
import unittest

SPEC = importlib.util.spec_from_file_location('promote_release', pathlib.Path(__file__).with_name('promote-release.py'))
PROMOTION = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROMOTION)

PRIOR = 'v2026.12.14.9', 'sha256:' + '1' * 64
PRIOR_REVISION = 'a' * 40
BUILD = 'build-123-4'
APPROVED = {
	'version': 'v2026.12.14.10',
	'digest': 'sha256:' + '2' * 64,
	'revision': 'b' * 40,
	'changelog': '## Changes\n\n- A public change.\n- Another change.',
	'approved_date': '2026-12-14',
}


class Publication:
	def __init__(self, *, prior=PRIOR, fail=None):
		self.events = []
		self.fail = fail
		self.approved = APPROVED.copy()
		self.version = self.approved['version']
		self.images = {self.approved['digest']: self.approved['digest'], BUILD: self.approved['digest'], 'edge': 'sha256:' + '3' * 64}
		self.tag_path = f'git/ref/tags/{self.version}'
		self.responses = {self.tag_path: self.ref(self.version, self.approved['revision'])}
		if prior[0] is not None:
			tag, digest = prior
			self.images.update({tag: digest, 'latest': digest})
			release = {
				'id': 42, 'tag_name': tag, 'draft': False, 'prerelease': False,
				'body': f'Container image {PROMOTION.IMAGE}@{digest}\n\n## Changes\nGenerated notes',
			}
			self.responses.update({
				f'git/ref/tags/{tag}': self.ref(tag, PRIOR_REVISION),
				f'releases/tags/{tag}': release,
				'releases/latest': release,
				f"compare/{PRIOR_REVISION}...{APPROVED['revision']}?per_page=1": {
					'status': 'ahead', 'merge_base_commit': {'sha': PRIOR_REVISION},
				},
			})

	def verify(self):
		self.events.append('verify')
		return self.approved.copy()

	def before_write(self, name):
		if self.events[-2:] != ['verify', 'read_tag']:
			raise AssertionError('Missing fresh approval and Git tag verification')
		self.events.append(name)
		if self.fail == name:
			raise OSError('Interrupted write')

	@staticmethod
	def ref(version, revision):
		return {'ref': f'refs/tags/{version}', 'object': {'type': 'commit', 'sha': revision}}

	def github(self, path, *, payload=None, missing=False):
		if payload is None:
			if path == self.tag_path:
				self.events.append('read_tag')
			return self.responses.get(path) if missing else self.responses[path]

		if path == 'releases':
			self.before_write('release')
			if payload['make_latest'] != 'true':
				raise AssertionError('Release must explicitly become latest')
			if 'target_commitish' in payload:
				raise AssertionError('Release must use the existing Git tag')
			release = dict(payload, id=43, target_commitish='main')
			self.responses[f'releases/tags/{self.version}'] = self.responses['releases/latest'] = release
		else:
			raise AssertionError(f'Unexpected write to {path}')

	def registry(self, reference):
		if reference == 'edge':
			raise AssertionError('Promotion must use the approved digest even if edge changes')
		return self.images.get(reference)

	def copy_image(self, reference, digest):
		self.before_write('latest' if reference == 'latest' else 'dated')
		if digest != self.approved['digest']:
			raise AssertionError('Promotion must copy the approved digest')
		self.images[reference] = digest

	@property
	def writes(self):
		return [event for event in self.events if event not in ('verify', 'read_tag')]


class PromotionTests(unittest.TestCase):
	def promote(self, publication, prior=PRIOR):
		return PROMOTION.promote(publication, prior, BUILD, publication.verify)

	def test_promotes_the_approved_digest_and_exact_changelog(self):
		publication = Publication()
		self.assertEqual(self.promote(publication), APPROVED['version'])
		self.assertEqual(publication.writes, ['dated', 'latest', 'release'])
		self.assertEqual(publication.images['latest'], APPROVED['digest'])
		self.assertEqual(publication.responses['releases/latest']['body'], (
			'## Changes\n\n- A public change.\n- Another change.\n\n'
			f"Container image {PROMOTION.IMAGE}@{APPROVED['digest']}"
		))

	def test_retries_resume_every_interrupted_write(self):
		steps = ['dated', 'latest', 'release']
		for index, fail in enumerate(steps):
			with self.subTest(fail=fail):
				publication = Publication(fail=fail)
				with self.assertRaisesRegex(OSError, 'Interrupted write'):
					self.promote(publication)
				self.assertEqual(publication.writes, steps[:index + 1])
				publication.fail = None
				publication.events.clear()
				self.promote(publication)
				self.assertEqual(publication.writes, steps[index:])
				publication.events.clear()
				self.promote(publication)
				self.assertEqual(publication.writes, [])

	def test_resumes_when_release_write_succeeded_without_acknowledgment(self):
		publication = Publication()
		github = publication.github

		def lose_response(path, **kwargs):
			result = github(path, **kwargs)
			if path == 'releases':
				raise OSError('Response lost')
			return result

		publication.github = lose_response
		with self.assertRaisesRegex(OSError, 'Response lost'):
			self.promote(publication)
		publication.github = github
		publication.events.clear()
		self.promote(publication)
		self.assertEqual(publication.writes, [])

	def test_refuses_existing_release_with_conflicting_target_revision(self):
		publication = Publication()
		self.promote(publication)
		publication.responses['releases/latest']['target_commitish'] = PRIOR_REVISION
		publication.events.clear()
		with self.assertRaisesRegex(ValueError, 'GitHub release target conflicts'):
			self.promote(publication)
		self.assertEqual(publication.writes, [])

	def test_refuses_conflicts_without_writes(self):
		version = APPROVED['version']
		scenarios = {
			'missing Git tag': lambda pub: pub.responses.pop(pub.tag_path),
			'Git tag': lambda pub: pub.responses.update({f'git/ref/tags/{version}': pub.ref(version, PRIOR_REVISION)}),
			'dated image': lambda pub: pub.images.update({version: PRIOR[1]}),
			'latest alias': lambda pub: pub.images.update({'latest': pub.images['edge']}),
			'latest release': lambda pub: pub.responses.update({'releases/latest': {'id': 999}}),
			'prior image': lambda pub: pub.images.update({PRIOR[0]: pub.images['edge']}),
			'candidate digest': lambda pub: pub.images.pop(APPROVED['digest']),
			'candidate build tag': lambda pub: pub.images.update({BUILD: pub.images['edge']}),
			'ancestry': lambda pub: pub.responses[f"compare/{PRIOR_REVISION}...{APPROVED['revision']}?per_page=1"].update(status='diverged'),
		}
		for scenario, modify in scenarios.items():
			with self.subTest(scenario=scenario):
				publication = Publication()
				modify(publication)
				with self.assertRaises(ValueError):
					self.promote(publication)
				self.assertEqual(publication.writes, [])

	def test_refuses_approval_change_between_writes(self):
		publication = Publication()
		copy_image = publication.copy_image

		def revoke_after_copy(reference, digest):
			copy_image(reference, digest)
			publication.approved['changelog'] = 'Changed approval'

		publication.copy_image = revoke_after_copy
		with self.assertRaisesRegex(ValueError, 'Approval changed'):
			self.promote(publication)
		self.assertEqual(publication.writes, ['dated'])

	def test_refuses_missing_tag_after_approval_verification(self):
		publication = Publication()
		verify = publication.verify

		def remove_tag_before_release():
			approved = verify()
			if publication.writes == ['dated', 'latest']:
				publication.responses.pop(publication.tag_path)
			return approved

		publication.verify = remove_tag_before_release
		with self.assertRaisesRegex(ValueError, 'Reserved Git tag is missing'):
			self.promote(publication)
		self.assertEqual(publication.writes, ['dated', 'latest'])

	def test_checks_the_tag_immediately_after_creating_the_release(self):
		publication = Publication()
		github = publication.github

		def move_tag_after_release(path, **kwargs):
			result = github(path, **kwargs)
			if path == 'releases':
				publication.responses[publication.tag_path] = publication.ref(publication.version, PRIOR_REVISION)
			return result

		publication.github = move_tag_after_release
		with self.assertRaisesRegex(ValueError, 'Reserved Git tag points to another commit'):
			self.promote(publication)
		self.assertEqual(publication.events[-2:], ['release', 'read_tag'])

	def test_first_stable_release_requires_empty_baseline(self):
		prior = PROMOTION.stable_reference('none')
		publication = Publication(prior=prior)
		self.promote(publication, prior)
		self.assertEqual(publication.writes, ['dated', 'latest', 'release'])
		publication = Publication()
		with self.assertRaisesRegex(ValueError, 'Stable image alias'):
			self.promote(publication, prior)
		self.assertEqual(publication.writes, [])

	def test_reserved_version_and_baseline_syntax(self):
		self.assertEqual(PROMOTION.stable_reference('@'.join(PRIOR)), PRIOR)
		self.assertGreater(PROMOTION.version_key(APPROVED['version']), PROMOTION.version_key(PRIOR[0]))
		for tag in ('v2026.02.30', 'v2026.12.14.0', 'v2026.12.14.01', 'v2026.1.1'):
			with self.subTest(tag=tag), self.assertRaises(ValueError):
				PROMOTION.stable_reference(f'{tag}@{PRIOR[1]}')


if __name__ == '__main__':
	unittest.main()
