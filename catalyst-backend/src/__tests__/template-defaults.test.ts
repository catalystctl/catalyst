import { describe, expect, it } from 'vitest';
import {
	CATALYST_TEMPLATES_REPO,
	DEFAULT_EGGS_REPO,
	discoverCatalystDefaults,
	isEggPath,
	parseDefaultsManifest,
	reposFor,
	resolveDefaultEntries,
} from '../lib/template-defaults.js';
import { summarizeImport, type TemplateImportOutcome } from '../lib/template-import.js';

// "Current Defaults" (issue #451): one import for the set of templates the
// panel recommends. Catalyst-maintained entries come from the templates
// repository; an entry it does not maintain points at a specific upstream
// Pterodactyl egg, and the import reports which source each entry used.

const tree = [
	'README.md',
	'CONTRIBUTING.md',
	'games/survival/enshrouded/egg-enshrouded-catalyst.json',
	'games/survival/enshrouded/README.md',
	'games/sandbox/fabric/egg-fabric.json',
	'games/sandbox/fabric/README.md',
	'web-servers/fastdl/egg-fastdl-caddy.json',
	'games/sandbox/fabric/notes.md',
];

describe('isEggPath', () => {
	it.each([
		'games/sandbox/fabric/egg-fabric.json',
		'games/survival/enshrouded/egg-enshrouded-catalyst.json',
		'minecraft/egg_paper.json',
		'egg-vanilla.json',
	])('accepts %s', (path) => {
		expect(isEggPath(path)).toBe(true);
	});

	it.each(['README.md', 'games/sandbox/fabric/notes.md', 'templates.json', 'eggs/paper.json'])(
		'rejects %s',
		(path) => {
			expect(isEggPath(path)).toBe(false);
		},
	);
});

describe('discoverCatalystDefaults', () => {
	it('lists every Catalyst-maintained egg in a stable order', () => {
		const entries = discoverCatalystDefaults(tree);
		expect(entries.map((e) => e.path)).toEqual([
			'games/sandbox/fabric/egg-fabric.json',
			'games/survival/enshrouded/egg-enshrouded-catalyst.json',
			'web-servers/fastdl/egg-fastdl-caddy.json',
		]);
		expect(entries.every((e) => e.source === 'catalyst')).toBe(true);
		expect(entries.every((e) => e.repo === CATALYST_TEMPLATES_REPO)).toBe(true);
	});

	it('returns nothing for a repository with no eggs', () => {
		expect(discoverCatalystDefaults(['README.md'])).toEqual([]);
	});
});

describe('parseDefaultsManifest', () => {
	it('reads a Catalyst entry and an upstream Pterodactyl entry', () => {
		const entries = parseDefaultsManifest({
			version: 1,
			defaults: [
				{ source: 'catalyst', path: 'games/survival/enshrouded/egg-enshrouded-catalyst.json' },
				{ source: 'pterodactyl', path: 'games/sandbox/fabric/egg-fabric.json' },
			],
		});
		expect(entries).toEqual([
			{ source: 'catalyst', repo: CATALYST_TEMPLATES_REPO, path: 'games/survival/enshrouded/egg-enshrouded-catalyst.json' },
			{ source: 'pterodactyl', repo: DEFAULT_EGGS_REPO, path: 'games/sandbox/fabric/egg-fabric.json' },
		]);
	});

	it('drops entries it cannot use instead of failing the whole import', () => {
		const entries = parseDefaultsManifest({
			defaults: [
				null,
				'nope',
				{ source: 'catalyst' },
				{ source: 'unknown', path: 'games/a/egg-a.json' },
				{ source: 'catalyst', path: 'games/a/notes.md' },
				{ source: 'catalyst', path: 'games/a/egg-a.json' },
			],
		});
		expect(entries).toEqual([
			{ source: 'catalyst', repo: CATALYST_TEMPLATES_REPO, path: 'games/a/egg-a.json' },
		]);
	});

	it('returns nothing for a missing or malformed manifest', () => {
		expect(parseDefaultsManifest(null)).toEqual([]);
		expect(parseDefaultsManifest({})).toEqual([]);
		expect(parseDefaultsManifest({ defaults: 'all' })).toEqual([]);
	});
});

describe('resolveDefaultEntries', () => {
	it('uses the manifest when the repository publishes one', () => {
		const entries = resolveDefaultEntries(
			{ defaults: [{ source: 'pterodactyl', path: 'minecraft/java/paper/egg-paper.json' }] },
			tree,
		);
		expect(entries).toEqual([
			{ source: 'pterodactyl', repo: DEFAULT_EGGS_REPO, path: 'minecraft/java/paper/egg-paper.json' },
		]);
	});

	it('falls back to the Catalyst-maintained set without a usable manifest', () => {
		expect(resolveDefaultEntries(null, tree)).toEqual(discoverCatalystDefaults(tree));
		expect(resolveDefaultEntries({ defaults: [] }, tree)).toEqual(discoverCatalystDefaults(tree));
	});

	it('lists the repositories it will fetch, once each', () => {
		const entries = parseDefaultsManifest({
			defaults: [
				{ source: 'catalyst', path: 'games/a/egg-a.json' },
				{ source: 'catalyst', path: 'games/b/egg-b.json' },
				{ source: 'pterodactyl', path: 'games/c/egg-c.json' },
			],
		});
		expect(reposFor(entries)).toEqual([CATALYST_TEMPLATES_REPO, DEFAULT_EGGS_REPO]);
	});
});

describe('summarizeImport', () => {
	it('reports per-entry name and source so the panel can show where each template came from', () => {
		const results: TemplateImportOutcome[] = [
			{ status: 'imported', name: 'Valheim (Catalyst)', template: {}, source: 'catalyst', path: 'games/survival/valheim/egg-valheim-catalyst.json' },
			{ status: 'imported', name: 'Fabric', template: {}, source: 'pterodactyl', path: 'games/sandbox/fabric/egg-fabric.json' },
			{ status: 'skipped', name: 'Paper', source: 'catalyst', path: 'games/minecraft/paper/egg-paper.json' },
			{
				status: 'failed',
				egg: 'games/x/egg-x.json',
				source: 'catalyst',
				path: 'games/x/egg-x.json',
				errors: [{ code: 'FETCH_FAILED', message: 'boom', field: '', severity: 'error' }],
			},
		];
		const summary = summarizeImport(results);
		expect(summary).toMatchObject({ total: 4, imported: 2, skipped: 1, failed: 1 });
		expect(summary.importedEntries).toEqual([
			{ name: 'Valheim (Catalyst)', source: 'catalyst', path: 'games/survival/valheim/egg-valheim-catalyst.json' },
			{ name: 'Fabric', source: 'pterodactyl', path: 'games/sandbox/fabric/egg-fabric.json' },
		]);
		expect(summary.skippedEntries).toEqual([
			{ name: 'Paper', source: 'catalyst', path: 'games/minecraft/paper/egg-paper.json' },
		]);
		expect(summary.failedEggs[0]).toMatchObject({ egg: 'games/x/egg-x.json', source: 'catalyst' });
	});
});
