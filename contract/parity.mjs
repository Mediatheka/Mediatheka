#!/usr/bin/env node
// Replays the contract against Django and the new server side by side and
// reports per contract route: equal, different, not yet ported, or dropped.
// Usage: node contract/parity.mjs --django-url <url> --server-url <url>
//        [--ported <file>] [--allowlist <file>] [--only <case-id-prefix>]... [--verbose]
// Each backend must run on its own freshly seeded database; contract/parity.sh
// prepares both. Fails when a route listed as ported differs, when Django
// cannot answer a case, or when the ported list or the allowlist is invalid.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brief, checkCoverage, compare, createClient, loadCaseFiles, loadRoutes, root, routeKeys, withUnordered } from './lib.mjs';

function parseArgs(argv) {
	const args = {
		djangoUrl: null,
		serverUrl: null,
		ported: join(root, 'parity', 'ported.json'),
		allowlist: join(root, 'parity', 'allowlist.json'),
		verbose: false,
		only: [],
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--django-url') args.djangoUrl = argv[++i];
		else if (arg === '--server-url') args.serverUrl = argv[++i];
		else if (arg === '--ported') args.ported = argv[++i];
		else if (arg === '--allowlist') args.allowlist = argv[++i];
		else if (arg === '--only') args.only.push(argv[++i]);
		else if (arg === '--verbose') args.verbose = true;
		else throw new Error(`unknown argument ${arg}`);
	}
	if (!args.djangoUrl || !args.serverUrl) throw new Error('pass --django-url and --server-url');
	return args;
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
function loadAllowlist(document, keys) {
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

/** Validates the ported list: known, unique, not dropped routes. */
function loadPorted(document, keys, dropped) {
	const problems = [];
	const routes = Array.isArray(document?.routes) ? document.routes : null;
	if (!routes) return { problems: ['ported: expected a "routes" array'], ported: new Set() };
	const known = new Set(keys);
	const ported = new Set();
	for (const key of routes) {
		if (!known.has(key)) problems.push(`ported: ${JSON.stringify(key)} is not a contract route ("METHOD /path" from routes.json)`);
		else if (dropped.has(key)) problems.push(`ported: ${key} is dropped by the allowlist`);
		else if (ported.has(key)) problems.push(`ported: ${key} is listed twice`);
		ported.add(key);
	}
	return { problems, ported };
}

// Printed differences are bounded and mask credential-like fields, so a CI log never carries a token or password.
const SECRET = /token|key|password|secret|csrf|session|cookie|nonce|verifier|authorization/i;
const SHOWN_CHARACTERS = 400;

function isSecret(name) {
	return SECRET.test(name ?? '');
}

function mask(value) {
	if (Array.isArray(value)) return value.map(mask);
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, isSecret(name) ? '<masked>' : mask(item)]));
	}
	return value;
}

function shown(value) {
	return brief(mask(value));
}

/** The value at a JSON Pointer into an observed answer ({ status, headers, json, ... }). */
function resolve(answer, pointer) {
	let value = answer;
	for (const raw of pointer.split('/').slice(1)) {
		if (value === null || typeof value !== 'object') return undefined;
		value = value[raw.replaceAll('~1', '/').replaceAll('~0', '~')];
	}
	return value;
}

/** For an array length difference, the items only one backend returned: the difference itself, not just a count. */
function surplus(pointer, answers) {
	if (!pointer.endsWith('/length') || !answers?.django || !answers?.server) return [];
	const parent = pointer.slice(0, -'/length'.length);
	const django = resolve(answers.django, parent);
	const server = resolve(answers.server, parent);
	if (!Array.isArray(django) || !Array.isArray(server)) return [];
	const common = Math.min(django.length, server.length);
	const [name, longer] = django.length > server.length ? ['django', django] : ['server', server];
	const text = JSON.stringify(mask(longer.slice(common)));
	const bounded = text.length > SHOWN_CHARACTERS ? `${text.slice(0, SHOWN_CHARACTERS)}…` : text;
	return [`only ${name} has ${parent || '/'}/${common}..${longer.length - 1}: ${bounded}`];
}

function readJson(path) {
	return JSON.parse(readFileSync(path, 'utf8'));
}

