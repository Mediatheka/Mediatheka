"""Request approval for edge builds and promote the approved, tested image to stable without rebuilding."""

from datetime import datetime
import json
import os
import re
import subprocess
import sys
from time import sleep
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
# GitHub shows a new release or issue in its lists only after some seconds.
DELAYS = (1, 2, 4, 8, 15, 30)
# Ends a loop of closing and requesting the same build, whatever its cause.
MAX_REPLACED = 5
# REST does not say whether an issue was edited.
THREAD = '''query($number: Int!, $endCursor: String) { repository(owner: "Mediatheka", name: "Mediatheka") { issue(number: $number) {
	title body state lastEditedAt author { ... on Bot { databaseId } }
	timelineItems(first: 1, itemTypes: [REOPENED_EVENT, RENAMED_TITLE_EVENT]) { nodes { __typename } }
	reactions(content: THUMBS_UP, first: 100, after: $endCursor) {
		nodes { createdAt user { databaseId } } pageInfo { hasNextPage endCursor } } } } }'''


def require(condition, message):
	if not condition:
		raise ValueError(message)


class NotVisible(ValueError):
	"""GitHub does not show everything yet that it has already accepted."""


class Outdated(ValueError):
	"""The build is fine, but its request does not describe it any more."""


def confirm(visible):
	"""Repeat a read, never a write, until GitHub shows the result. Any other error ends it at once."""
	for delay in (*DELAYS, None):
		try:
			if visible():
				return True
		except NotVisible:
			pass
		if delay:
			sleep(delay)
	return False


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
	body = ('Only the maintainer’s 👍 on this request approves exactly this build. The next scheduled run then publishes it, '
		f'usually within 15 minutes. Close this request to cancel the build.\n\n- Commit `{sha}`\n- Image `{digest}`\n\n{notes}')
	return dict(sha=sha, digest=digest, tags=tags, version=version, notes=notes, title=f'Release {edge}', body=body)


def read_request(number):
	"""The request as it is now, and when the maintainer approved it."""
	thread = [page['data']['repository']['issue'] for page in gh('graphql', '--paginate', '--slurp',
		'-f', f'query={THREAD}', '-F', f'number={number}')]
	return thread[0], [r['createdAt'] for page in thread for r in page['reactions']['nodes']
		if (r['user'] or {}).get('databaseId') == MAINTAINER]


def untouched(issue, build):
	return ((issue['author'] or {}).get('databaseId') == BOT and issue['lastEditedAt'] is None and not issue['timelineItems']['nodes']
		and (issue['title'], issue['body']) == (build['title'], build['body']))


def approval_day(number, build):
	issue, approvals = read_request(number)
	require(issue['state'] == 'OPEN', f'Request #{number} is closed')
	if not untouched(issue, build):
		raise Outdated(f'Request #{number} was edited, renamed or reopened, or no longer matches the build and '
			'the current stable release. The newest edge gets its own request')
	require(approvals, f'Request #{number} has no 👍 from the maintainer')
	return datetime.fromisoformat(approvals[0]).astimezone(ZoneInfo('Europe/Berlin')).strftime('v%Y.%m.%d')


def next_version(day, build):
	taken = [(order(tag) + (0,))[3] for tag in build['tags'] if re.fullmatch(STABLE, tag) and tag.startswith(day)]
	number = max(taken, default=-1) + 1
	# An image tag without a release is left from another interrupted promotion.
	while image(version := f'{day}.{number}' if number else day) not in (None, build['digest']):
		number += 1
	return version


def find_release(version):
	try:
		return api(f'releases/tags/{version}')
	except subprocess.CalledProcessError as error:
		if '"status":"404"' not in (error.stdout or ''):
			raise
	# Only the list shows drafts. It lags behind, so it never proves that there is no release.
	return next((r for r in rows('releases') if r['tag_name'] == version), None)


