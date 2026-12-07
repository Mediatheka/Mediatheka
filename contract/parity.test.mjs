// Proves the parity harness: the real new server answers both sides, and a
// proxy in front of one side breaks chosen routes on purpose.
// Needs the pinned Bun on PATH and server/node_modules (bun install in server/).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { root, withUnordered } from './lib.mjs';

const work = mkdtempSync(join(tmpdir(), 'parity-test-'));
let server;
let serverUrl;
let proxy;
let proxyUrl;
const broken = new Set();

function freePort() {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once('error', reject);
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});
}

async function waitForHealth(url, child) {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
		try {
			if ((await fetch(`${url}/api/health/`)).ok) return;
		} catch {}
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	throw new Error('server did not become healthy');
}

before(async () => {
	const port = await freePort();
	serverUrl = `http://127.0.0.1:${port}`;
	server = spawn('bun', ['src/index.ts', 'web'], {
		cwd: join(root, '..', 'server'),
		stdio: 'ignore',
		env: {
			PATH: process.env.PATH,
			APP_PORT: String(port),
			APP_HOST: 'http://localhost:8000',
			APP_USERNAME: 'ci',
			APP_PASSWORD: 'ci-test-only',
			POSTGRES_PASSWORD: 'unused-by-these-routes',
			APP_APP_DIR: work,
			TZ: 'UTC',
		},
	});
	await waitForHealth(serverUrl, server);
	// Forwards to the real server, except that broken paths answer a wrong JSON body.
	proxy = createServer(async (request, response) => {
		if (broken.has(request.url)) {
			response.writeHead(200, { 'content-type': 'application/json' });
			response.end('"BROKEN"');
			return;
		}
		const upstream = await fetch(`${serverUrl}${request.url}`, { method: request.method, headers: request.headers, redirect: 'manual' });
		const headers = Object.fromEntries([...upstream.headers].filter(([name]) => !['content-length', 'content-encoding', 'transfer-encoding'].includes(name)));
		response.writeHead(upstream.status, headers);
		response.end(Buffer.from(await upstream.arrayBuffer()));
	});
	await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
	proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
});

after(() => {
	server?.kill();
	proxy?.close();
	rmSync(work, { recursive: true, force: true });
});

function writeJson(name, value) {
	const path = join(work, name);
	writeFileSync(path, JSON.stringify(value));
	return path;
}

const adminDropped = { match: '* /admin/*', dropped: true, reason: 'test', decision: 'test' };

function parity(extra, { allowlist = { entries: [adminDropped] }, ported = { routes: ['GET /api/health/'] } } = {}) {
	const args = [
		join(root, 'parity.mjs'),
		'--django-url', serverUrl,
		'--server-url', proxyUrl ?? 'http://127.0.0.1:9',
		'--allowlist', writeJson('allowlist.json', allowlist),
		'--ported', writeJson('ported.json', ported),
		'--only', 'health-',
		'--only', 'ping-anonymous',
		...extra,
	];
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		child.stdout.on('data', chunk => (output += chunk));
		child.stderr.on('data', chunk => (output += chunk));
		child.once('error', reject);
		child.once('close', code => resolve({ code, output }));
	});
}

test('equal answers pass and the report counts ported routes', async () => {
	broken.clear();
	const { code, output } = await parity([]);
	assert.equal(code, 0, output);
	assert.match(output, /^equal +GET \/api\/health\/ \(1\/1 cases equal\)$/m);
	assert.match(output, /^not yet ported +GET \/api\/ping\/ \(1\/1 cases equal, can be listed as ported\)$/m);
	assert.match(output, /parity: 1 of 174 contract routes ported \(1 equal, 0 different\)/);
});

test('a broken ported route fails the harness', async () => {
	broken.clear();
	broken.add('/api/health/');
	const { code, output } = await parity([]);
	assert.equal(code, 1, output);
	assert.match(output, /^DIFFERENT +GET \/api\/health\/ \(0\/1 cases equal\)$/m);
	assert.match(output, /\/json: django "OK", server "BROKEN"/);
	assert.match(output, /\(0 equal, 1 different\)/);
});

