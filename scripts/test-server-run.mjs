// Supervision of docker_assets/server-run.sh with stub bun and node executables.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('docker_assets/server-run.sh');
const SERVICES = ['worker', 'web'];

const bash = process.env.TEST_BASH ?? 'bash';
const version = spawnSync(bash, ['-c', 'printf "%s.%s" "${BASH_VERSINFO[0]}" "${BASH_VERSINFO[1]}"'], { encoding: 'utf8' }).stdout;
const [major, minor] = version.split('.').map(Number);
// wait -n needs Bash 4.3; the image's Debian Bash is 5.2. macOS /bin/bash 3.2 cannot run the script.
assert(major > 4 || (major === 4 && minor >= 3), `server-run.sh needs Bash >= 4.3, ${bash} is ${version}; set TEST_BASH`);

// One stub for both executables. It records its role and environment, then waits for its release.
const stub = (state) => `#!${process.execPath}
const fs = require('node:fs');
const state = ${JSON.stringify(state)};
const args = process.argv.slice(2).join(' ');
const service = args === 'src/index.ts setup' ? 'setup'
	: args === 'src/index.ts migrate' ? 'migrate'
	: args === 'src/index.ts worker' ? 'worker'
	: args === 'src/index.ts web' ? 'web'
	: 'unknown';
const before = fs.readdirSync(state).filter((name) => name.endsWith('.env.json')).map((name) => name.slice(0, -9)).sort();
fs.writeFileSync(\`\${state}/\${service}.env.json\`, JSON.stringify({ cwd: process.cwd(), env: process.env, started: SERVICES_STARTED(), before }));
function SERVICES_STARTED() { return ['worker', 'web'].filter((name) => fs.existsSync(\`\${state}/\${name}.pid\`)); }
if (service === 'unknown') process.exit(90);
if (service === 'setup') process.exit(Number(fs.readFileSync(\`\${state}/setup-exit\`, 'utf8')));
if (service === 'migrate') process.exit(Number(fs.readFileSync(\`\${state}/migrate-exit\`, 'utf8')));
fs.writeFileSync(\`\${state}/\${service}.pid\`, String(process.pid));
setInterval(() => {
	const release = \`\${state}/release-\${service}\`;
	if (fs.existsSync(release)) process.exit(Number(fs.readFileSync(release, 'utf8')));
}, 10);
`;

function sleep(ms) {
	return new Promise((done) => setTimeout(done, ms));
}

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function until(check, what, ms = 10_000) {
	const deadline = Date.now() + ms;
	while (!check()) {
		assert(Date.now() < deadline, what);
		await sleep(10);
	}
}

// Runs the script from a copy beside a server/ directory, like /app/run.sh beside /app/server in the image.
async function run({ setupExit = 0, migrateExit = 0, act }) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'server-run-')));
	const state = join(root, 'state');
	const bin = join(root, 'bin');
	for (const dir of [state, bin, join(root, 'app', 'server')]) mkdirSync(dir, { recursive: true });
	copyFileSync(SCRIPT, join(root, 'app', 'run.sh'));
	writeFileSync(join(state, 'setup-exit'), String(setupExit));
	writeFileSync(join(state, 'migrate-exit'), String(migrateExit));
	for (const name of ['bun', 'node']) {
		writeFileSync(join(bin, name), stub(state));
		chmodSync(join(bin, name), 0o755);
	}
	const child = spawn(bash, [join(root, 'app', 'run.sh')], {
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			HOME: '/tmp',
			POSTGRES_PASSWORD: 'database-secret',
		},
		detached: true,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let output = '';
	child.stdout.on('data', (chunk) => (output += chunk));
	child.stderr.on('data', (chunk) => (output += chunk));
	const exited = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })));
	const pids = () => SERVICES.map((name) => Number(readFileSync(join(state, `${name}.pid`), 'utf8')));
	const record = (name) => JSON.parse(readFileSync(join(state, `${name}.env.json`), 'utf8'));
	try {
		return await act({ state, child, exited, pids, record, output: () => output, root });
	} finally {
		try {
			process.kill(-child.pid, 'SIGKILL');
		} catch {}
		rmSync(root, { recursive: true, force: true });
	}
}

async function started(context) {
	await until(() => SERVICES.every((name) => existsSync(join(context.state, `${name}.pid`))), 'services did not start');
}

const results = [];

// Any service exiting, cleanly or not, stops its peers and fails the container.
for (const service of SERVICES) {
	for (const exitCode of [0, 7]) {
		await run({
			act: async (context) => {
				await started(context);
				const pids = context.pids();
				writeFileSync(join(context.state, `release-${service}`), String(exitCode));
				const { code } = await Promise.race([context.exited, sleep(10_000).then(() => ({ code: 'timeout' }))]);
				assert.equal(code, exitCode || 1, `${service} exit ${exitCode}: ${context.output()}`);
				for (const pid of pids) await until(() => !alive(pid), `${service} exit ${exitCode} left ${pid} running`, 5_000);
				results.push(`${service} exit ${exitCode} -> container ${code}`);
			},
		});
	}
}

await run({
	act: async (context) => {
		await started(context);
		const setup = context.record('setup');
		const migrate = context.record('migrate');
		// Setup first, alone; then migrate; the services only after both.
		assert.deepEqual(setup.before, []);
		assert.equal(setup.cwd, join(context.root, 'app', 'server'));
		assert.deepEqual(migrate.before, ['setup']);
		assert.deepEqual(migrate.started, []);
		assert.equal(migrate.cwd, join(context.root, 'app', 'server'));
		assert.equal(context.record('web').env.POSTGRES_PASSWORD, 'database-secret');
		const worker = context.record('worker');
		assert.equal(worker.env.POSTGRES_PASSWORD, 'database-secret');
		results.push('startup order and database configuration');
	},
});

// A failed setup stops the container before the startup step and any service start.
await run({
	setupExit: 4,
	act: async (context) => {
		const { code } = await context.exited;
		assert.equal(code, 4);
		for (const name of ['migrate', ...SERVICES]) assert(!existsSync(join(context.state, `${name}.env.json`)), `${name} started`);
		results.push('failed setup -> container 4, nothing else started');
	},
});

// A failed startup step stops the container before any service starts.
await run({
	migrateExit: 3,
	act: async (context) => {
		const { code } = await context.exited;
		assert.equal(code, 3);
		for (const name of SERVICES) assert(!existsSync(join(context.state, `${name}.env.json`)), `${name} started`);
		results.push('failed migrate -> container 3, nothing started');
	},
});

// docker stop: TERM stops every service and the container.
await run({
	act: async (context) => {
		await started(context);
		const pids = context.pids();
		process.kill(context.child.pid, 'SIGTERM');
		const { code } = await context.exited;
		assert.notEqual(code, 0);
		for (const pid of pids) await until(() => !alive(pid), `TERM left ${pid} running`, 5_000);
		results.push(`TERM -> container ${code}, services stopped`);
	},
});

console.log(results.join('\n'));
console.log('server-run.sh supervision checks passed');
