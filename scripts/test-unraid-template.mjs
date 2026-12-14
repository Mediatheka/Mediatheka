import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// The Unraid template must name exactly the variables the server parses. The set is read from env.ts itself, so a
// variable added there fails this check until the template describes it. Only the folders and the Web UI port show;
// media, cache and the port are required, audiobooks is optional (the archive runs without it); every variable is optional, under "Show more settings", because the web setup asks for
// what they would give. The setup's values have no default, so an untouched template runs the setup.

const ENV = 'server/src/shared/lib/env.ts';
const TEMPLATE = 'unraid/mediatheka.xml';

export function parsedVariables(source) {
	const start = source.indexOf('export function parseEnv(');
	const end = source.indexOf('\n}\n', start);
	assert(start >= 0 && end > start, `${ENV}: parseEnv not found`);
	const body = source.slice(start, end);
	// Any formatting TypeScript accepts: whitespace and line breaks around arguments, and every quote style. The quote
	// is capture group `quote` of the pattern, so the closing quote refers back to it.
	const literal = (quote) => String.raw`\s*(["'\`])([A-Z][A-Z0-9_]*)` + `\\${quote}\\s*`;
	const isLiteral = (text) => new RegExp(`^${literal(1)}$`).test(text);
	// Reads whose name is not a literal would hide variables from this derivation; only the known ones are allowed:
	// the helpers' own parameter, the rejection loops over removed and retired variables, and secret()'s _FILE variant.
	const dynamic = [...body.matchAll(/\bsource\s*\[\s*([^\]]*?)\s*\]/g)]
		.map((match) => match[1])
		.filter((index) => !isLiteral(index));
	for (const index of dynamic) {
		assert(['name', '`${name}_FILE`'].includes(index), `${ENV}: unrecognised environment read source[${index}]`);
	}
	assert(dynamic.includes('`${name}_FILE`'), `${ENV}: secret() no longer reads NAME_FILE, update this check`);
	// Fail closed: every other use of source (destructuring, spreading, optional chaining, passing it on) could read a
	// variable this derivation does not see. The parameter declaration and Object.keys feed only the rejection checks.
	const recognised = [
		/^source\s*\[/,
		/^source\s*\.\s*[A-Z][A-Z0-9_]*\b/,
		/^source\s*:\s*EnvSource\b/,
	];
	for (const match of body.matchAll(/\bsource\b/g)) {
		const rest = body.slice(match.index);
		const keys = /Object\.keys\(\s*$/.test(body.slice(0, match.index)) && /^source\s*\)/.test(rest);
		assert(keys || recognised.some((form) => form.test(rest)), `${ENV}: unrecognised use of source: ${rest.split('\n')[0]}`);
	}
	// Method calls such as Set.has are not helper calls.
	const helper = String.raw`(?<![.\w$])(text|flag|number|secret|has)\s*\(`;
	for (const [, name, argument] of body.matchAll(new RegExp(String.raw`${helper}\s*([^,)]*)`, 'g'))) {
		const plain = argument.trim();
		assert(plain === 'name' || isLiteral(plain), `${ENV}: unrecognised environment read ${name}(${plain})`);
	}
	// PATH, HOME and the locale only pass through to subprocesses; the image and the container runtime set them.
	const passthrough = new Set(
		[...body.matchAll(new RegExp(String.raw`\[${literal(1)},\s*source\s*\.\s*\2\b`, 'g'))].map((match) => match[2]),
	);
	const names = new Set();
	for (const [, kind, , name] of body.matchAll(new RegExp(String.raw`${helper}${literal(2)}[,)]`, 'g'))) {
		names.add(name);
		if (kind === 'secret') names.add(`${name}_FILE`);
	}
	const access = new RegExp(String.raw`\bsource\s*(?:\.\s*([A-Z][A-Z0-9_]*)\b|\[${literal(2)}\])`, 'g');
	for (const [, dotted, , quoted] of body.matchAll(access)) {
		const name = dotted ?? quoted;
		if (!passthrough.has(name)) names.add(name);
	}
	assert(names.size > 0, `${ENV}: no variables found`);
	return names;
}

