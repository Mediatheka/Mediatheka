"""Request approval for an edge build, or promote its tested image to stable without rebuilding."""

from datetime import datetime
import json
import os
import re
import subprocess
import sys
import unicodedata
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

REPO = 'Mediatheka/Mediatheka'
URL = f'https://github.com/{REPO}'
IMAGE_PATH = 'mediatheka/mediatheka'
IMAGE = f'ghcr.io/{IMAGE_PATH}'
MAINTAINER = 6586185
BOT = 41898282
CI_WORKFLOW = 454068405
EDGE = r'v\d{4}\.\d{2}\.\d{2}-edge\.([1-9]\d*)'
STABLE = r'v\d{4}\.\d{2}\.\d{2}(?:\.[1-9]\d*)?'
MANIFESTS = ', '.join(f'application/vnd.{kind}+json' for kind in (
	'oci.image.manifest.v1', 'oci.image.index.v1',
	'docker.distribution.manifest.v2', 'docker.distribution.manifest.list.v2'))
# REST does not say whether an issue was edited.
THREAD = '''query($number: Int!, $endCursor: String) { repository(owner: "Mediatheka", name: "Mediatheka") { issue(number: $number) {
	title body state lastEditedAt author { ... on Bot { databaseId } }
	timelineItems(first: 1, itemTypes: [REOPENED_EVENT, RENAMED_TITLE_EVENT]) { nodes { __typename } }
	reactions(content: THUMBS_UP, first: 100, after: $endCursor) {
		nodes { createdAt user { databaseId } } pageInfo { hasNextPage endCursor } } } } }'''


def require(condition, message):
	if not condition:
		raise ValueError(message)


def gh(*args, payload=None):
	if payload is not None:
		args += ('--input', '-')
	return json.loads(subprocess.run(['gh', 'api', *args], check=True, stdout=subprocess.PIPE, text=True, timeout=60,
		input=None if payload is None else json.dumps(payload)).stdout)


def api(path, *args, payload=None):
	return gh(f'repos/{REPO}/{path}', *args, payload=payload)


def pages(path):
	return api(path + ('&' if '?' in path else '?') + 'per_page=100', '--paginate', '--slurp')


def rows(path):
	return [row for page in pages(path) for row in page]


def image(reference):
	"""The digest behind an image tag, or None when the tag does not exist."""
	with urllib.request.urlopen(f'https://ghcr.io/token?scope=repository:{IMAGE_PATH}:pull', timeout=20) as response:
		token = json.load(response)['token']
	try:
		with urllib.request.urlopen(urllib.request.Request(f'https://ghcr.io/v2/{IMAGE_PATH}/manifests/{reference}',
				headers={'Accept': MANIFESTS, 'Authorization': f'Bearer {token}'}, method='HEAD'), timeout=20) as response:
			digest = response.headers['Docker-Content-Digest']
			require(digest, f'The registry did not name the digest of {reference}')
			return digest
	except urllib.error.HTTPError as error:
		if error.code == 404:
			return None
		raise


def tag_image(tag, digest):
	subprocess.run(['docker', 'buildx', 'imagetools', 'create', '--prefer-index=false',
		'--tag', f'{IMAGE}:{tag}', f'{IMAGE}@{digest}'], check=True, timeout=90)


def order(version):
	return tuple(map(int, version[1:].split('.')))


def stable_releases():
	return [r['tag_name'] for r in rows('releases')
		if not r['draft'] and not r['prerelease'] and re.fullmatch(STABLE, r['tag_name'])]


def literal(text):
	# Commit messages are untrusted: a subject cannot leave its code span or mention anyone.
	text = ''.join(' ' if unicodedata.category(c).startswith('C') else c for c in text)
	return '`' + (' '.join(text.split()).translate(str.maketrans('`@[]', 'ˋ＠［］')) or 'Untitled commit') + '`'


def heading(subject):
	# The Edge workflow sorts its notes by the same words.
	for name, pattern in (
		('Breaking changes', r'breaking\b|[\w-]+(?:\([^)]*\))?!:'),
		('Fixes', r'(?:fix|fixes|fixed|repair|resolve|correct|prevent|restore|recover|avoid)\b'),
		('Features', r'(?:feat|feature|add|introduce|allow|enable|support|provide|show|expose|implement)\b'),
	):
		if re.match(pattern, subject, re.I):
			return name
	return 'Other changes'


