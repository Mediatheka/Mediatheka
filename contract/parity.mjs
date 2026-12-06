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
import { brief, checkCoverage, compare, createClient, loadCaseFiles, loadRoutes, root, routeKeys } from './lib.mjs';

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
	if (!entries) return { problems: ['allowlist: expected an "entries" array'], dropped: new Map(), ignores: () => [] };
	const dropped = new Map();
	const ignoreRules = [];
	entries.forEach((entry, index) => {
		const name = `allowlist entry ${index + 1} (${entry?.match ?? 'no match'})`;
		const match = typeof entry?.match === 'string' ? matcher(entry.match) : null;
		if (!match) return problems.push(`${name}: "match" must be "METHOD /path" with an optional trailing *`);
		if (typeof entry.reason !== 'string' || !entry.reason.trim()) problems.push(`${name}: needs a reason`);
		if (typeof entry.decision !== 'string' || !entry.decision.trim()) problems.push(`${name}: needs the decision that justifies it`);
		const hasIgnore = entry.ignore !== undefined;
		if ((entry.dropped === true) === hasIgnore) return problems.push(`${name}: set either "dropped": true or "ignore"`);
		const matched = keys.filter(match);
		if (!matched.length) problems.push(`${name}: matches no contract route`);
		if (entry.dropped) for (const key of matched) dropped.set(key, entry.reason);
		else if (!Array.isArray(entry.ignore) || !entry.ignore.length || !entry.ignore.every(p => typeof p === 'string' && VIEW_POINTER.test(p))) {
			problems.push(`${name}: "ignore" must list pointers into /status, /headers, /json or /bodySha256`);
		} else ignoreRules.push({ match, pointers: entry.ignore });
	});
	const ignores = key => ignoreRules.filter(rule => rule.match(key)).flatMap(rule => rule.pointers);
	return { problems, dropped, ignores };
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
			else differences = compare(reference.observed, candidate.observed, [...(testCase.ignore ?? []), ...allowlist.ignores(key)]);
			results.get(key).push({ testCase, referenceFailed: Boolean(reference.error), differences });
		}
	}

	const counts = { equal: 0, different: 0, notPorted: 0, notPortedEqual: 0, dropped: 0, skipped: 0 };
	let referenceFailures = 0;
	const printDifferences = outcomes => {
		for (const { testCase, differences } of outcomes) {
			if (!differences.length) continue;
			console.log(`    ${testCase.id} (${testCase.method} ${testCase.path} as ${testCase.as})`);
			for (const item of differences.slice(0, 20)) {
				if (item.pointer === '(django)' || item.pointer === '(server)') console.log(`      ${item.pointer} ${item.actual}`);
				else console.log(`      ${item.pointer}: django ${brief(item.expected)}, server ${brief(item.actual)}`);
			}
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
			`${counts.notPorted} not yet ported (${counts.notPortedEqual} already equal); ${counts.dropped} dropped by the allowlist` +
			(counts.skipped ? `; ${counts.skipped} skipped by --only` : ''),
	);
	if (referenceFailures) console.error(`parity: django failed to answer ${referenceFailures} cases; the comparison is not valid`);
	if (counts.different || referenceFailures) process.exitCode = 1;
}

await main();
