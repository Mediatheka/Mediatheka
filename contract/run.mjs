#!/usr/bin/env node
// Replays the recorded HTTP contract against a running backend.
// Usage: node contract/run.mjs --base-url http://localhost:8000 [--record] [--learn] [--only <case-id-prefix>]
// The backend must run on a freshly seeded database (contract/seed); cases
// run in file order and later cases rely on the state earlier ones left.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
	const args = { baseUrl: process.env.CONTRACT_BASE_URL, record: false, learn: false, only: null };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--base-url') args.baseUrl = argv[++i];
		else if (arg === '--record') args.record = true;
		else if (arg === '--learn') args.learn = true;
		else if (arg === '--only') args.only = argv[++i];
		else throw new Error(`unknown argument ${arg}`);
	}
	if (!args.baseUrl) throw new Error('pass --base-url or set CONTRACT_BASE_URL');
	if (!/^https?:\/\//.test(args.baseUrl)) throw new Error('base URL must be http(s)');
	args.baseUrl = args.baseUrl.replace(/\/+$/, '');
	return args;
}

// Credentials of the seeded accounts. The administrator is the container's
// APP_USERNAME/APP_PASSWORD account; the rest comes from contract/seed/seed.sql.
const actors = {
	anonymous: {},
	'admin-session': {
		login: [process.env.CONTRACT_ADMIN_USER ?? 'ci', process.env.CONTRACT_ADMIN_PASSWORD ?? 'ci-test-only'],
	},
	'viewer-session': { login: ['viewer', 'viewer-contract-only'] },
	// A fresh session per case, for cases that end or replace their session.
	'viewer-fresh-session': { login: ['viewer', 'viewer-contract-only'], fresh: true },
	'admin-token': { token: 'contract0admin0token00000000000000000000' },
	'viewer-token': { token: 'contract0viewer0token0000000000000000000' },
	'invalid-token': { token: 'contract0unknown0token000000000000000000' },
};

function cookieJar() {
	const jar = new Map();
	return {
		store(response) {
			for (const line of response.headers.getSetCookie()) {
				const [pair, ...attrs] = line.split(';');
				const index = pair.indexOf('=');
				const name = pair.slice(0, index).trim();
				const value = pair.slice(index + 1).trim();
				const expired = attrs.some(attr => /^\s*max-age=0\s*$/i.test(attr)) || value === '' || value === '""';
				if (expired) jar.delete(name);
				else jar.set(name, value);
			}
		},
		header() {
			return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
		},
		get(name) {
			return jar.get(name);
		},
	};
}

async function login(baseUrl, [username, password]) {
	const jar = cookieJar();
	const response = await fetch(`${baseUrl}/api/user/login/`, {
		method: 'POST',
		redirect: 'manual',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
		body: JSON.stringify({ username, password }),
	});
	jar.store(response);
	if (response.status !== 204 || !jar.get('sessionid')) {
		throw new Error(`login as ${username} failed with HTTP ${response.status}`);
	}
	return jar;
}

const sessions = new Map();

async function requestHeaders(baseUrl, actorName, method) {
	const actor = actors[actorName];
	if (!actor) throw new Error(`unknown actor ${actorName}`);
	const headers = {};
	if (actor.token) headers.Authorization = `Token ${actor.token}`;
	if (actor.login) {
		let jar = actor.fresh ? null : sessions.get(actorName);
		if (!jar) {
			jar = await login(baseUrl, actor.login);
			if (!actor.fresh) sessions.set(actorName, jar);
		}
		headers.Cookie = jar.header();
		const csrf = jar.get('csrftoken');
		if (csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) headers['X-CSRFToken'] = csrf;
		return { headers, jar };
	}
	return { headers, jar: null };
}

const comparedHeaders = ['content-type', 'location', 'content-range', 'content-disposition', 'accept-ranges'];

function normalizeContentType(value) {
	return value ? value.split(';')[0].trim().toLowerCase() : null;
}