def release_notes(previous, edge, sha, digest):
	compared = pages(f'compare/{previous}...{sha}')
	require(compared[0]['status'] == 'ahead', f'{edge} is not newer than the current stable release {previous}')
	commits = [commit for page in compared for commit in page['commits']]
	require(len(commits) == compared[0]['total_commits'], 'GitHub returned an incomplete list of changes')
	groups = {name: [] for name in ('Breaking changes', 'Features', 'Fixes', 'Other changes')}
	for commit in commits:
		subject = ' '.join(re.split(r'\n\s*\n', commit['commit']['message'].strip(), maxsplit=1)[0].split())
		groups[heading(subject)].append(f"- {literal(subject)} [{commit['sha'][:12]}]({URL}/commit/{commit['sha']})")
	groups = {name: lines for name, lines in groups.items() if lines}
	return '\n'.join([
		f'## Changes in {REPO}', '', f'Since [{previous}]({URL}/releases/tag/{previous}) on stable.', '',
		f"{len(commits)} commit{'' if len(commits) == 1 else 's'} — "
		+ ', '.join(f'{name.lower()} ({len(lines)})' for name, lines in groups.items()) + '.',
		*(line for name, lines in groups.items() for line in ('', f'### {name}', '', *lines)),
		'', f'Verified edge [{edge}]({URL}/releases/tag/{edge}).', '', f'Container image {IMAGE}@{digest}'])


def candidate(edge):
	"""Verify an edge build and derive everything its request and release say."""
	match = re.fullmatch(EDGE, edge)
	require(match, 'Enter an edge tag such as v2026.12.21-edge.50856471157')
	run = match[1]
	release = api(f'releases/tags/{edge}')
	attempts = re.findall(rf'^CI build {URL}/actions/runs/{run}/attempts/([1-9]\d*)\r?$', release['body'], re.M)
	digests = re.findall(rf'^Container image {IMAGE}@(sha256:[0-9a-f]{{64}})\r?$', release['body'], re.M)
	require(release['prerelease'] and not release['draft'] and release['author']['id'] == BOT
		and len(attempts) == len(digests) == 1, f'{edge} is not a release of the Edge workflow')
	build = api(f'actions/runs/{run}/attempts/{attempts[0]}')
	tags = {ref['ref'].removeprefix('refs/tags/'): ref['object']['sha'] for ref in rows('git/matching-refs/tags/v')}
	sha, digest = build['head_sha'], digests[0]
	require(build['workflow_id'] == CI_WORKFLOW and build['event'] == 'push' and build['head_branch'] == 'main'
		and build['conclusion'] == 'success' and build['head_repository']['full_name'] == REPO
		and tags.get(edge) == sha, f'{edge} does not belong to a successful build of main')
	require(api(f'compare/{sha}...main?per_page=1')['status'] in ('ahead', 'identical'), f'{edge} is no longer on main')
	require(image(f'build-{run}-{attempts[0]}') == digest, f'The tested image of {edge} has changed')
	# An interrupted promotion may already have tagged this commit.
	version = next((tag for tag in tags if re.fullmatch(STABLE, tag) and tags[tag] == sha), None)
	previous = max((tag for tag in stable_releases() if tag != version), key=order)
	notes = release_notes(previous, edge, sha, digest)
	body = ('Only the maintainer’s 👍 on this request approves exactly this build. Then start the Release workflow '
		f'with the number of this issue. Close it to cancel.\n\n- Commit `{sha}`\n- Image `{digest}`\n\n{notes}')
	return dict(sha=sha, digest=digest, tags=tags, version=version, notes=notes, title=f'Release {edge}', body=body)


def approval_day(number, build):
	thread = [page['data']['repository']['issue'] for page in gh('graphql', '--paginate', '--slurp',
		'-f', f'query={THREAD}', '-F', f'number={number}')]
	issue = thread[0]
	require(issue['state'] == 'OPEN', f'Request #{number} is closed')
	require((issue['author'] or {}).get('databaseId') == BOT and issue['lastEditedAt'] is None and not issue['timelineItems']['nodes']
		and (issue['title'], issue['body']) == (build['title'], build['body']),
		f'Request #{number} was edited, renamed or reopened, or no longer matches the build and the current stable release. Close it and request again')
	approvals = [r['createdAt'] for page in thread for r in page['reactions']['nodes']
		if (r['user'] or {}).get('databaseId') == MAINTAINER]
	require(approvals, f'Request #{number} has no 👍 from the maintainer')
	return datetime.fromisoformat(approvals[0]).astimezone(ZoneInfo('Europe/Berlin')).strftime('v%Y.%m.%d')


