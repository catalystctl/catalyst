import { defineConfig, devices } from '@playwright/test';
import path from 'path';

const backendUrl = process.env.BACKEND_URL || 'http://localhost:3000';
const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
// Layout/visual specs that assert the canned demo fixtures (`VITE_DEMO_MODE`),
// not a real panel: no backend, no setup wizard, deterministic data.
const DEMO_SPEC =
  /(demo-accessibility-metrics|form-field-padding|navigation-layout|pane-scroll|short-viewport|theme-layout)\.spec\.ts$/;
const demoUrl = process.env.E2E_DEMO_URL || 'http://localhost:5174';
const serverEnv: Record<string, string> = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
);

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  workers: Number(process.env.PLAYWRIGHT_WORKERS || 3),
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report' }],
  ],
  use: {
    // Override when running against a dev stack on another port; defaults to
    // the configured FRONTEND_URL.
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? frontendUrl,
    // Pin the browser locale so language detection always resolves to English;
    // specs assert English copy. The locale-switching spec sets its own value.
    locale: 'en-US',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    viewport: { width: 1920, height: 1080 },
  },
  outputDir: path.join(process.cwd(), 'screenshots'),
  webServer: process.env.SKIP_WEB_SERVER
    ? undefined
    : [
        {
          // Backend: start the API against the configured DATABASE_URL. tsx runs
          // the TypeScript entrypoint directly (no watch mode, so no reloads
          // mid-test).
          command:
            process.env.PLAYWRIGHT_BACKEND_COMMAND ||
            'pnpm --filter catalyst-backend exec tsx src/start.ts --host',
          url: `${backendUrl}/health`,
          // The backend logs to stdout; surface it so startup failures are visible in CI.
          stdout: 'pipe',
          reuseExistingServer: !process.env.CI,
          timeout: 180 * 1000,
          env: serverEnv,
        },
        {
          // Frontend: serve the production build. Vite's dev server can re-run
          // dependency optimization and reload the page mid-test, wiping
          // controlled form inputs; preview is deterministic.
          command:
            process.env.PLAYWRIGHT_FRONTEND_COMMAND ||
            'pnpm --filter catalyst-frontend exec vite preview --host --port 5173 --strictPort',
          url: frontendUrl,
          reuseExistingServer: !process.env.CI,
          timeout: 120 * 1000,
          env: serverEnv,
        },
        {
          // Demo-only specs: Vite dev server in demo mode (canned fixtures, no
          // backend). The `demo` project points at this port.
          command:
            process.env.PLAYWRIGHT_DEMO_COMMAND ||
            'pnpm --filter catalyst-frontend exec vite --host --port 5174 --strictPort',
          url: demoUrl,
          reuseExistingServer: !process.env.CI,
          timeout: 120 * 1000,
          env: { ...serverEnv, VITE_DEMO_MODE: 'true' },
        },
      ],
  projects: [
    {
      // First-run setup wizard runs once against a fresh database; every other
      // spec depends on it so the panel is installed before they start.
      name: 'setup',
      testMatch: /setup\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1920, height: 1080 } },
    },
    {
      name: 'chromium',
      dependencies: ['setup'],
      testIgnore: [/setup\.spec\.ts/, DEMO_SPEC],
      use: { ...devices['Desktop Chrome'], viewport: { width: 1920, height: 1080 } },
    },
    {
      // Demo-fixture layout/a11y specs; no backend, no setup dependency.
      name: 'demo',
      testMatch: DEMO_SPEC,
      use: {
        ...devices['Desktop Chrome'],
        baseURL: demoUrl,
        viewport: { width: 1920, height: 1080 },
      },
    },
  ],
});
