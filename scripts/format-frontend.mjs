import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const frontend = new URL('../frontend/', import.meta.url);
try {
	const expected = JSON.parse(readFileSync(new URL('package.json', frontend))).devDependencies.prettier;
	const installed = JSON.parse(readFileSync(new URL('node_modules/prettier/package.json', frontend)));
	if (installed.version !== expected) throw new Error('Prettier version mismatch');
	readFileSync(new URL('node_modules/prettier/bin/prettier.cjs', frontend));
} catch {
	console.error('Pinned frontend Prettier unavailable. Run: npm ci --prefix frontend');
	process.exit(1);
}
const result = spawnSync(process.execPath, [fileURLToPath(new URL('node_modules/prettier/bin/prettier.cjs', frontend)), '--write', '.'], {
	cwd: frontend,
	stdio: 'inherit',
});
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
