/**
 * Regression tests for startup-command placeholder conversion (audit finding T1).
 *
 * The importer used to rewrite every `$UPPER_VAR` into `{{UPPER_VAR}}`, even
 * when the egg never declared that variable. Real eggs reference shell
 * variables (`$LD_LIBRARY_PATH`, `$HOME`, `$PATH`, `$ENS_PID`) and those
 * placeholders could never be substituted at runtime, breaking the startup
 * command. Only declared variables and the built-in Pterodactyl variables may
 * be converted; anything else stays a shell reference.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
	convertStartupCommand,
	importPterodactylEggSafe,
} from '../utils/egg-import.js';
import type { PteroEgg } from '../utils/egg-import.js';

const BASE_EGG: PteroEgg = {
	meta: { version: 'PTDL_v2' },
	name: 'Placeholder Test Egg',
	author: 'test@example.com',
	startup: './server',
	docker_images: { Vanilla: 'ghcr.io/pterodactyl/yolks:java_17' },
	config: { stop: '^C' },
	scripts: {
		installation: {
			script: '#!/bin/bash\necho ok',
			container: 'ghcr.io/pterodactyl/installers:alpine',
			entrypoint: 'bash',
		},
	},
	variables: [],
};

describe('convertStartupCommand — declared/builtin variables only', () => {
	it('leaves undeclared shell variables untouched', () => {
		const startup =
			'export LD_LIBRARY_PATH="./doorstop_libs:$LD_LIBRARY_PATH"; export PATH="./jre/bin:$PATH"; ./server';
		expect(convertStartupCommand(startup, ['RCON_PORT'])).toBe(startup);
	});

	it('converts declared and built-in variables', () => {
		const startup = './server --port $SERVER_PORT --rcon ${RCON_PORT} --ip $SERVER_IP';
		expect(convertStartupCommand(startup, ['RCON_PORT'])).toBe(
			'./server --port {{SERVER_PORT}} --rcon {{RCON_PORT}} --ip {{SERVER_IP}}',
		);
	});

	it('only converts a variable when it is declared', () => {
		expect(convertStartupCommand('./server $RCON_PORT')).toBe('./server $RCON_PORT');
		expect(convertStartupCommand('./server $RCON_PORT', ['RCON_PORT'])).toBe(
			'./server {{RCON_PORT}}',
		);
	});

	it('turns an undeclared {{VAR}} placeholder into a shell reference', () => {
		expect(convertStartupCommand('./RustDedicated {{ADDITIONAL_ARGS}}')).toBe(
			'./RustDedicated ${ADDITIONAL_ARGS}',
		);
		expect(convertStartupCommand('./RustDedicated {{ADDITIONAL_ARGS}}', ['ADDITIONAL_ARGS'])).toBe(
			'./RustDedicated {{ADDITIONAL_ARGS}}',
		);
	});

	it('keeps shell variables assigned from $! / $(…) as shell references', () => {
		const startup = './server & ENS_PID=$!; tail -F ./log --pid=$ENS_PID';
		const result = importPterodactylEggSafe({ ...BASE_EGG, startup });
		expect(result.errors.filter((e) => e.severity === 'error')).toHaveLength(0);
		expect(result.result!.startup).toBe(startup);
	});
});

describe('importPterodactylEggSafe — unresolved placeholder warning', () => {
	it('warns about {{VAR}} not declared or built-in and does not leave literal braces', () => {
		const egg: PteroEgg = {
			...BASE_EGG,
			startup: './server --port {{SERVER_PORT}} --extra {{ADDITIONAL_ARGS}}',
			variables: [
				{
					name: 'Port',
					env_variable: 'SERVER_PORT',
					default_value: '25565',
					rules: 'required|integer',
				},
			],
		};
		const result = importPterodactylEggSafe(egg);
		expect(result.errors.filter((e) => e.severity === 'error')).toHaveLength(0);

		const warning = result.errors.find((e) => e.code === 'UNRESOLVED_PLACEHOLDER');
		expect(warning).toBeDefined();
		expect(warning!.severity).toBe('warning');
		expect(warning!.field).toBe('startup');
		expect(warning!.message).toContain('ADDITIONAL_ARGS');

		expect(result.result!.startup).toBe(
			'./server --port {{SERVER_PORT}} --extra ${ADDITIONAL_ARGS}',
		);
		const warningsMentioningPort = result.errors.filter(
			(e) => e.code === 'UNRESOLVED_PLACEHOLDER' && e.message.includes('SERVER_PORT'),
		);
		expect(warningsMentioningPort).toEqual([]);
	});

	it('does not warn for declared variables or built-ins', () => {
		const egg: PteroEgg = {
			...BASE_EGG,
			startup: './server --port {{SERVER_PORT}} --rcon {{RCON_PASS}}',
			variables: [
				{
					name: 'RCON Password',
					env_variable: 'RCON_PASS',
					default_value: 'changeme',
					rules: 'required|string',
				},
			],
		};
		const result = importPterodactylEggSafe(egg);
		expect(result.errors).toHaveLength(0);
		expect(result.result!.startup).toBe(
			'./server --port {{SERVER_PORT}} --rcon {{RCON_PASS}}',
		);
	});

	it('converts real kernel/loader shell variables without bracketing them', () => {
		const egg: PteroEgg = {
			...BASE_EGG,
			startup:
				'LD_LIBRARY_PATH="$HOME/game/bin/linuxsteamrt64:$LD_LIBRARY_PATH" ./game/cs2 -dedicated -port {{SERVER_PORT}}',
			variables: [
				{
					name: 'Port',
					env_variable: 'SERVER_PORT',
					default_value: '27015',
					rules: 'required|integer',
				},
			],
		};
		const result = importPterodactylEggSafe(egg);
		expect(result.errors.filter((e) => e.severity === 'error')).toHaveLength(0);
		expect(result.result!.startup).toContain('$HOME/game/bin/linuxsteamrt64:$LD_LIBRARY_PATH');
		expect(result.result!.startup).not.toContain('{{LD_LIBRARY_PATH}}');
		expect(result.result!.startup).not.toContain('{{HOME}}');
	});
});

// ── All upstream eggs in the local checkout ────────────────────────────────

const EGGS_DIR = path.resolve(process.cwd(), '..', 'eggs');

function listJsonFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listJsonFiles(full));
		else if (entry.name.endsWith('.json')) out.push(full);
	}
	return out;
}

const eggFiles = fs.existsSync(EGGS_DIR) ? listJsonFiles(EGGS_DIR) : [];

describe.skipIf(eggFiles.length === 0)('eggs/ regression — no unresolvable placeholders', () => {
	it('every upstream egg imports with zero unresolved {{VAR}} placeholders', () => {
		const offenders: Array<{ file: string; vars: string[] }> = [];
		let checked = 0;

		for (const file of eggFiles) {
			let egg: PteroEgg;
			try {
				egg = JSON.parse(fs.readFileSync(file, 'utf-8')) as PteroEgg;
			} catch {
				continue;
			}
			const isEgg = !!(
				egg.meta?.version ||
				egg.startup ||
				egg.docker_images ||
				egg.variables ||
				egg.config
			);
			if (!isEgg || !egg.startup) continue;

			const safe = importPterodactylEggSafe(egg);
			if (!safe.result) continue; // unrelated error-severity issue in the egg
			checked++;

			const declared = new Set(safe.result.variables.map((v) => v.name));
			const unresolved = [
				...new Set(
					[...safe.result.startup.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)].map(
						(m) => m[1],
					),
				),
			].filter((name) => !declared.has(name));
			if (unresolved.length > 0) {
				offenders.push({ file: path.relative(EGGS_DIR, file), vars: unresolved });
			}
		}

		expect(checked, 'should have imported a large number of eggs').toBeGreaterThan(200);
		expect(
			offenders,
			`eggs with unresolved {{VAR}} placeholders: ${JSON.stringify(offenders.slice(0, 10))}`,
		).toEqual([]);
	});
});
