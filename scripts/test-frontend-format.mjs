import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'frontend-format-'));
const localPrettier = resolve('frontend/node_modules/prettier');
const config = readFileSync('.pre-commit-config.yaml', 'utf8');
const run = (command, args) => spawnSync(command, args, {
	cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
});
try {
	mkdirSync(`${root}/frontend`, { recursive: true });
	mkdirSync(`${root}/scripts`);
	mkdirSync(`${root}/bin`);
	copyFileSync('frontend/package.json', `${root}/frontend/package.json`);
	if (existsSync('scripts/format-frontend.mjs')) {
		copyFileSync('scripts/format-frontend.mjs', `${root}/scripts/format-frontend.mjs`);
	}
	writeFileSync(`${root}/bin/prettier`, '#!/bin/sh\necho poisoned > fallback-ran\necho corrupted > sample.json\n', { mode: 0o755 });
	const sample = '{"value":1}';
	writeFileSync(`${root}/frontend/sample.json`, sample);
	let result = run('npm', ['run', '--prefix', 'frontend', 'format']);
	assert.notEqual(result.status, 0, 'missing dependencies must fail');
	assert.match(result.stderr, /npm ci --prefix frontend/);
	assert(!existsSync(`${root}/frontend/fallback-ran`), 'PATH formatter must never run');
	assert.equal(readFileSync(`${root}/frontend/sample.json`, 'utf8'), sample);

	mkdirSync(`${root}/frontend/node_modules/prettier`, { recursive: true });
	writeFileSync(`${root}/frontend/node_modules/prettier/package.json`, '{"version":"4.0.0-alpha.8"}');
	result = run('npm', ['run', '--prefix', 'frontend', 'format']);
	assert.notEqual(result.status, 0, 'wrong local version must fail');
	assert.match(result.stderr, /npm ci --prefix frontend/);
	assert.equal(readFileSync(`${root}/frontend/sample.json`, 'utf8'), sample);
	rmSync(`${root}/frontend/node_modules/prettier`, { recursive: true });
	symlinkSync(localPrettier, `${root}/frontend/node_modules/prettier`, 'dir');
	result = run('npm', ['run', '--prefix', 'frontend', 'format']);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(readFileSync(`${root}/frontend/sample.json`, 'utf8'), '{ "value": 1 }\n');
	assert(!existsSync(`${root}/frontend/fallback-ran`));

	// Use the real hook definition and pre-commit's staged-file selection.
	const hook = config.match(/      - id: prettier\n[\s\S]*?(?=      - id:|  - repo:|\nexclude:)/)?.[0];
	assert(hook, 'prettier hook exists');
	writeFileSync(`${root}/.pre-commit-config.yaml`, `repos:\n  - repo: local\n    hooks:\n${hook}`);
	assert.equal(run('git', ['init', '-q']).status, 0);
	writeFileSync(`${root}/README.md`, 'fixture\n');
	assert.equal(run('git', ['add', 'README.md']).status, 0);
	writeFileSync(`${root}/frontend/sample.json`, sample);
	result = run('pre-commit', ['run', 'prettier']);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.match(result.stdout, /Skipped/);
	assert.equal(readFileSync(`${root}/frontend/sample.json`, 'utf8'), sample);
	assert.equal(run('git', ['add', 'frontend/sample.json']).status, 0);
	result = run('pre-commit', ['run', 'prettier']);
	assert.equal(result.status, 1, result.stdout + result.stderr);
	assert.match(result.stdout, /files were modified by this hook/);
	assert.equal(readFileSync(`${root}/frontend/sample.json`, 'utf8'), '{ "value": 1 }\n');
	console.log('frontend formatter regression passed');
} finally {
	rmSync(root, { recursive: true, force: true });
}
