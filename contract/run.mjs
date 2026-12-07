#!/usr/bin/env node
// Replays the recorded HTTP contract against a running server and fails on any difference that
// allowlist.json does not accept. The expectations are Django's recorded answers.
// Usage: node contract/run.mjs --base-url <url> [--allowlist <file>] [--only <case-id-prefix>]... [--record] [--learn]
// The server must run on a fresh copy of contract/seed/django.sql (contract/replay.sh prepares one);
// cases run in file order and later cases rely on the state earlier ones left.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	checkCoverage,
	compare,
	createClient,
	isSecret,
	loadAllowlist,
	loadCaseFiles,
	loadRoutes,
	root,
	routeKeys,
	shown,
	syncStatuses,
	withUnordered,
} from './lib.mjs';

function parseArgs(argv) {
	const args = {
		baseUrl: process.env.CONTRACT_BASE_URL,
		allowlist: join(root, 'allowlist.json'),
		record: false,
		learn: false,
		only: [],
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--base-url') args.baseUrl = argv[++i];
		else if (arg === '--allowlist') args.allowlist = argv[++i];
		else if (arg === '--record') args.record = true;
		else if (arg === '--learn') args.learn = true;
		else if (arg === '--only') args.only.push(argv[++i]);
		else throw new Error(`unknown argument ${arg}`);
	}
	if (!args.baseUrl) throw new Error('pass --base-url or set CONTRACT_BASE_URL');
	return args;
}

function serialize(cases) {
	return `${JSON.stringify(cases, null, '\t')}\n`;
}

function printDifferences(testCase, differences) {
	console.error(`FAIL ${testCase.id} (${testCase.method} ${testCase.path} as ${testCase.as})`);
	for (const item of differences.slice(0, 20)) {
		if (item.pointer === '(request)') {
			console.error(`  ${item.actual}`);
			continue;
		}
		const masked = isSecret(item.pointer.split('/').pop());
		console.error(`  ${item.pointer}: expected ${masked ? '"<masked>"' : shown(item.expected)}, got ${masked ? '"<masked>"' : shown(item.actual)}`);
	}
	if (differences.length > 20) console.error(`  … and ${differences.length - 20} more differences`);
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const client = createClient(args.baseUrl);
	const files = loadCaseFiles();
	const routes = loadRoutes();
	const keys = routeKeys(routes);
	const allowlist = loadAllowlist(JSON.parse(readFileSync(args.allowlist, 'utf8')), keys);
	const problems = [...checkCoverage(routes, files), ...allowlist.problems];
	if (!args.record && !args.learn && !args.only.length) problems.push(...syncStatuses(routes, files, false));
	if (problems.length) {
		for (const problem of problems) console.error(`invalid: ${problem}`);
		process.exitCode = 1;
		return;
	}
	const replayed = new Set();
	let failures = 0;
	let total = 0;
	for (const { file, cases } of files) {
		let changed = false;
		for (const testCase of cases) {
			if (args.only.length && !args.only.some(prefix => testCase.id.startsWith(prefix))) continue;
			const key = `${testCase.method} ${testCase.route}`;
			// Dropped routes keep their recorded Django answers as history; nothing replays them.
			if (allowlist.dropped.has(key)) continue;
			total += 1;
			replayed.add(key);
			let observed;
			try {
				observed = await client.execute(testCase);
			} catch (error) {
				failures += 1;
				printDifferences(testCase, [{ pointer: '(request)', actual: error.message }]);
				continue;
			}
			if (args.record) {
				const { bodyBytes, ...rest } = observed;
				testCase.expect = bodyBytes === undefined ? rest : { ...rest, bodyBytes };
				changed = true;
				continue;
			}
			const unordered = allowlist.unordered(key);
			const differences = compare(
				withUnordered(testCase.expect, unordered),
				withUnordered(observed, unordered),
				[...(testCase.ignore ?? []), ...allowlist.ignores(key)],
			);
			if (args.learn && differences.length) {
				testCase.ignore = [...new Set([...(testCase.ignore ?? []), ...differences.map(item => item.pointer)])].sort();
				changed = true;
				console.log(`LEARN ${testCase.id}: ${differences.map(item => item.pointer).join(', ')}`);
				continue;
			}
			if (differences.length) {
				failures += 1;
				printDifferences(testCase, differences);
			}
		}
		if (changed) writeFileSync(file, serialize(cases));
	}
	if (args.record && !args.only.length) syncStatuses(routes, files, true);
	const mode = args.record ? 'recorded' : args.learn ? 'learned' : 'replayed';
	console.log(
		`${mode} ${total} cases on ${replayed.size} of ${keys.length} contract routes against ${client.baseUrl}: ${failures} failed; ` +
			`${allowlist.dropped.size} routes dropped by ${allowlist.droppingEntries} allowlist entries`,
	);
	if (failures) process.exitCode = 1;
}

await main();