// Python's expat parser is the well-formedness authority; Node has none built in and the check adds no dependency.
const READ_TEMPLATE = `
import json, sys, xml.etree.ElementTree as ET
try:
	root = ET.fromstring(sys.stdin.buffer.read())
except ET.ParseError as error:
	print(f"malformed XML: {error}", file=sys.stderr)
	sys.exit(1)
print(json.dumps({"root": root.tag, "version": root.get("version"), "elements": {child.tag: (child.text or "").strip() for child in root}, "configs": [dict(config.attrib, text=(config.text or "").strip()) for config in root.findall("Config")]}))
`;

function readTemplate(xml) {
	const result = spawnSync('python3', ['-I', '-c', READ_TEMPLATE], { input: xml, encoding: 'utf8' });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${TEMPLATE}: ${result.stderr.trim()}`);
	return JSON.parse(result.stdout);
}

// Variables Unraid sets on every container; the server reads them, the template leaves them alone.
const UNRAID_PASSES = new Set(['TZ']);

// What the setup screens ask for: an empty entry means "ask in setup".
const SETUP_VALUES = [
	'POSTGRES_HOST',
	'POSTGRES_PORT',
	'POSTGRES_DB',
	'POSTGRES_USER',
	'POSTGRES_PASSWORD',
	'POSTGRES_PASSWORD_FILE',
	'APP_USERNAME',
	'APP_PASSWORD',
	'APP_PASSWORD_FILE',
	'APP_HOST',
];

// Container folders and the folder mapping (or image folder) each names.
const FOLDERS = { APP_MEDIA_DIR: '/videos', APP_CACHE_DIR: '/cache', APP_AUDIOBOOKS_DIR: '/audiobooks', APP_APP_DIR: '/app' };

// Folders the server starts without: the feature they hold reports itself unavailable instead.
const OPTIONAL_FOLDERS = new Set(['/audiobooks']);

export function checkTemplate(xml, envSource) {
	const template = readTemplate(xml);
	assert.equal(template.elements.Name, 'mediatheka');
	assert.equal(template.elements.Repository, 'ghcr.io/mediatheka/mediatheka:latest');
	assert.equal(template.elements.Project, 'https://mediatheka.eu/');
	assert.equal(template.elements.TemplateURL, `https://raw.githubusercontent.com/Mediatheka/mediatheka/main/${TEMPLATE}`);
	assert.doesNotMatch(xml, /UNDECIDED|youtube[-_ ]?archivar/i);
	assert.match(
		template.elements.Overview.split('. ')[0],
		/PostgreSQL 18 server and its administrator login/,
		`${TEMPLATE}: the Overview must open with the PostgreSQL 18 requirement`,
	);
	const visible = template.configs.filter((config) => config.Display === 'always');
	assert.deepEqual(
		visible.map((config) => `${config.Type} ${config.Target}`).sort(),
		['Path /audiobooks', 'Path /cache', 'Path /videos', 'Port 8000'],
		`${TEMPLATE}: only the folders and the Web UI port show by default`,
	);
	for (const config of visible) {
		const required = OPTIONAL_FOLDERS.has(config.Target) ? 'false' : 'true';
		assert.equal(config.Required, required, `${TEMPLATE}: ${config.Target} must be ${required === 'true' ? 'required' : 'optional'}`);
		if (config.Type === 'Path') {
			// A folder path ends with a slash in the form, so it reads as a folder.
			assert.match(config.Default, /^\/mnt\/user\/.+\/$/, `${TEMPLATE}: ${config.Target} default must end with /`);
			assert.equal(config.text, config.Default, `${TEMPLATE}: ${config.Target} value must equal its default`);
			assert.equal(config.Mode, 'rw', `${TEMPLATE}: ${config.Target} must be writable`);
		}
	}
	const port = visible.find((config) => config.Type === 'Port');
	assert.equal(port?.Default, '8000', `${TEMPLATE}: the Web UI port defaults to 8000`);
	assert.equal(template.root, 'Container', `${TEMPLATE}: root element must be Container`);
	assert.equal(template.version, '2', `${TEMPLATE}: template version must be 2`);
	for (const element of ['Name', 'Repository', 'Overview', 'Category', 'WebUI', 'Icon', 'Support', 'Project']) {
		assert(template.elements[element], `${TEMPLATE}: <${element}> is empty`);
	}
	const variables = template.configs.filter((config) => config.Type === 'Variable');
	const targets = variables.map((config) => config.Target);
	const duplicates = targets.filter((target, index) => targets.indexOf(target) !== index);
	assert(duplicates.length === 0, `${TEMPLATE}: duplicate variables: ${duplicates.join(', ')}`);
	const expected = parsedVariables(envSource);
	// Unraid passes TZ to every container itself; an entry, even empty, would replace it.
	assert(!targets.includes('TZ'), `${TEMPLATE}: TZ must have no entry, Unraid passes it`);
	const missing = [...expected].filter((name) => !targets.includes(name) && !UNRAID_PASSES.has(name)).sort();
	const extra = targets.filter((name) => !expected.has(name)).sort();
	assert(missing.length === 0, `${TEMPLATE}: variables parsed by ${ENV} but missing: ${missing.join(', ')}`);
	assert(extra.length === 0, `${TEMPLATE}: variables ${ENV} does not parse: ${extra.join(', ')}`);
	for (const config of variables) {
		assert(config.Description?.trim(), `${TEMPLATE}: ${config.Target} has no description`);
		assert.equal(config.Required, 'false', `${TEMPLATE}: ${config.Target} must be optional`);
		assert.equal(config.Display, 'advanced', `${TEMPLATE}: ${config.Target} must be under Show more settings`);
		assert.match(
			config.Description,
			/^(Optional|Leave empty)\. /,
			`${TEMPLATE}: ${config.Target} must say it is optional`,
		);
		// The administrator login is typed in the setup screen only; Unraid would keep it in the saved template.
		assert.doesNotMatch(
			config.Target,
			/^(PG_ADMIN|POSTGRES_ADMIN|POSTGRES_SUPERUSER)/,
			`${TEMPLATE}: ${config.Target} would store the PostgreSQL administrator login`,
		);
		// Secrets stay hidden in the form and never ship a value.
		if (/(PASSWORD|SECRET)$/.test(config.Target)) {
			assert.equal(config.Mask, 'true', `${TEMPLATE}: ${config.Target} must be masked`);
			assert.equal(config.Default, '', `${TEMPLATE}: ${config.Target} must have no default`);
			assert.equal(config.text, '', `${TEMPLATE}: ${config.Target} must have no value`);
		}
		// Container folders read as folders in the form too; the server reads the trailing slash as the same folder.
		const folder = FOLDERS[config.Target];
		if (folder) {
			const mapping = template.configs.find((candidate) => candidate.Type === 'Path' && candidate.Target === folder);
			assert(folder === '/app' || mapping, `${TEMPLATE}: ${config.Target} names no folder mapping`);
			assert.equal(config.Default, `${folder}/`, `${TEMPLATE}: ${config.Target} default must be ${folder}/`);
			assert.equal(config.text, config.Default, `${TEMPLATE}: ${config.Target} value must equal its default`);
			assert(config.Description.includes(`Keep ${folder}/`), `${TEMPLATE}: ${config.Target} description must name ${folder}/`);
		}
		if (SETUP_VALUES.includes(config.Target)) {
			assert.equal(config.Default, '', `${TEMPLATE}: ${config.Target} must default to empty, so setup asks`);
			assert.equal(config.text, '', `${TEMPLATE}: ${config.Target} must have no value, so setup asks`);
		}
	}
	return expected;
}