async function execute(baseUrl, testCase) {
	const method = testCase.method;
	const { headers, jar } = await requestHeaders(baseUrl, testCase.as, method);
	Object.assign(headers, testCase.headers ?? {});
	const init = { method, headers, redirect: 'manual' };
	if (testCase.body !== undefined) {
		headers['Content-Type'] ??= 'application/json';
		init.body = typeof testCase.body === 'string' ? testCase.body : JSON.stringify(testCase.body);
	}
	const response = await fetch(`${baseUrl}${testCase.path}`, init);
	jar?.store(response);
	const bytes = Buffer.from(await response.arrayBuffer());
	const observed = { status: response.status, headers: {} };
	for (const name of comparedHeaders) {
		let value = response.headers.get(name);
		if (value === null) continue;
		if (name === 'content-type') value = normalizeContentType(value);
		if (name === 'location') value = value.replace(baseUrl, '');
		observed.headers[name] = value;
	}
	const type = observed.headers['content-type'];
	if (testCase.compareBody === false) {
		// Status and headers only: build-dependent bodies such as the SPA index.
	} else if (type === 'application/json' || type?.endsWith('+json')) {
		observed.json = bytes.length ? JSON.parse(bytes.toString('utf8')) : null;
	} else if (bytes.length) {
		observed.bodySha256 = createHash('sha256').update(bytes).digest('hex');
		observed.bodyBytes = bytes.length;
	}
	return observed;
}

// Pointers use JSON Pointer syntax; "*" matches any key or index.
function ignored(pointer, ignores) {
	const parts = pointer.split('/');
	return ignores.some(pattern => {
		const want = pattern.split('/');
		if (want.length > parts.length) return false;
		return want.every((segment, index) => segment === '*' || segment === parts[index]);
	});
}

function escapeKey(key) {
	return String(key).replaceAll('~', '~0').replaceAll('/', '~1');
}

function diff(expected, actual, pointer, ignores, out) {
	if (ignored(pointer, ignores)) return out;
	const kind = value => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
	if (kind(expected) !== kind(actual)) {
		out.push({ pointer: pointer || '/', expected, actual });
		return out;
	}
	if (kind(expected) === 'array') {
		if (expected.length !== actual.length) {
			out.push({ pointer: `${pointer}/length`, expected: expected.length, actual: actual.length });
		}
		for (let i = 0; i < Math.min(expected.length, actual.length); i += 1) {
			diff(expected[i], actual[i], `${pointer}/${i}`, ignores, out);
		}
		return out;
	}
	if (kind(expected) === 'object') {
		for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
			const child = `${pointer}/${escapeKey(key)}`;
			if (!(key in actual)) {
				if (!ignored(child, ignores)) out.push({ pointer: child, expected: expected[key], actual: '<missing>' });
			} else if (!(key in expected)) {
				if (!ignored(child, ignores)) out.push({ pointer: child, expected: '<missing>', actual: actual[key] });
			} else diff(expected[key], actual[key], child, ignores, out);
		}
		return out;
	}
	if (expected !== actual) out.push({ pointer: pointer || '/', expected, actual });
	return out;
}

function compare(testCase, observed) {
	const expect = testCase.expect;
	if (!expect) return [{ pointer: '(case)', expected: 'recorded expectation', actual: 'none' }];
	const ignores = testCase.ignore ?? [];
	const expectedView = { status: expect.status, headers: expect.headers ?? {} };
	const actualView = { status: observed.status, headers: observed.headers };
	if ('json' in expect || 'json' in observed) {
		expectedView.json = expect.json;
		actualView.json = observed.json;
	}
	if (expect.bodySha256 || observed.bodySha256) {
		expectedView.bodySha256 = expect.bodySha256;
		actualView.bodySha256 = observed.bodySha256;
		expectedView.bodyBytes = expect.bodyBytes;
		actualView.bodyBytes = observed.bodyBytes;
	}
	return diff(expectedView, actualView, '', ignores, []);
}

function loadCaseFiles() {
	const directory = join(root, 'cases');
	return readdirSync(directory)
		.filter(name => name.endsWith('.json'))
		.sort()
		.map(name => ({ file: join(directory, name), cases: JSON.parse(readFileSync(join(directory, name), 'utf8')) }));
}

function loadRoutes() {
	return JSON.parse(readFileSync(join(root, 'routes.json'), 'utf8'));
}

