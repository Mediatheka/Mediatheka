"""Promote an approved, immutable container image to stable."""

import base64
import datetime
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

REPO_API = 'https://api.github.com/repos/Mediatheka/Mediatheka/'
REGISTRY = 'https://ghcr.io'
IMAGE_PATH = 'mediatheka/mediatheka'
IMAGE = f'ghcr.io/{IMAGE_PATH}'
DIGEST = r'sha256:[0-9a-f]{64}'
REVISION = r'[0-9a-f]{40}'
VERSION = r'v[0-9]{4}\.[0-9]{2}\.[0-9]{2}(?:\.[1-9][0-9]*)?'
MANIFEST_TYPES = ', '.join((
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.docker.distribution.manifest.v2+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
))


class PromotionError(ValueError):
	pass


def require(condition, message):
	if not condition:
		raise PromotionError(message)


def version_key(tag):
	require(len(tag) <= 40 and re.fullmatch(VERSION, tag), 'Invalid release tag')
	day = datetime.date.fromisoformat(tag[1:11].replace('.', '-'))
	return day, int(tag[12:] or '0')


def stable_reference(value):
	if value == 'none':
		return None, None
	tag, separator, digest = value.partition('@')
	require(separator and re.fullmatch(DIGEST, digest), 'Invalid prior stable reference')
	version_key(tag)
	return tag, digest


class NoRedirect(urllib.request.HTTPRedirectHandler):
	def redirect_request(self, *args, **kwargs):
		return None