def published(version, build):
	"""Whether this exact release exists; anything else under its name stops the promotion."""
	release = find_release(version)
	# Read last: GitHub creates a release on whatever commit an existing tag names.
	tag = next((ref['object']['sha'] for ref in rows(f'git/matching-refs/tags/{version}')
		if ref['ref'] == f'refs/tags/{version}'), None)
	require(tag in (None, build['sha']), f'Git tag {version} points to another commit')
	if release and not tag:
		raise NotVisible(f'GitHub does not show the Git tag of release {version}')
	require(release is None or release['author']['id'] == BOT and release['body'] == build['notes']
		and release['name'] == f'Mediatheka {version}' and not release['draft'] and not release['prerelease'],
		f'Release {version} is not the approved one')
	return release is not None


def request(edge):
	build = candidate(edge)
	require(build['version'] not in stable_releases() or image('latest') != build['digest'], f'{edge} is already stable')
	for issue in rows('issues?state=open'):
		require(issue['title'] != build['title'] or issue['user']['id'] != BOT, f"A request is already open: {issue['html_url']}")
	return ask(build)


def ask(build):
	issue = api('issues', payload=dict(title=build['title'], body=build['body']))
	# The next run must find this request instead of opening another one.
	require(confirm(lambda: any(known['number'] == issue['number'] for known in requests())),
		f"GitHub does not list the new request {issue['html_url']}")
	return f"Approve with 👍 on {issue['html_url']}. The next scheduled run then publishes it."


def requests():
	"""Every release request of this workflow, open or closed, latest first. Issues by anyone else do not count."""
	return sorted((issue for issue in rows('issues?state=all&creator=github-actions%5Bbot%5D')
		if issue['user']['id'] == BOT and re.fullmatch(f'Release {EDGE}', issue['title'])),
		key=lambda issue: issue['number'], reverse=True)


def edge_run(name):
	return int(name.rsplit('.', 1)[1])


def close(number, reason):
	api(f'issues/{number}', '--method', 'PATCH', payload=dict(state='closed', state_reason='not_planned'))
	api(f'issues/{number}/comments', payload=dict(body=f'Closed automatically: {reason}.'))


def withdraw(number, reason):
	"""Close a request nobody approved; False when it was approved or closed in the meantime."""
	issue, approvals = read_request(number)
	if issue['state'] != 'OPEN' or approvals:
		return False
	close(number, reason)
	return True


def cancelled(issues):
	"""Whether anyone but this workflow closed one of these requests."""
	for issue in issues:
		# The issue list may leave out who closed it.
		current = api(f"issues/{issue['number']}")
		if current['state'] == 'closed':
			closer = current.get('closed_by')
			require(closer, f"GitHub does not say who closed request #{issue['number']}. To request {issue['title'].removeprefix('Release ')} "
				'again, start this workflow with that edge tag')
			if closer['id'] != BOT:
				return True
	return False


def report(number, error):
	"""Say on the request why it is not published; False when the same cause is already there."""
	text = f'Not published: {error}'
	if any(comment['user']['id'] == BOT and comment['body'].startswith(text) for comment in rows(f'issues/{number}/comments')):
		print(f'::warning::Request #{number}: {text}')
		return False
	api(f'issues/{number}/comments', payload=dict(body=f"{text}\n\n[Workflow run]({URL}/actions/runs/{os.environ['GITHUB_RUN_ID']})"))
	return True