function routeKeys(document) {
	return new Set(document.routes.flatMap(route => Object.keys(route.methods).map(method => `${method} ${route.path}`)));
}

// routes.json repeats each route's recorded statuses so the inventory reads on its own.
function recordedStatuses(files) {
	const statuses = new Map();
	for (const { cases } of files) {
		for (const testCase of cases) {
			const key = `${testCase.method} ${testCase.route}`;
			if (!statuses.has(key)) statuses.set(key, new Set());
			if (testCase.expect) statuses.get(key).add(testCase.expect.status);
		}
	}
	return statuses;
}

function syncStatuses(document, files, write) {
	const statuses = recordedStatuses(files);
	const problems = [];
	for (const route of document.routes) {
		for (const [method, entry] of Object.entries(route.methods)) {
			const want = [...(statuses.get(`${method} ${route.path}`) ?? [])].sort((a, b) => a - b);
			if (write) entry.statuses = want;
			else if (JSON.stringify(entry.statuses) !== JSON.stringify(want)) {
				problems.push(`route ${method} ${route.path} lists statuses ${JSON.stringify(entry.statuses)}, cases record ${JSON.stringify(want)}`);
			}
		}
	}
	if (write) writeFileSync(join(root, 'routes.json'), `${JSON.stringify(document, null, '\t')}\n`);
	return problems;
}

function checkCoverage(document, files) {
	const keys = routeKeys(document);
	const covered = new Set();
	const problems = [];
	const ids = new Set();
	for (const { cases } of files) {
		for (const testCase of cases) {
			if (ids.has(testCase.id)) problems.push(`duplicate case id ${testCase.id}`);
			ids.add(testCase.id);
			const key = `${testCase.method} ${testCase.route}`;
			if (!keys.has(key)) problems.push(`case ${testCase.id} names unknown route ${key}`);
			covered.add(key);
		}
	}
	for (const key of keys) if (!covered.has(key)) problems.push(`route ${key} has no case`);
	return problems;
}

function brief(value) {
	const text = JSON.stringify(value) ?? 'undefined';
	return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

function serialize(cases) {
	return `${JSON.stringify(cases, null, '\t')}\n`;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const files = loadCaseFiles();
	const document = loadRoutes();
	const coverage = checkCoverage(document, files);
	if (!args.record && !args.learn && !args.only) coverage.push(...syncStatuses(document, files, false));
	if (coverage.length) {
		for (const problem of coverage) console.error(`coverage: ${problem}`);
		process.exitCode = 1;
		return;
	}
	let failures = 0;
	let total = 0;
	for (const { file, cases } of files) {
		let changed = false;
		for (const testCase of cases) {
			if (args.only && !testCase.id.startsWith(args.only)) continue;
			total += 1;
			let observed;
			try {
				observed = await execute(args.baseUrl, testCase);
			} catch (error) {
				failures += 1;
				console.error(`FAIL ${testCase.id}: ${error.message}`);
				continue;
			}
			if (args.record) {
				const { bodyBytes, ...rest } = observed;
				testCase.expect = bodyBytes === undefined ? rest : { ...rest, bodyBytes };
				changed = true;
				continue;
			}
			const differences = compare(testCase, observed);
			if (args.learn && differences.length) {
				testCase.ignore = [...new Set([...(testCase.ignore ?? []), ...differences.map(item => item.pointer)])].sort();
				changed = true;
				console.log(`LEARN ${testCase.id}: ${differences.map(item => item.pointer).join(', ')}`);
				continue;
			}
			if (differences.length) {
				failures += 1;
				console.error(`FAIL ${testCase.id} (${testCase.method} ${testCase.path} as ${testCase.as})`);
				for (const item of differences.slice(0, 20)) {
					console.error(`  ${item.pointer}: expected ${brief(item.expected)}, got ${brief(item.actual)}`);
				}
			}
		}
		if (changed) writeFileSync(file, serialize(cases));
	}
	if (args.record && !args.only) syncStatuses(document, files, true);
	const mode = args.record ? 'recorded' : args.learn ? 'learned' : 'replayed';
	console.log(`${mode} ${total} cases against ${args.baseUrl}: ${failures} failed`);
	if (failures) process.exitCode = 1;
}

await main();