class Publication:
	def __init__(self, token, actor):
		self.opener = urllib.request.build_opener(NoRedirect())
		self.authorization = f'Bearer {token}'
		self.credentials = base64.b64encode(f'{actor}:{token}'.encode()).decode()
		self.token = token
		self.actor = actor
		self.registry_authorization = None

	def request(self, url, headers, *, method='GET', payload=None, missing=False):
		data = None if payload is None else json.dumps(payload).encode()
		request = urllib.request.Request(url, data=data, headers=headers, method=method)
		try:
			return self.opener.open(request, timeout=20)
		except urllib.error.HTTPError as error:
			status = error.code
			error.close()
			if missing and status == 404:
				return None
			raise PromotionError(f'{method} request failed with HTTP {status}') from None

	def github(self, path, *, payload=None, missing=False):
		headers = {
			'Accept': 'application/vnd.github+json',
			'Authorization': self.authorization,
			'Content-Type': 'application/json',
			'X-GitHub-Api-Version': '2022-11-28',
		}
		response = self.request(REPO_API + path, headers, method='GET' if payload is None else 'POST',
								payload=payload, missing=missing)
		if response is None:
			return None
		with response:
			return json.load(response)

	def registry(self, reference):
		if self.registry_authorization is None:
			query = urllib.parse.urlencode({'service': 'ghcr.io', 'scope': f'repository:{IMAGE_PATH}:pull'})
			with self.request(f'{REGISTRY}/token?{query}', {'Authorization': f'Basic {self.credentials}'}) as response:
				self.registry_authorization = 'Bearer ' + json.load(response)['token']
		url = f'{REGISTRY}/v2/{IMAGE_PATH}/manifests/{reference}'
		headers = {'Accept': MANIFEST_TYPES, 'Authorization': self.registry_authorization}
		response = self.request(url, headers, method='HEAD', missing=True)
		if response is None:
			return None
		with response:
			digest = response.headers.get('Docker-Content-Digest', '')
			require(re.fullmatch(DIGEST, digest), 'Registry did not return a valid image digest')
			return digest

	def copy_image(self, reference, digest):
		subprocess.run(
			['docker', 'buildx', 'imagetools', 'create', '--prefer-index=false',
			 '--tag', f'{IMAGE}:{reference}', f'{IMAGE}@{digest}'],
			check=True, timeout=90, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
		)

	def login(self):
		subprocess.run(['docker', 'login', 'ghcr.io', '-u', self.actor, '--password-stdin'],
					   input=self.token.encode(), check=True, timeout=30,
					   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def verify():
	result = subprocess.run(
		[sys.executable, os.path.join(os.path.dirname(__file__), 'verify-release.py')],
		stdout=subprocess.PIPE, check=True, timeout=150,
	)
	return json.loads(result.stdout)


def ref_revision(publication, version):
	ref = publication.github(f'git/ref/tags/{version}', missing=True)
	if ref is None:
		return None
	require(ref['ref'] == f'refs/tags/{version}', 'Unexpected Git tag')
	target = ref['object']
	require(target['type'] == 'commit' and re.fullmatch(REVISION, target['sha']), 'Unexpected tag target')
	return target['sha']


def require_approved_tag(publication, version, revision):
	tag_revision = ref_revision(publication, version)
	require(tag_revision is not None, 'Reserved Git tag is missing')
	require(tag_revision == revision, 'Reserved Git tag points to another commit')


def release_notes(approved):
	return f"{approved['changelog']}\n\nContainer image {IMAGE}@{approved['digest']}"


def release_title(version):
	return f'Mediatheka {version}'


def stable_state(publication, approved, prior, build):
	version, digest, revision = (approved[key] for key in ('version', 'digest', 'revision'))
	prior_version, prior_digest = prior
	require_approved_tag(publication, version, revision)
	require(publication.registry(digest) == digest, 'Approved image is unavailable by digest')
	require(publication.registry(build) == digest, 'Approved build tag has changed')
	if prior_version is not None:
		require(version_key(version) > version_key(prior_version), 'Release tag does not advance stable')
		prior_revision = ref_revision(publication, prior_version)
		require(prior_revision is not None, 'Prior stable Git tag is missing')
		require(publication.registry(prior_version) == prior_digest, 'Prior stable image has changed')
		prior_release = publication.github(f'releases/tags/{prior_version}', missing=True)
		require(prior_release is not None and prior_release['tag_name'] == prior_version
				and prior_release['draft'] is False and prior_release['prerelease'] is False
				and [line for line in prior_release['body'].splitlines() if line.startswith(f'Container image {IMAGE}@')]
				== [f'Container image {IMAGE}@{prior_digest}'], 'Prior stable GitHub release has changed')
		ancestry = publication.github(f'compare/{prior_revision}...{revision}?per_page=1')
		require(ancestry['status'] == 'ahead' and ancestry['merge_base_commit']['sha'] == prior_revision,
				'Approved commit does not advance prior stable')

	dated = publication.registry(version)
	require(dated in (None, digest), 'Reserved image tag points to another digest')

	latest_image = publication.registry('latest')
	require(latest_image in (prior_digest, digest), 'Stable image alias has advanced or changed')
	require(latest_image != digest or dated == digest, 'Stable image alias has no corresponding dated image')

	release = publication.github(f'releases/tags/{version}', missing=True)
	latest_release = publication.github('releases/latest', missing=True)
	if release is not None:
		require(dated == digest and latest_image == digest, 'Release lacks the expected stable image tags')
		require(release['tag_name'] == version and release['name'] == release_title(version)
				and release['body'] == release_notes(approved)
				and release['draft'] is False and release['prerelease'] is False, 'Reserved GitHub release conflicts')
		target = release.get('target_commitish') or ''
		require(not re.fullmatch(REVISION, target) or target == revision, 'GitHub release target conflicts')
		require(latest_release is not None and latest_release['id'] == release['id'],
				'Latest GitHub release has advanced or changed')
	elif prior_version is None:
		require(latest_release is None, 'Expected no prior stable GitHub release')
	else:
		require(latest_release is not None and latest_release['id'] == prior_release['id'],
				'Latest GitHub release has advanced or changed')
	return dated == digest, latest_image == digest, release is not None


def promote(publication, prior, build, verifier=verify):
	require(re.fullmatch(r'build-[1-9][0-9]{0,18}-[1-9][0-9]{0,18}', build), 'Invalid build reference')
	approved = verifier()
	version = approved['version']
	version_key(version)
	digest = approved['digest']
	revision = approved['revision']
	require(re.fullmatch(DIGEST, digest) and re.fullmatch(REVISION, revision), 'Invalid verified candidate')

	def release():
		publication.github('releases', payload={
			'tag_name': version,
			'name': release_title(version),
			'body': release_notes(approved),
			'draft': False,
			'prerelease': False,
			'make_latest': 'true',
		})
		require_approved_tag(publication, version, revision)

	steps = (lambda: publication.copy_image(version, digest),
			 lambda: publication.copy_image('latest', digest), release)

	for index, write in enumerate(steps):
		state = stable_state(publication, approved, prior, build)
		require(all(state[:index]), 'A completed publication step is missing')
		if not state[index]:
			require(verifier() == approved, 'Approval changed during publication')
			require_approved_tag(publication, version, revision)
			write()
	require(all(stable_state(publication, approved, prior, build)), 'Publication did not reach stable')
	return version


def main():
	try:
		prior = stable_reference(os.environ['RELEASE_PRIOR_STABLE'])
		publication = Publication(os.environ['GH_TOKEN'], os.environ['GITHUB_ACTOR'])
		publication.login()
		run, attempt = os.environ['RELEASE_RUN_ID'], os.environ['RELEASE_ATTEMPT']
		version = promote(publication, prior, f'build-{run}-{attempt}')
	except (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.SubprocessError) as error:
		print(f'Release promotion stopped ({type(error).__name__}).', file=sys.stderr)
		if isinstance(error, PromotionError):
			print(str(error), file=sys.stderr)
		return 1
	print(f'Published {version}.')
	return 0


if __name__ == '__main__':
	sys.exit(main())
