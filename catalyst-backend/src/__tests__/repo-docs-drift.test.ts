/**
 * Regression tests for documentation drift (audit: README stats, tests/README,
 * AGENTS.md references and the mailer note).
 *
 * These recompute the numbers and line references the docs quote, so a stale
 * claim fails the suite instead of shipping.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const REPO_ROOT = path.resolve(process.cwd(), '..');
const read = (...parts: string[]) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');

function walk(dir: string, predicate: (full: string, name: string) => boolean, out: string[] = []): string[] {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name === '.git') continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(full, predicate, out);
		else if (predicate(full, entry.name)) out.push(full);
	}
	return out;
}

describe('README statistics', () => {
	const readme = read('README.md');

	it('quotes the current version in the quick start', () => {
		const pkg = JSON.parse(read('package.json')) as { version: string };
		expect(readme).toContain(`VERSION=v${pkg.version}`);
	});

	it('matches the permissions catalog', () => {
		const catalog = read('catalyst-backend', 'src', 'lib', 'permissions-catalog.ts');
		const start = catalog.indexOf('export const PERMISSION_CATEGORIES');
		const end = catalog.indexOf('export const ALL_PERMISSIONS');
		const values = [...catalog.slice(start, end).matchAll(/value:\s*['"]([^'"]+)['"]/g)]
			.map((match) => match[1])
			.filter((value) => value !== '*');
		expect(readme).toContain(`RBAC with ${values.length} granular permissions`);
	});

	it('matches the OpenAPI operation count and route file count', () => {
		const spec = JSON.parse(read('api', 'openapi.json')) as {
			paths: Record<string, Record<string, unknown>>;
		};
		let operations = 0;
		for (const item of Object.values(spec.paths)) {
			for (const method of ['get', 'post', 'put', 'patch', 'delete', 'options', 'head']) {
				if (method in item) operations++;
			}
		}
		const routeFiles = walk(
			path.join(REPO_ROOT, 'catalyst-backend', 'src', 'routes'),
			(_full, name) => name.endsWith('.ts'),
		).length;
		expect(readme).toContain(`${operations} REST operations`);
		expect(readme).toContain(`${operations} operations across ${routeFiles} route files`);
	});

	it('matches the frontend page component count', () => {
		const pages = walk(
			path.join(REPO_ROOT, 'catalyst-frontend', 'src', 'pages'),
			(_full, name) => name.endsWith('.tsx'),
		).length;
		expect(readme).toContain(`${pages} page components`);
	});

	it('matches the Vitest, Playwright and bash suite counts', () => {
		const backendTests = walk(
			path.join(REPO_ROOT, 'catalyst-backend', 'src'),
			(_full, name) => name.endsWith('.test.ts'),
		).length;
		const frontendTests = walk(
			path.join(REPO_ROOT, 'catalyst-frontend', 'src'),
			(_full, name) => name.endsWith('.test.ts') || name.endsWith('.test.tsx'),
		).length;
		const playwrightSpecs = walk(
			path.join(REPO_ROOT, 'catalyst-frontend'),
			(_full, name) => name.endsWith('.spec.ts'),
		).length;
		const bashSuites = fs
			.readdirSync(path.join(REPO_ROOT, 'tests'))
			.filter((name) => /^\d+.*\.test\.sh$/.test(name)).length;

		expect(readme).toContain(
			`${backendTests} backend and ${frontendTests} frontend Vitest files, ${playwrightSpecs} Playwright E2E specs, ${bashSuites} bash E2E suites`,
		);
	});
});

describe('tests/README.md suite inventory', () => {
	const testsReadme = read('tests', 'README.md');
	const suiteFiles = fs
		.readdirSync(path.join(REPO_ROOT, 'tests'))
		.filter((name) => /^\d+-.*\.test\.sh$/.test(name))
		.sort();
	const suiteNumbers = suiteFiles.map((name) => Number(name.split('-')[0]));
	const maxSuite = Math.max(...suiteNumbers);

	it('documents the full newer-suite range', () => {
		expect(testsReadme).toContain(`(\`15\`–\`${maxSuite}\`)`);
	});

	it('lists every bash suite file in its table', () => {
		const missing = suiteFiles.filter((name) => !testsReadme.includes(`\`${name}\``));
		expect(missing).toEqual([]);
	});
});

describe('AGENTS.md references', () => {
	const agents = read('AGENTS.md');

	it('cites the real egg-discovery matcher lines', () => {
		const defaultsRef = agents.match(/template-defaults\.ts:(\d+)/);
		expect(defaultsRef, 'AGENTS.md must cite template-defaults.ts:<line>').toBeTruthy();
		const defaultsLines = read('catalyst-backend', 'src', 'lib', 'template-defaults.ts').split('\n');
		const defaultsLine = defaultsLines[Number(defaultsRef![1]) - 1] ?? '';
		expect(defaultsLine).toContain('EGG_PATH_RE');

		const templatesRef = agents.match(/routes\/templates\.ts:(\d+)/);
		expect(templatesRef).toBeTruthy();
		const templatesLines = read('catalyst-backend', 'src', 'routes', 'templates.ts').split('\n');
		const templatesLine = templatesLines[Number(templatesRef![1]) - 1] ?? '';
		expect(templatesLine).toContain('isEggPath');
	});

	it('documents the current startup-variable conversion rule', () => {
		expect(agents).toContain('only when the name is declared');
		expect(agents).toContain('UNRESOLVED_PLACEHOLDER');
		expect(agents).toContain('VAR=$?');
		expect(agents).not.toContain('never *reference* an upper-case shell var');
	});

	it('does not carry the stale mailer base64-logo warning', () => {
		expect(agents).not.toContain('2 MB base64 logo');
		const mailer = read('catalyst-backend', 'src', 'services', 'mailer.ts');
		const longest = Math.max(...mailer.split('\n').map((line) => line.length));
		expect(longest).toBeLessThan(1000);
	});
});

describe('host-update README', () => {
	it('describes the truncated update log accurately', () => {
		const readme = read('catalyst-docker', 'host-update', 'README.md');
		const script = read('catalyst-docker', 'host-update', 'catalyst-update-service.sh');
		expect(script).toContain(': > "$logger_file"');
		expect(readme).toContain('truncated at the start');
		expect(readme).not.toContain('appended to `/var/lib/catalyst-update/update.log`');
	});
});
