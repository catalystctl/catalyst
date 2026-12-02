#!/usr/bin/env node
/**
 * Verify a production node_modules tree against pnpm-lock.yaml.
 *
 * This intentionally uses only Node built-ins: it runs in the Docker builder
 * (and in the final image) without adding a YAML parser dependency.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
	options: {
		lockfile: { type: 'string' },
		modules: { type: 'string' },
		manifest: { type: 'string' },
		importer: { type: 'string', default: 'catalyst-backend' },
	},
});

for (const required of ['lockfile', 'modules', 'manifest']) {
	if (!values[required]) {
		console.error(`Usage: node verify-locked-dependencies.mjs --lockfile <pnpm-lock.yaml> --modules <node_modules> --manifest <package.json> [--importer catalyst-backend]`);
		process.exit(2);
	}
}

const lockfile = path.resolve(values.lockfile);
const modulesDir = path.resolve(values.modules);
const manifestPath = path.resolve(values.manifest);
const importerName = values.importer;

function splitMapping(text) {
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char === "'") {
			if (quoted && text[i + 1] === "'") {
				i++;
				continue;
			}
			quoted = !quoted;
			continue;
		}
		if (!quoted && char === ':' && (i + 1 === text.length || text[i + 1] === ' ')) {
			return [text.slice(0, i), text.slice(i + 1).trim()];
		}
	}
	return null;
}

function parseScalar(raw) {
	const value = raw.trim();
	if (value.startsWith("'") && value.endsWith("'")) {
		return value.slice(1, -1).replace(/''/g, "'");
	}
	if (value.startsWith('"') && value.endsWith('"')) {
		return JSON.parse(value);
	}
	return value;
}

function mappingAt(line, indent) {
	const prefix = ' '.repeat(indent);
	if (!line.startsWith(prefix) || line[indent] === ' ' || line[indent] === '-') return null;
	const mapping = splitMapping(line.slice(indent));
	if (!mapping) return null;
	return { key: parseScalar(mapping[0]), value: mapping[1] };
}

function snapshotIdentity(key) {
	let separator;
	if (key.startsWith('@')) {
		const slash = key.indexOf('/');
		separator = slash === -1 ? -1 : key.indexOf('@', slash + 1);
	} else {
		separator = key.indexOf('@');
	}
	if (separator <= 0) return null;
	const name = key.slice(0, separator);
	const version = key.slice(separator + 1).split('(')[0];
	if (!name || !version) return null;
	return { name, version, id: `${name}@${version}` };
}

const lockLines = fs.readFileSync(lockfile, 'utf8').split(/\r?\n/);
const directDependencies = new Map();
const snapshots = new Map();
let section = null;
let currentImporter = null;
let importerSection = null;
let currentImporterDependency = null;
let currentSnapshot = null;
let snapshotSection = null;

for (const line of lockLines) {
	if (!line.trim() || line.trimStart().startsWith('#')) continue;

	if (!line.startsWith(' ')) {
		const topLevel = splitMapping(line);
		section = topLevel?.[1] === '' ? topLevel[0] : null;
		currentImporter = null;
		importerSection = null;
		currentSnapshot = null;
		snapshotSection = null;
		continue;
	}

	if (section === 'importers') {
		const importerEntry = mappingAt(line, 2);
		if (importerEntry) {
			currentImporter = importerEntry.key === importerName ? importerEntry.key : null;
			importerSection = null;
			currentImporterDependency = null;
			continue;
		}
		if (!currentImporter) continue;

		const importerChild = mappingAt(line, 4);
		if (importerChild) {
			importerSection = importerChild.key === 'dependencies' || importerChild.key === 'optionalDependencies'
				? importerChild.key
				: null;
			currentImporterDependency = null;
			continue;
		}
		if (!importerSection) continue;

		const dependencyEntry = mappingAt(line, 6);
		if (dependencyEntry) {
			currentImporterDependency = {
				name: dependencyEntry.key,
				optional: importerSection === 'optionalDependencies',
			};
			continue;
		}
		const versionEntry = mappingAt(line, 8);
		if (versionEntry?.key === 'version' && currentImporterDependency) {
			directDependencies.set(currentImporterDependency.name, {
				...currentImporterDependency,
				ref: parseScalar(versionEntry.value),
			});
		}
		continue;
	}

	if (section === 'snapshots') {
		const snapshotEntry = mappingAt(line, 2);
		if (snapshotEntry) {
			currentSnapshot = {
				key: snapshotEntry.key,
				dependencies: [],
				optionalDependencies: [],
				optional: false,
			};
			snapshots.set(currentSnapshot.key, currentSnapshot);
			snapshotSection = null;
			continue;
		}
		if (!currentSnapshot) continue;

		const snapshotChild = mappingAt(line, 4);
		if (snapshotChild) {
			snapshotSection = snapshotChild.key === 'dependencies' || snapshotChild.key === 'optionalDependencies'
				? snapshotChild.key
				: null;
			if (snapshotChild.key === 'optional' && snapshotChild.value === 'true') {
				currentSnapshot.optional = true;
			}
			continue;
		}
		if (!snapshotSection) continue;

		const dependencyEntry = mappingAt(line, 6);
		if (dependencyEntry) {
			currentSnapshot[snapshotSection].push({
				name: dependencyEntry.key,
				ref: parseScalar(dependencyEntry.value),
			});
		}
	}
}

if (directDependencies.size === 0) {
	console.error(`ERROR: no production dependencies found for importer "${importerName}" in ${lockfile}`);
	process.exit(1);
}

function resolveSnapshotKey(name, ref) {
	const withoutNpmPrefix = ref.startsWith('npm:') ? ref.slice(4) : ref;
	const candidates = [
		`${name}@${ref}`,
		`${name}@${withoutNpmPrefix}`,
		withoutNpmPrefix,
	];
	return candidates.find((candidate) => snapshots.has(candidate)) ?? null;
}

const expectedIdentities = new Map();
const requiredSnapshots = new Map();
const queue = [];
for (const dependency of directDependencies.values()) {
	queue.push({ ...dependency, required: !dependency.optional });
}

while (queue.length > 0) {
	const current = queue.shift();
	const key = resolveSnapshotKey(current.name, current.ref);
	if (!key) {
		if (current.required) {
			console.error(`ERROR: cannot resolve locked dependency ${current.name}@${current.ref}`);
			process.exit(1);
		}
		continue;
	}

	const snapshot = snapshots.get(key);
	const required = current.required && !snapshot.optional;
	const previousRequirement = requiredSnapshots.get(key);
	if (previousRequirement === true || previousRequirement === required) continue;
	requiredSnapshots.set(key, required);

	const identity = snapshotIdentity(key);
	if (!identity) {
		console.error(`ERROR: cannot parse lockfile snapshot key "${key}"`);
		process.exit(1);
	}
	expectedIdentities.set(identity.id, (expectedIdentities.get(identity.id) ?? false) || required);

	for (const dependency of snapshot.dependencies) {
		queue.push({ ...dependency, required });
	}
	for (const dependency of snapshot.optionalDependencies) {
		queue.push({ ...dependency, required: false });
	}
}

const installed = [];
const seenPackageDirs = new Set();

function addInstalledPackage(packageDir) {
	let realDir;
	try {
		realDir = fs.realpathSync(packageDir);
	} catch {
		return;
	}
	if (seenPackageDirs.has(realDir)) return;
	const packageJsonPath = path.join(realDir, 'package.json');
	if (!fs.existsSync(packageJsonPath)) return;
	let packageJson;
	try {
		packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
	} catch {
		return;
	}
	if (!packageJson.name || !packageJson.version) return;
	seenPackageDirs.add(realDir);
	installed.push({
		name: packageJson.name,
		version: packageJson.version,
		id: `${packageJson.name}@${packageJson.version}`,
		path: realDir,
	});
}

function scanNodeModules(nodeModulesDir) {
	let entries;
	try {
		entries = fs.readdirSync(nodeModulesDir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const entryPath = path.join(nodeModulesDir, entry.name);
		if (entry.name === '.pnpm') {
			if (entry.isDirectory()) scanVirtualStore(entryPath);
			continue;
		}
		if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isDirectory()) continue;
		if (entry.name.startsWith('@')) {
			let scopedEntries;
			try {
				scopedEntries = fs.readdirSync(entryPath, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const scopedEntry of scopedEntries) {
				if (scopedEntry.isSymbolicLink() || !scopedEntry.isDirectory()) continue;
				addInstalledPackage(path.join(entryPath, scopedEntry.name));
			}
			continue;
		}
		addInstalledPackage(entryPath);
	}
}

function scanVirtualStore(virtualStoreDir) {
	let entries;
	try {
		entries = fs.readdirSync(virtualStoreDir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
		scanNodeModules(path.join(virtualStoreDir, entry.name, 'node_modules'));
	}
}

scanNodeModules(modulesDir);

const installedIdentities = new Set(installed.map((pkg) => pkg.id));
const unexpected = installed.filter((pkg) => !expectedIdentities.has(pkg.id));
const missingRequired = [...expectedIdentities]
	.filter(([, required]) => required)
	.map(([id]) => id)
	.filter((id) => !installedIdentities.has(id));

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const manifestDependencies = {
	...manifest.dependencies,
	...manifest.optionalDependencies,
};
const directFailures = [];
const missingOptional = [];
let directChecked = 0;

for (const [name, specifier] of Object.entries(manifestDependencies)) {
	const locked = directDependencies.get(name);
	if (!locked) {
		directFailures.push(`${name}: present in ${manifestPath} but missing from the ${importerName} lockfile importer`);
		continue;
	}
	const key = resolveSnapshotKey(name, locked.ref);
	if (!key) {
		directFailures.push(`${name}: lockfile version "${locked.ref}" has no matching snapshot`);
		continue;
	}
	const expected = snapshotIdentity(key);
	const packageJsonPath = path.join(modulesDir, ...name.split('/'), 'package.json');
	if (!fs.existsSync(packageJsonPath)) {
		if (locked.optional) {
			missingOptional.push(name);
			continue;
		}
		directFailures.push(`${name}: missing from ${modulesDir}`);
		continue;
	}
	const actual = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
	if (actual.name !== expected.name || actual.version !== expected.version) {
		directFailures.push(
			`${name}: expected ${expected.name}@${expected.version} (specifier ${specifier}), found ${actual.name}@${actual.version}`,
		);
		continue;
	}
	directChecked++;
}

if (unexpected.length > 0 || missingRequired.length > 0 || directFailures.length > 0) {
	console.error('ERROR: production dependency tree does not match the frozen lockfile.');
	for (const failure of directFailures) console.error(`  ${failure}`);
	for (const pkg of unexpected.slice(0, 30)) {
		console.error(`  unexpected package not in the locked production graph: ${pkg.id} (${pkg.path})`);
	}
	if (unexpected.length > 30) console.error(`  ... and ${unexpected.length - 30} more unexpected packages`);
	for (const id of missingRequired.slice(0, 30)) {
		console.error(`  required locked package missing from the production tree: ${id}`);
	}
	if (missingRequired.length > 30) console.error(`  ... and ${missingRequired.length - 30} more missing packages`);
	process.exit(1);
}

const uniqueInstalled = new Set(installed.map((pkg) => pkg.id)).size;
console.log(
	`Locked production dependencies verified: ${directChecked} direct, ${uniqueInstalled} unique packages ` +
	`(${installed.length} installed instances) against ${path.basename(lockfile)}.`,
);
if (missingOptional.length > 0) {
	console.log(`Optional dependencies not installed on this platform: ${missingOptional.join(', ')}`);
}
if (process.env.VERIFY_LOCKED_DEPS_VERBOSE === '1') {
	for (const pkg of [...installed].sort((a, b) => a.id.localeCompare(b.id))) {
		console.log(`  ${pkg.id}`);
	}
}