const envSource = readFileSync(ENV, 'utf8');
const xml = readFileSync(TEMPLATE, 'utf8');
const expected = checkTemplate(xml, envSource);

// The check itself must reject the three ways the template drifts.
const rejects = (label, candidateXml, candidateEnv, pattern) => {
	assert.throws(() => checkTemplate(candidateXml, candidateEnv), pattern, label);
};
const start = /\n\t<Config Name="APP_START"[^\n]*\n/;
assert.match(xml, start);
rejects('missing variable', xml.replace(start, '\n'), envSource, /missing: APP_START$/);
rejects(
	'TZ entry',
	xml.replace('</Container>', '\t<Config Name="TZ" Target="TZ" Default="" Mode="" Description="Optional. x" Type="Variable" Display="advanced" Required="false" Mask="false"/>\n</Container>'),
	envSource,
	/TZ must have no entry/,
);
rejects(
	'extra variable',
	xml.replace('</Container>', '\t<Config Name="APP_EXTRA" Target="APP_EXTRA" Default="" Description="x" Type="Variable"/>\n</Container>'),
	envSource,
	/does not parse: APP_EXTRA$/,
);
rejects('variable added to env.ts', xml, envSource.replace('text("APP_START")', 'text("APP_START") || text("APP_NEW")'), /missing: APP_NEW$/);
rejects('variable on its own line', xml, envSource.replace('text("APP_START")', 'text("APP_START") || text(\n\t\t\t"APP_NEW",\n\t\t)'), /missing: APP_NEW$/);
rejects('single quotes', xml, envSource.replace('text("APP_START")', "text('APP_START') || flag( 'APP_NEW' )"), /missing: APP_NEW$/);
rejects('template literal', xml, envSource.replace('text("APP_START")', 'text(`APP_START`) || number(`APP_NEW`, "1")'), /missing: APP_NEW$/);
rejects('spaced source read', xml, envSource.replace('text("APP_START")', 'text("APP_START") || source [ "APP_NEW" ] || source\n\t\t\t.APP_OTHER'), /missing: APP_NEW, APP_OTHER$/);
rejects('destructured read', xml, envSource.replace('const text = ', 'const { APP_NEW } = source;\n\tconst text = '), /unrecognised use of source: source;$/);
rejects('secret value', xml.replace(/(Target="APP_PASSWORD"[^\n]*Mask="true">)(<\/Config>)/, '$1example$2'), envSource, /APP_PASSWORD must have no value/);
rejects('computed helper argument', xml, envSource.replace('text("APP_START")', 'text(prefix + "START")'), /unrecognised environment read text\(prefix \+ "START"\)/);
rejects('secret added to env.ts', xml, envSource.replace('text("APP_START")', 'text("APP_START") || secret("APP_TOKEN", false)'), /missing: APP_TOKEN, APP_TOKEN_FILE$/);
rejects('malformed XML', xml.replace('</Container>', '</Config>'), envSource, /malformed XML/);
rejects('truncated XML', xml.slice(0, xml.length / 2), envSource, /malformed XML/);
rejects('unmasked secret', xml.replace(/(Target="APP_PASSWORD"[^\n]*)Mask="true"/, '$1Mask="false"'), envSource, /APP_PASSWORD must be masked/);
rejects('secret default', xml.replace('Target="POSTGRES_PASSWORD" Default=""', 'Target="POSTGRES_PASSWORD" Default="example"'), envSource, /POSTGRES_PASSWORD must have no default/);
rejects('unknown dynamic read', xml, envSource.replace('text("APP_START")', 'source[key]'), /unrecognised environment read/);
const entry = (name) => new RegExp(`(<Config Name="${name}"[^\n]*)`);
rejects('required variable', xml.replace(entry('APP_PORT'), (line) => line.replace('Required="false"', 'Required="true"')), envSource, /APP_PORT must be optional/);
rejects('visible variable', xml.replace(entry('APP_HOST'), (line) => line.replace('Display="advanced"', 'Display="always"')), envSource, /only the folders and the Web UI port/);
rejects('setup value with a default', xml.replace(entry('POSTGRES_USER'), (line) => line.replace('Default=""', 'Default="app"')), envSource, /POSTGRES_USER must default to empty/);
rejects('folder without a slash', xml.replaceAll('/mnt/user/mediatheka/media/', '/mnt/user/mediatheka/media'), envSource, /\/videos default must end with \//);
for (const [name, path] of Object.entries(FOLDERS)) {
	rejects(`${name} without a slash`, xml.replace(entry(name), (line) => line.replaceAll(`${path}/`, path)), envSource, new RegExp(`${name} default must be ${path}/`));
	rejects(`${name} value without a slash`, xml.replace(entry(name), (line) => line.replace(`>${path}/<`, `>${path}<`)), envSource, new RegExp(`${name} value must equal its default`));
}
rejects('overview without the requirement', xml.replace('Requires a PostgreSQL 18 server and its administrator login', 'Requires a database'), envSource, /must open with the PostgreSQL 18 requirement/);
rejects('description without optional', xml.replace(entry('POSTGRES_DB'), (line) => line.replace('Description="Optional. ', 'Description="')), envSource, /POSTGRES_DB must say it is optional/);

console.log(`Unraid template checks passed (${expected.size} variables)`);
