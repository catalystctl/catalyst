import { defineConfig } from 'vitest/config';
import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

// api-key-service requires API_KEY_SECRET (no insecure fallback). Provide a
// deterministic test default so suites that call createApiKey/hashApiKey work
// both in CI and for local `pnpm test` without a fully filled .env.
if (!process.env.API_KEY_SECRET?.trim()) {
  process.env.API_KEY_SECRET = 'vitest-api-key-secret-do-not-use-in-production';
}
if (!process.env.BETTER_AUTH_SECRET?.trim()) {
  process.env.BETTER_AUTH_SECRET = 'vitest-better-auth-secret-do-not-use-in-production';
}
// Set a deterministic test encryption key so suites that exercise the
// at-rest secret encryption helpers (SMTP, OIDC, database hosts, plugin
// config) work both in CI and for local `pnpm test` without a filled .env.
if (!process.env.BACKUP_CREDENTIALS_ENCRYPTION_KEY?.trim()) {
  process.env.BACKUP_CREDENTIALS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
}

export default defineConfig({
  test: {
    include: ['src/**/__tests__/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    teardownTimeout: 30000,
    // Each worker runs against its own freshly cloned database
    // (src/__tests__/global-setup.ts + test-setup.ts), so test files can run
    // in parallel without fixed-name fixtures or singleton rows colliding.
    isolate: true,
    pool: 'forks',
    fileParallelism: true,
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS || 4),
    reporters: ['verbose'],
    setupFiles: ['./src/__tests__/test-setup.ts'],
    globalSetup: ['./src/__tests__/global-setup.ts'],
    // Coverage ratchet: thresholds are pinned just under the measured floor so
    // coverage cannot silently regress. Raise them when the floor improves.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/__tests__/**', 'src/**/*.test.ts', 'src/**/*.d.ts'],
      reporter: ['text-summary', 'json-summary', 'lcov'],
      reportsDirectory: './coverage',
      thresholds: {
        lines: 56,
        functions: 56,
        branches: 48,
        statements: 55,
      },
    },
  },
});
