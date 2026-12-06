#!/usr/bin/env node
// Replays the recorded HTTP contract against a running backend.
// Usage: node contract/run.mjs --base-url http://localhost:8000 [--record] [--learn] [--only <case-id-prefix>]
// The backend must run on a freshly seeded database (contract/seed); cases
// run in file order and later cases rely on the state earlier ones left.
import { writeFileSync } from 'node:fs';
import { brief, checkCoverage, compare, createClient, loadCaseFiles, loadRoutes, syncStatuses } from './lib.mjs';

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
	return args;
}

function serialize(cases) {
	return `${JSON.stringify(cases, null, '\t')}\n`;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const client = createClient(args.baseUrl);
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
				observed = await client.execute(testCase);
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
			const differences = compare(testCase.expect, observed, testCase.ignore);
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
	console.log(`${mode} ${total} cases against ${client.baseUrl}: ${failures} failed`);
	if (failures) process.exitCode = 1;
}

await main();
