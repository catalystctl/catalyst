import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './vitest.setup.ts',
    // Playwright specs live under e2e/ and must not be collected by Vitest.
    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/*.e2e.*'],
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'src/__tests__/**/*.{ts,tsx}'],
    // Mock/spy hygiene: stale implementations must not leak between tests.
    restoreMocks: true,
    clearMocks: true,
    // Coverage ratchet: thresholds are pinned just under the measured floor so
    // coverage cannot silently regress. Raise them when the floor improves.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/__tests__/**',
        'src/**/*.test.{ts,tsx}',
        'src/**/*.d.ts',
        'src/main.tsx',
        'src/vite-env.d.ts',
        // Contains a build-time import.meta.glob that the V8 coverage remapper
        // cannot parse; the loader is exercised by the Playwright suite.
        'src/plugins/loader.ts',
      ],
      reporter: ['text-summary', 'json-summary', 'lcov'],
      reportsDirectory: './coverage',
      thresholds: {
        lines: 47,
        functions: 37,
        branches: 40,
        statements: 46,
      },
    },
  },
});
