import { describe, expect, it } from 'vitest';
import {
	MAX_OVERVIEW_LENGTH,
	findOverviewFile,
	normalizeOverview,
} from '../lib/template-overview.js';

describe('normalizeOverview', () => {
	it('keeps Markdown and trims the edges', () => {
		const text = '\n\n## How players join\n\n1. Enable the public listing\n\n';
		expect(normalizeOverview(text)).toBe('## How players join\n\n1. Enable the public listing');
	});

	it('normalizes CRLF line endings so a Windows README renders the same', () => {
		expect(normalizeOverview('# Title\r\n\r\nBody\r\n')).toBe('# Title\n\nBody');
	});

	it('treats blank text and null as "no guide"', () => {
		expect(normalizeOverview('')).toBeNull();
		expect(normalizeOverview('   \n\t\n')).toBeNull();
		expect(normalizeOverview(null)).toBeNull();
	});

	it('distinguishes "not provided" from "cleared"', () => {
		// undefined must leave an existing guide alone on update.
		expect(normalizeOverview(undefined)).toBeUndefined();
		expect(normalizeOverview(null)).toBeNull();
	});

	it('rejects a non-string value', () => {
		expect(() => normalizeOverview(42)).toThrow(/must be a string/);
		expect(() => normalizeOverview({ text: 'x' })).toThrow(/must be a string/);
	});

	it('accepts a guide at the length limit and rejects one past it', () => {
		const atLimit = 'a'.repeat(MAX_OVERVIEW_LENGTH);
		expect(normalizeOverview(atLimit)).toHaveLength(MAX_OVERVIEW_LENGTH);
		expect(() => normalizeOverview(`${atLimit}a`)).toThrow(/at most/);
	});
});

describe('findOverviewFile', () => {
	const tree = [
		'games/survival/enshrouded/egg-enshrouded-catalyst.json',
		'games/survival/enshrouded/README.md',
		'games/sandbox/fabric/egg-fabric.json',
		'games/sandbox/fabric/readme.md',
		'games/sandbox/starmade/egg-starmade.json',
		'games/sandbox/starmade/egg-starmade-notes.md',
		'README.md',
	];

	it('finds the README beside the egg, not the repository root one', () => {
		expect(findOverviewFile(tree, 'games/survival/enshrouded/egg-enshrouded-catalyst.json')).toBe(
			'games/survival/enshrouded/README.md',
		);
	});

	it('accepts a lower-case readme.md', () => {
		expect(findOverviewFile(tree, 'games/sandbox/fabric/egg-fabric.json')).toBe(
			'games/sandbox/fabric/readme.md',
		);
	});

	it('returns null when the egg has no README beside it', () => {
		expect(findOverviewFile(tree, 'games/sandbox/starmade/egg-starmade.json')).toBeNull();
	});

	it('does not match a README in a sibling directory', () => {
		expect(findOverviewFile(tree, 'games/other/egg-x.json')).toBeNull();
	});

	it('handles an egg at the repository root', () => {
		expect(findOverviewFile(['egg-root.json', 'README.md'], 'egg-root.json')).toBe('README.md');
	});
});
