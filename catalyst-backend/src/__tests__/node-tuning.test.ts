/**
 * Regression tests for scripts/node-tuning.sh (audit finding P5).
 *
 * Before the fix the script ran sysctl with stdout/stderr discarded, never
 * checked it was root up front, never loaded conntrack before applying
 * netfilter keys, verified nothing, and unconditionally printed success.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const SCRIPT_PATH = path.resolve(process.cwd(), '..', 'scripts', 'node-tuning.sh');
const source = fs.readFileSync(SCRIPT_PATH, 'utf8');

describe('node-tuning.sh', () => {
	it('has valid bash syntax', () => {
		const result = spawnSync('bash', ['-n', SCRIPT_PATH], { encoding: 'utf8' });
		expect(result.stderr).toBe('');
		expect(result.status).toBe(0);
	});

	it('fails fast with a clear error when not run as root', () => {
		if (typeof process.getuid === 'function' && process.getuid() === 0) {
			// Running the suite as root: the non-root guard cannot be exercised.
			expect(source).toContain('must be run as root');
			return;
		}
		const result = spawnSync('bash', [SCRIPT_PATH], { encoding: 'utf8' });
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain('must be run as root');
		expect(result.stdout).not.toContain('applied successfully');
	});

	it('asserts EUID 0 before writing any configuration', () => {
		const rootCheck = source.indexOf('EUID');
		const firstWrite = source.indexOf('cat > "${SYSCTL_CONF}"');
		expect(rootCheck).toBeGreaterThan(-1);
		expect(firstWrite).toBeGreaterThan(-1);
		expect(rootCheck).toBeLessThan(firstWrite);
	});

	it('does not discard sysctl errors and loads nf_conntrack first', () => {
		expect(source).not.toMatch(/sysctl --system[^\n]*>\s*\/dev\/null\s+2>&1/);
		expect(source).not.toMatch(/sysctl -p[^\n]*>\s*\/dev\/null\s+2>&1/);
		expect(source).toContain('sysctl --system');
		expect(source).toContain('sysctl -p "${SYSCTL_CONF}"');
		expect(source).toMatch(/cat "\$\{sysctl_output\}" >&2/);

		const modprobe = source.indexOf('modprobe "${mod}"');
		const nfConntrack = source.indexOf('nf_conntrack');
		const apply = source.indexOf('sysctl --system');
		expect(modprobe).toBeGreaterThan(-1);
		expect(nfConntrack).toBeGreaterThan(-1);
		expect(apply).toBeGreaterThan(-1);
		expect(modprobe).toBeLessThan(apply);
	});

	it('verifies every requested key with sysctl -n and exits non-zero on mismatch', () => {
		const verify = source.indexOf('sysctl -n "${key}"');
		const mismatch = source.indexOf('err "${key}: expected');
		const exitOnUnapplied = source.indexOf('refusing to report success');
		const success = source.indexOf('Catalyst node tuning applied successfully');
		expect(verify).toBeGreaterThan(-1);
		expect(mismatch).toBeGreaterThan(-1);
		expect(exitOnUnapplied).toBeGreaterThan(-1);
		expect(success).toBeGreaterThan(-1);
		expect(verify).toBeLessThan(success);
		expect(mismatch).toBeLessThan(success);
		expect(exitOnUnapplied).toBeLessThan(success);
		// The verification loop parses the exact SYSCTL_CONF we wrote.
		expect(source).toContain('done < "${SYSCTL_CONF}"');
		expect(source).toContain('unapplied=$((unapplied + 1))');
	});

	it('verifies conntrack hashsize instead of ignoring write failures', () => {
		expect(source).toContain('actual_hashsize');
		expect(source).toContain('conntrack hashsize expected 524288');
		expect(source).not.toMatch(/echo 524288 >.*\|\|\s*true/);
	});
});