def tick():
	"""Hand an approved request to the publishing job and keep one correct request open for the newest edge."""
	edges = [r['tag_name'] for r in rows('releases') if r['prerelease'] and not r['draft']
		and r['author']['id'] == BOT and re.fullmatch(EDGE, r['tag_name'])]
	require(edges, 'There is no edge release')
	newest = f'Release {max(edges, key=edge_run)}'
	known = requests()
	# Settled: the newest edge needs no new request in this run.
	settled, approved, waiting, failures = False, None, [], []
	for issue in sorted((i for i in known if i['state'] == 'open'), key=lambda i: edge_run(i['title']), reverse=True):
		number, title = issue['number'], issue['title']
		current, approvals = read_request(number)
		if current['state'] != 'OPEN':
			# The list lags behind; the next run knows who closed it.
			settled |= title == newest
		elif not approvals:
			waiting.append(issue)
		else:
			try:
				build = candidate(title.removeprefix('Release '))
				if build['version'] and published(build['version'], build) and image('latest') == build['digest']:
					# Another request already published exactly this build, or only closing this one was left.
					close(number, 'this build is already stable')
				else:
					approval_day(number, build)
					approved = approved or number
				settled |= title == newest
			except (ValueError, OSError, subprocess.SubprocessError) as error:
				# Only an outdated text makes room for a new request, not a cancelled or broken build or a failed connection.
				settled |= title == newest and not isinstance(error, Outdated)
				if read_request(number)[0]['state'] == 'OPEN' and report(number, error):
					failures.append(f'Request #{number}: {error}')
	if approved:
		with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
			print(f'issue={approved}', file=output)
	for issue in waiting:
		number, title = issue['number'], issue['title']
		require(edge_run(title) <= edge_run(newest), f'GitHub does not list the edge release of request #{number}')
		if title != newest:
			reason = f"{newest.removeprefix('Release ')} is newer"
		elif settled:
			reason = 'another request for this build is open'
		else:
			build = candidate(newest.removeprefix('Release '))
			if image('latest') == build['digest']:
				reason = 'this build is already stable'
			elif untouched(read_request(number)[0], build):
				settled = True
				continue
			else:
				reason = 'it was changed, or the stable release it describes is no longer the current one. A new request follows'
		if not withdraw(number, reason):
			settled |= title == newest
	result = f'Request #{approved} is approved.' if approved else 'Nothing to publish.'
	if not settled:
		past = [issue for issue in known if issue['title'] == newest]
		# The latest request decides, and any other that was still open when this run started.
		deciding = past[:1] + [issue for issue in past[1:] if issue['state'] == 'open']
		build = None if cancelled(deciding) else candidate(newest.removeprefix('Release '))
		if build and image('latest') != build['digest']:
			require(len(past) < MAX_REPLACED, f'{newest} was requested too often. Start this workflow with the edge tag')
			# Read again: the maintainer may have closed one in the meantime.
			build = None if cancelled(deciding) else build
			result += f' {ask(build)}' if build else ''
		if not build:
			result += f' {newest} was cancelled.'
	require(not failures, '; '.join(failures))
	return result


def promote(number):
	require(re.fullmatch(r'[1-9]\d{0,9}', number), 'Enter the number of the release request')
	build = candidate(api(f'issues/{number}')['title'].removeprefix('Release '))
	day = approval_day(number, build)
	require((build['version'] or day).startswith(day),
		f"Tag {build['version']} already marks this commit, but the approval is from {day[1:]}. Continue with a newer edge")
	version, digest = build['version'] or next_version(day, build), build['digest']
	require(image(version) in (None, digest), f'Image tag {version} already belongs to another build')
	if build['version']:
		# A conflicting release or draft on the existing tag stops this before the first write.
		published(version, build)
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
				require(confirm(done), f'{name} could not be confirmed')
		except (ValueError, OSError, subprocess.SubprocessError) as error:
			raise ValueError(f'{version} is incomplete. Not confirmed: {missing}. '
				f'The next scheduled run tries again. Cause: {error}') from error
		require(current == day, f'{version} is incomplete. Not confirmed: {missing}. The 👍 was given again on another day. '
			f'If Git tag {version} exists, continue with a newer edge. Otherwise the next scheduled run publishes it with the new date')
	return f'Published [{version}]({URL}/releases/tag/{version}) with image `{IMAGE}@{digest}`.'


def main():
	edge, number = os.environ['EDGE'].strip(), os.environ['ISSUE'].strip()
	manual = os.environ['GITHUB_EVENT_NAME'] == 'workflow_dispatch'
	try:
		require(not manual or bool(edge) != bool(number), 'Enter either an edge tag or an issue number')
		result, status = (request(edge) if edge else promote(number) if number else tick()), 0
	except (ValueError, OSError, subprocess.SubprocessError) as error:
		# A cause already written on the request does not fail every further scheduled run.
		result, status = f'Stopped: {error}', int(manual or not number or report(number, error))
	print(f'::error::{result}' if status else result)
	with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
		print(result, file=summary)
	return status


if __name__ == '__main__':
	sys.exit(main())