def next_version(day, build):
	taken = [(order(tag) + (0,))[3] for tag in build['tags'] if re.fullmatch(STABLE, tag) and tag.startswith(day)]
	number = max(taken, default=-1) + 1
	# An image tag without a release is left from another interrupted promotion.
	while image(version := f'{day}.{number}' if number else day) not in (None, build['digest']):
		number += 1
	return version


def published(version, build):
	"""Whether this exact release exists; anything else under its name stops the promotion."""
	release = next((r for r in rows('releases') if r['tag_name'] == version), None)
	# Read last: GitHub creates a release on whatever commit an existing tag names.
	tag = next((ref['object']['sha'] for ref in rows(f'git/matching-refs/tags/{version}')
		if ref['ref'] == f'refs/tags/{version}'), None)
	require(tag in (None, build['sha']), f'Git tag {version} points to another commit')
	require(release is None or tag and release['author']['id'] == BOT and release['body'] == build['notes']
		and release['name'] == f'Mediatheka {version}' and not release['draft'] and not release['prerelease'],
		f'Release {version} is not the approved one')
	return release is not None


def request(edge):
	build = candidate(edge)
	require(build['version'] not in stable_releases() or image('latest') != build['digest'], f'{edge} is already stable')
	for issue in rows('issues?state=open'):
		require(issue['title'] != build['title'] or issue['user']['id'] != BOT, f"A request is already open: {issue['html_url']}")
	issue = api('issues', payload=dict(title=build['title'], body=build['body']))
	return f"Approve with 👍 on {issue['html_url']}, then start this workflow with issue number {issue['number']}."


def promote(number):
	require(re.fullmatch(r'[1-9]\d{0,9}', number), 'Enter the number of the release request')
	build = candidate(api(f'issues/{number}')['title'].removeprefix('Release '))
	day = approval_day(number, build)
	require((build['version'] or day).startswith(day),
		f"Tag {build['version']} already marks this commit, but the approval is from {day[1:]}. Continue with a newer edge")
	version, digest = build['version'] or next_version(day, build), build['digest']
	require(image(version) in (None, digest), f'Image tag {version} already belongs to another build')
	# Everything a user can follow exists before latest moves.
	steps = (
		(f'image tag {version}', lambda: image(version) == digest, lambda: tag_image(version, digest)),
		(f'release {version}', lambda: published(version, build),
			lambda: published(version, build) or api('releases', payload=dict(
			tag_name=version, target_commitish=build['sha'], name=f'Mediatheka {version}', body=build['notes'],
			make_latest='true'))),
		('image tag latest', lambda: image('latest') == digest,
			lambda: published(version, build) and tag_image('latest', digest)),
		(f'closing request #{number}', lambda: api(f'issues/{number}')['state'] == 'closed',
			lambda: api(f'issues/{number}', '--method', 'PATCH', payload=dict(state='closed'))),
	)
	for index, (name, done, write) in enumerate(steps):
		missing = ', '.join(step[0] for step in steps[index:])
		try:
			if done():
				continue
			current = approval_day(number, build)
			if current == day:
				write()
				require(done(), f'{name} could not be confirmed')
		except (ValueError, OSError, subprocess.SubprocessError) as error:
			raise ValueError(f'{version} is incomplete. Not confirmed: {missing}. '
				f'Start this workflow again with issue number {number} to finish it. Cause: {error}') from error
		require(current == day, f'{version} is incomplete. Not confirmed: {missing}. The 👍 was given again on another day. '
			f'If Git tag {version} exists, continue with a newer edge. Otherwise start this workflow again with issue number {number}')
	return f'Published [{version}]({URL}/releases/tag/{version}) with image `{IMAGE}@{digest}`.'


def main():
	edge, number = os.environ['EDGE'].strip(), os.environ['ISSUE'].strip()
	try:
		require(bool(edge) != bool(number), 'Enter either an edge tag or an issue number')
		result, status = (request(edge) if edge else promote(number)), 0
	except (ValueError, OSError, subprocess.SubprocessError) as error:
		result, status = f'Stopped: {error}', 1
	print(f'::error::{result}' if status else result)
	with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
		print(result, file=summary)
	return status


if __name__ == '__main__':
	sys.exit(main())
