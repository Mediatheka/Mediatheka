// The contract replay behind run.mjs and its test. See contract/README.md.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = dirname(fileURLToPath(import.meta.url));

// Credentials of the seeded accounts. The administrator is the container's
// APP_USERNAME/APP_PASSWORD account; the rest comes from the contract seed in contract/seed/django.sql.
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

const comparedHeaders = ['content-type', 'location', 'content-range', 'content-disposition', 'accept-ranges'];

function normalizeContentType(value) {
	return value ? value.split(';')[0].trim().toLowerCase() : null;
}

/** A backend under test; it keeps its own sessions, so two backends can run side by side. */
export function createClient(baseUrl) {
	if (!/^https?:\/\//.test(baseUrl ?? '')) throw new Error(`base URL must be http(s), got ${baseUrl}`);
	baseUrl = baseUrl.replace(/\/+$/, '');
	const sessions = new Map();

	async function requestHeaders(actorName, method) {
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

	async function execute(testCase) {
		const method = testCase.method;
		const { headers, jar } = await requestHeaders(testCase.as, method);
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

	return { baseUrl, execute };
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

// A stable text for any JSON value: object keys sorted, so equal values sort alike whatever their key order.
function canonical(value) {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (value && typeof value === 'object') {
		return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
	}
	return JSON.stringify(value);
}

function sortArraysAt(value, segments) {
	if (value === null || typeof value !== 'object') return;
	if (!segments.length) {
		if (Array.isArray(value)) value.sort((a, b) => (canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0));
		return;
	}
	const [head, ...rest] = segments;
	const keys = head === '*' ? Object.keys(value) : [head.replaceAll('~1', '/').replaceAll('~0', '~')];
	for (const key of keys) if (Object.hasOwn(value, key)) sortArraysAt(value[key], rest);
}

/**
 * A copy of an observed answer whose arrays at the given pointers ("*" matches one key or index) are sorted, for
 * answers whose order is an accepted difference: compared afterwards, the same items in any order are equal.
 */
export function withUnordered(answer, pointers) {
	if (!pointers.length || !answer) return answer;
	const copy = structuredClone(answer);
	for (const pointer of pointers) sortArraysAt(copy, pointer.split('/').slice(1));
	return copy;
}

/** Differences between an expected and an observed answer, skipping the ignored pointers. */
export function compare(expect, observed, ignores = []) {
	if (!expect) return [{ pointer: '(case)', expected: 'recorded expectation', actual: 'none' }];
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

const METHOD = /^(GET|POST|PUT|PATCH|DELETE|HEAD|\*) (\/\S*)$/;
const VIEW_POINTER = /^\/(status|headers|json|bodySha256|bodyBytes)(\/|$)/;
const JSON_POINTER = /^\/json(\/|$)/;

// "METHOD /path" names one route; a trailing "*" on the path matches every
// contract path with that prefix, and method "*" every method.
function matcher(pattern) {
	const [, method, path] = METHOD.exec(pattern) ?? [];
	if (!path) return null;
	const prefix = path.endsWith('*') ? path.slice(0, -1) : null;
	return key => {
		const [keyMethod, keyPath] = key.split(' ');
		if (method !== '*' && method !== keyMethod) return false;
		return prefix === null ? keyPath === path : keyPath.startsWith(prefix);
	};
}

/** Validates the allowlist against the contract routes; every entry needs a reason and the decision behind it. */
export function loadAllowlist(document, keys) {
	const problems = [];
	const entries = Array.isArray(document?.entries) ? document.entries : null;
	if (!entries) {
		return { problems: ['allowlist: expected an "entries" array'], dropped: new Map(), ignores: () => [], unordered: () => [], droppingEntries: 0 };
	}
	const dropped = new Map();
	const ignoreRules = [];
	const unorderedRules = [];
	let droppingEntries = 0;
	entries.forEach((entry, index) => {
		const name = `allowlist entry ${index + 1} (${entry?.match ?? 'no match'})`;
		const match = typeof entry?.match === 'string' ? matcher(entry.match) : null;
		if (!match) return problems.push(`${name}: "match" must be "METHOD /path" with an optional trailing *`);
		if (typeof entry.reason !== 'string' || !entry.reason.trim()) problems.push(`${name}: needs a reason`);
		if (typeof entry.decision !== 'string' || !entry.decision.trim()) problems.push(`${name}: needs the decision that justifies it`);
		const hasIgnore = entry.ignore !== undefined;
		const hasUnordered = entry.unordered !== undefined;
		if ((entry.dropped === true) === (hasIgnore || hasUnordered)) {
			return problems.push(`${name}: set either "dropped": true or "ignore" and/or "unordered"`);
		}
		const matched = keys.filter(match);
		if (!matched.length) problems.push(`${name}: matches no contract route`);
		if (entry.dropped) {
			droppingEntries += 1;
			for (const key of matched) dropped.set(key, entry.reason);
		}
		if (hasIgnore) {
			if (!Array.isArray(entry.ignore) || !entry.ignore.length || !entry.ignore.every(p => typeof p === 'string' && VIEW_POINTER.test(p))) {
				problems.push(`${name}: "ignore" must list pointers into /status, /headers, /json or /bodySha256`);
			} else ignoreRules.push({ match, pointers: entry.ignore });
		}
		// Arrays whose order is the accepted difference: both answers are sorted there before comparing.
		if (hasUnordered) {
			if (!Array.isArray(entry.unordered) || !entry.unordered.length || !entry.unordered.every(p => typeof p === 'string' && JSON_POINTER.test(p))) {
				problems.push(`${name}: "unordered" must list pointers into /json`);
			} else unorderedRules.push({ match, pointers: entry.unordered });
		}
	});
	const pointers = rules => key => rules.filter(rule => rule.match(key)).flatMap(rule => rule.pointers);
	return { problems, dropped, ignores: pointers(ignoreRules), unordered: pointers(unorderedRules), droppingEntries };
}

// Printed differences are bounded and mask credential-like fields, so a CI log never carries a token or password.
const SECRET = /token|key|password|secret|csrf|session|cookie|nonce|verifier|authorization/i;
const SHOWN_CHARACTERS = 400;

export function isSecret(name) {
	return SECRET.test(name ?? '');
}

function mask(value) {
	if (Array.isArray(value)) return value.map(mask);
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, isSecret(name) ? '<masked>' : mask(item)]));
	}
	return value;
}

export function shown(value) {
	return brief(mask(value));
}

export function loadCaseFiles() {
	const directory = join(root, 'cases');
	return readdirSync(directory)
		.filter(name => name.endsWith('.json'))
		.sort()
		.map(name => ({ file: join(directory, name), cases: JSON.parse(readFileSync(join(directory, name), 'utf8')) }));
}

export function loadRoutes() {
	return JSON.parse(readFileSync(join(root, 'routes.json'), 'utf8'));
}

/** Every contract route as "METHOD /path", in routes.json order. */
export function routeKeys(document) {
	return document.routes.flatMap(route => Object.keys(route.methods).map(method => `${method} ${route.path}`));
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

export function syncStatuses(document, files, write) {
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

export function checkCoverage(document, files) {
	const keys = new Set(routeKeys(document));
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

export function brief(value) {
	const text = JSON.stringify(value) ?? 'undefined';
	return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}