test('an allowlisted difference passes', async () => {
	broken.clear();
	broken.add('/api/health/');
	const allowlist = { entries: [adminDropped, { match: 'GET /api/health/', ignore: ['/json'], reason: 'test', decision: 'test' }] };
	const { code, output } = await parity([], { allowlist });
	assert.equal(code, 0, output);
});

test('a broken route that is not yet ported is reported without failing', async () => {
	broken.clear();
	broken.add('/api/ping/');
	const { code, output } = await parity([]);
	assert.equal(code, 0, output);
	assert.match(output, /^not yet ported +GET \/api\/ping\/ \(0\/1 cases equal\)$/m);
});

test('invalid allowlist and ported entries stop before any request', async () => {
	const cases = [
		[{ entries: [{ match: '* /admin/*', dropped: true, decision: 'test' }] }, { routes: [] }, /needs a reason/],
		[{ entries: [{ match: '* /admin/*', dropped: true, reason: 'test' }] }, { routes: [] }, /needs the decision/],
		[{ entries: [{ match: 'GET /nowhere/', dropped: true, reason: 'test', decision: 'test' }] }, { routes: [] }, /matches no contract route/],
		[{ entries: [{ match: 'GET /api/health/', ignore: ['/body'], reason: 'test', decision: 'test' }] }, { routes: [] }, /"ignore" must list pointers/],
		[{ entries: [{ match: 'GET /api/health/', unordered: ['/status'], reason: 'test', decision: 'test' }] }, { routes: [] }, /"unordered" must list pointers into \/json/],
		[{ entries: [adminDropped] }, { routes: ['GET /api/nowhere/'] }, /is not a contract route/],
		[{ entries: [adminDropped] }, { routes: ['GET /admin/'] }, /is dropped by the allowlist/],
		[{ entries: [adminDropped] }, { routes: ['GET /api/health/', 'GET /api/health/'] }, /is listed twice/],
	];
	for (const [allowlist, ported, message] of cases) {
		const { code, output } = await parity([], { allowlist, ported });
		assert.equal(code, 1, output);
		assert.match(output, message);
	}
});

test('unordered pointers sort only the named arrays, so the same items in another order compare equal', () => {
	const answer = order => ({
		status: 200,
		json: { results: { video_results: order.map(id => ({ youtube_id: id, tags: ['b', 'a'] })), tags: ['b', 'a'] } },
	});
	const pointers = ['/json/results/video_results'];
	const reference = answer(['v2', 'v1', 'v3']);
	const sorted = withUnordered(reference, pointers);
	assert.deepEqual(sorted, withUnordered(answer(['v3', 'v1', 'v2']), pointers));
	assert.deepEqual(sorted.json.results.video_results.map(item => item.youtube_id), ['v1', 'v2', 'v3']);
	assert.deepEqual(sorted.json.results.video_results[0].tags, ['b', 'a']);
	assert.deepEqual(sorted.json.results.tags, ['b', 'a']);
	assert.deepEqual(reference.json.results.video_results.map(item => item.youtube_id), ['v2', 'v1', 'v3']);
	assert.notDeepEqual(sorted, withUnordered(answer(['v1', 'v2']), pointers));
	assert.deepEqual(withUnordered({ json: { a: [[2, 1], [1, 0]] } }, ['/json/a/*']), { json: { a: [[1, 2], [0, 1]] } });
});

test('the committed ported list and allowlist are valid', async () => {
	broken.clear();
	const args = [join(root, 'parity.mjs'), '--django-url', serverUrl, '--server-url', proxyUrl, '--only', 'health-'];
	const { code, output } = await new Promise(resolve => {
		const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let text = '';
		child.stdout.on('data', chunk => (text += chunk));
		child.stderr.on('data', chunk => (text += chunk));
		child.once('close', exit => resolve({ code: exit, output: text }));
	});
	assert.equal(code, 0, output);
	assert.doesNotMatch(output, /invalid:/);
});
