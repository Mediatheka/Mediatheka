"""Recheck the approval and exact build before a stable promotion write."""

from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import textwrap
from zoneinfo import ZoneInfo


REQUEST_WORKFLOW = Path(__file__).resolve().parents[1] / '.github/workflows/request-release.yml'
INPUTS = ('issue_number', 'comment_id', 'reaction_id', 'approval_digest',
	'run_id', 'attempt', 'revision', 'digest', 'version')


def request_contract():
	# Both workflows use the same request template, edit checks and pinned CI proof.
	source = REQUEST_WORKFLOW.read_text(encoding='utf-8')
	source = source.split("python3 - <<'PY'\n", 1)[1].rsplit('\n          PY', 1)[0]
	module = {'__name__': 'release_request_contract'}
	exec(compile(textwrap.dedent(source), str(REQUEST_WORKFLOW), 'exec'), module)
	return module


def instant(value):
	if type(value) is not str or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z', value):
		raise ValueError('Invalid GitHub timestamp')
	return datetime.fromisoformat(value.replace('Z', '+00:00'))


def binding_digest(record):
	return sha256(json.dumps(record, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


def read_reaction(contract, read, comment_id, reaction_id, comment_time, now):
	require, matches, valid_id = (contract[key] for key in ('require', 'matches', 'valid_id'))
	path = f"{contract['PREFIX']}/issues/comments/{comment_id}/reactions?content=%2B1"
	approved = []
	seen = set()
	for reaction in contract['pages'](path, read):
		user = reaction.get('user')
		require(valid_id(reaction.get('id')) and reaction.get('content') == '+1'
			and isinstance(user, dict) and valid_id(user.get('id')), 'Malformed GitHub reaction')
		require(reaction['id'] not in seen, 'Duplicate GitHub reaction')
		seen.add(reaction['id'])
		if matches(user, id=contract['OWNER_ID']):
			approved.append(reaction)
	require(len(approved) == 1 and matches(approved[0], id=reaction_id),
		'The original maintainer approval is missing or ambiguous')
	created = approved[0].get('created_at')
	require(comment_time < instant(created) <= now, 'Approval timestamp is outside the request lifetime')
	return created


def verify(inputs, contract, read, *, main_sha, now):
	require, matches, valid_id = (contract[key] for key in ('require', 'matches', 'valid_id'))
	for name, pattern in {
		'issue_number': r'[1-9][0-9]{0,18}', 'comment_id': r'[1-9][0-9]{0,18}',
		'reaction_id': r'[1-9][0-9]{0,18}', 'approval_digest': r'[0-9a-f]{64}',
		'version': r'v[0-9]{4}\.[0-9]{2}\.[0-9]{2}(?:\.[1-9][0-9]*)?',
	}.items():
		require(type(inputs.get(name)) is str and re.fullmatch(pattern, inputs[name]),
			f'Invalid release {name}')
	issue_number, comment_id, reaction_id = (int(inputs[key]) for key in ('issue_number', 'comment_id', 'reaction_id'))
	require(all(valid_id(value) for value in (issue_number, comment_id, reaction_id)),
		'Invalid approval identifiers')
	require(len(inputs['version']) <= 40, 'Invalid release version')

	prefix = contract['PREFIX']
	issue = read(f'{prefix}/issues/{issue_number}')
	comment = read(f'{prefix}/issues/comments/{comment_id}')
	require(matches(issue, number=issue_number) and matches(comment, id=comment_id), 'Approval thread identity differs')
	title_match = re.fullmatch(r'Mediatheka release request: (v[0-9.]+) \(([0-9a-f]{32})\)', issue.get('title') or '')
	comment_match = re.fullmatch(r'Request `([0-9a-f]{32})`\n\n- Manifest SHA-256 `([0-9a-f]{64})`\n.*?'
		r'\n\n## Changelog\n\n(.+)', comment.get('body') or '', re.DOTALL)
	require(title_match and comment_match and title_match[2] == comment_match[1], 'Malformed approval text')
	data = {key: inputs[key] for key in ('run_id', 'attempt', 'revision', 'digest')}
	data.update(claim=title_match[2], manifest_digest=comment_match[2],
		proposed_version=title_match[1], changelog=comment_match[3])
	title, body, text = contract['render'](data)
	contract['verified_publish'](data, read)
	revision = data['revision']
	require(type(main_sha) is str and re.fullmatch('[0-9a-f]{40}', main_sha), 'Invalid release workflow revision')
	if revision != main_sha:
		comparison = read(f'{prefix}/compare/{revision}...{main_sha}?per_page=1')
		require(matches(comparison, status='ahead') and matches(comparison.get('merge_base_commit'), sha=revision),
			'Approved revision is not an ancestor of main')

	binding = contract['verify_thread'](issue, comment, title, body, text, read)
	issue_time, comment_time = (instant(binding[key]) for key in ('issue_created_at', 'comment_created_at'))
	require(issue_time <= comment_time, 'Approval comment predates its issue')

	created_at = read_reaction(contract, read, comment_id, reaction_id, comment_time, now)
	approved_date = instant(created_at).astimezone(ZoneInfo('Europe/Berlin')).date().isoformat()
	version = inputs['version']
	require(version[1:11] == approved_date.replace('-', '.'), 'Release date differs from the Berlin approval date')
	expected = dict(binding, title=title, body=body, comment=text, reaction_id=reaction_id,
		created_at=created_at, version=version)
	expected.update({key: inputs[key] for key in ('run_id', 'attempt', 'revision', 'digest')})
	require(binding_digest(expected) == inputs['approval_digest'], 'Approval differs from the controller binding')

	main = read(f'{prefix}/git/ref/heads/main')
	require(matches(main, ref='refs/heads/main') and matches(main.get('object'), type='commit', sha=main_sha),
		'The release workflow is behind main')

	return dict(revision=revision, digest=data['digest'], changelog=data['changelog'],
		version=version, approved_date=approved_date)


def main():
	contract = request_contract()
	contract['require'](os.environ.get('GITHUB_ACTOR_ID') == str(contract['OWNER_ID'])
		and os.environ.get('GITHUB_ACTOR') == os.environ.get('GITHUB_TRIGGERING_ACTOR')
		and os.environ.get('GITHUB_EVENT_NAME') == 'workflow_dispatch'
		and os.environ.get('GITHUB_WORKFLOW_REF') == f"{contract['REPO']}/.github/workflows/release.yml@refs/heads/main",
		'Stable promotion requires a maintainer dispatch from main')
	main_sha = os.environ.get('GITHUB_SHA')
	checkout = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True, timeout=10).strip()
	contract['require'](checkout == main_sha, 'Stable promotion checkout differs from the dispatch revision')
	inputs = {name: os.environ['RELEASE_' + name.upper()] for name in INPUTS}
	print(json.dumps(verify(inputs, contract, contract['api'], main_sha=main_sha, now=datetime.now(timezone.utc))))


if __name__ == '__main__':
	try:
		main()
	except (ValueError, KeyError, TypeError, IndexError, AttributeError, OSError, subprocess.SubprocessError):
		# External responses and environment variables may contain arbitrary text.
		sys.exit('Stable promotion approval, build or main branch could not be verified.')