async function observe(client, testCase) {
	try {
		return { observed: await client.execute(testCase) };
	} catch (error) {
		return { error: error.message };
	}
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const django = createClient(args.djangoUrl);
	const server = createClient(args.serverUrl);
	const files = loadCaseFiles();
	const routes = loadRoutes();
	const keys = routeKeys(routes);
	const allowlist = loadAllowlist(readJson(args.allowlist), keys);
	const { problems: portedProblems, ported } = loadPorted(readJson(args.ported), keys, allowlist.dropped);
	const problems = [...checkCoverage(routes, files), ...allowlist.problems, ...portedProblems];
	if (problems.length) {
		for (const problem of problems) console.error(`invalid: ${problem}`);
		process.exitCode = 1;
		return;
	}

	// Cases run in file order on both backends, so each sees the state its earlier cases left.
	const results = new Map(keys.map(key => [key, []]));
	for (const { cases } of files) {
		for (const testCase of cases) {
			if (args.only.length && !args.only.some(prefix => testCase.id.startsWith(prefix))) continue;
			const key = `${testCase.method} ${testCase.route}`;
			const reference = await observe(django, testCase);
			const candidate = await observe(server, testCase);
			let differences;
			if (reference.error) differences = [{ pointer: '(django)', expected: 'an answer', actual: reference.error }];
			else if (candidate.error) differences = [{ pointer: '(server)', expected: 'an answer', actual: candidate.error }];
			else {
				const unordered = allowlist.unordered(key);
				differences = compare(
					withUnordered(reference.observed, unordered),
					withUnordered(candidate.observed, unordered),
					[...(testCase.ignore ?? []), ...allowlist.ignores(key)],
				);
			}
			results.get(key).push({
				testCase,
				referenceFailed: Boolean(reference.error),
				differences,
				answers: { django: reference.observed, server: candidate.observed },
			});
		}
	}

	const counts = { equal: 0, different: 0, notPorted: 0, notPortedEqual: 0, dropped: 0, skipped: 0 };
	let referenceFailures = 0;
	const printDifferences = outcomes => {
		for (const { testCase, differences, answers } of outcomes) {
			if (!differences.length) continue;
			console.log(`    ${testCase.id} (${testCase.method} ${testCase.path} as ${testCase.as})`);
			for (const item of differences.slice(0, 20)) {
				if (item.pointer === '(django)' || item.pointer === '(server)') {
					console.log(`      ${item.pointer} ${item.actual}`);
					continue;
				}
				const masked = isSecret(item.pointer.split('/').pop());
				console.log(
					`      ${item.pointer}: django ${masked ? '"<masked>"' : shown(item.expected)}, server ${masked ? '"<masked>"' : shown(item.actual)}`,
				);
				for (const line of surplus(item.pointer, answers)) console.log(`        ${line}`);
			}
			if (differences.length > 20) console.log(`      … and ${differences.length - 20} more differences`);
		}
	};
	for (const key of keys) {
		const outcomes = results.get(key);
		const equalCases = outcomes.filter(outcome => !outcome.differences.length).length;
		const broken = outcomes.filter(outcome => outcome.referenceFailed);
		referenceFailures += broken.length;
		if (!outcomes.length) {
			// Only with --only: none of the route's cases ran.
			counts.skipped += 1;
		} else if (allowlist.dropped.has(key)) {
			counts.dropped += 1;
			console.log(`dropped         ${key} (${allowlist.dropped.get(key)})`);
		} else if (ported.has(key)) {
			const equal = equalCases === outcomes.length;
			counts[equal ? 'equal' : 'different'] += 1;
			console.log(`${equal ? 'equal          ' : 'DIFFERENT      '} ${key} (${equalCases}/${outcomes.length} cases equal)`);
			if (!equal) printDifferences(outcomes);
		} else {
			counts.notPorted += 1;
			const allEqual = equalCases === outcomes.length;
			if (allEqual) counts.notPortedEqual += 1;
			console.log(`not yet ported  ${key} (${equalCases}/${outcomes.length} cases equal${allEqual ? ', can be listed as ported' : ''})`);
			if (args.verbose) printDifferences(outcomes);
		}
		if (broken.length) {
			console.log('    django failed to answer:');
			printDifferences(broken);
		}
	}
	console.log(
		`parity: ${ported.size} of ${keys.length} contract routes ported (${counts.equal} equal, ${counts.different} different); ` +
			`${counts.notPorted} not yet ported (${counts.notPortedEqual} already equal); ${counts.dropped} routes dropped by ${allowlist.droppingEntries} allowlist entries` +
			(counts.skipped ? `; ${counts.skipped} skipped by --only` : ''),
	);
	if (referenceFailures) console.error(`parity: django failed to answer ${referenceFailures} cases; the comparison is not valid`);
	if (counts.different || referenceFailures) process.exitCode = 1;
}

await main();
