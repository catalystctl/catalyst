import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export default defineConfig(async ({ mode }) => {
  const env = loadEnv(mode, path.resolve(import.meta.dirname, '.'), 'VITE_');

  // Dev proxy target. Defaults to a backend on the host (`pnpm run dev`); the
  // compose dev stack (catalyst-docker/docker-compose.dev.yml) points it at
  // http://backend:3000, where the API is a sibling container, not localhost.
  const backendTarget =
    process.env.VITE_BACKEND_PROXY_TARGET ||
    env.VITE_BACKEND_PROXY_TARGET ||
    'http://127.0.0.1:3000';
  const backendWsTarget = backendTarget.replace(/^http/, 'ws');

  const plugins: Plugin[] = [
    // React Compiler (F22): automatic memoization replaces hand-written
    // useMemo/useCallback and catches the hooks rules the eslint config had
    // to disable. Available via @vitejs/plugin-react.
    react({ compiler: { target: '19' } }),
    // decimal.js-light (recharts' tick engine) ships a UMD browser build with a
    // runtime `typeof define === 'function' && define.amd` branch. Monaco's AMD
    // loader defines a global `define`, so on any page that loaded the file
    // editor first the branch wins: the module skips `module.exports`, recharts'
    // default import becomes a plain object, and every chart crashes with
    // "q.default is not a constructor". The package's `browser` field maps back
    // to that UMD file even when aliased, so serve its ESM build through a
    // virtual module instead — no runtime AMD detection survives.
    {
      name: 'decimal.js-light-esm',
      enforce: 'pre',
      resolveId(source) {
        if (source === 'decimal.js-light') return '\0decimal.js-light-esm';
        return null;
      },
      load(id) {
        if (id !== '\0decimal.js-light-esm') return null;
        return readFileSync(
          require.resolve('decimal.js-light/decimal.mjs'),
          'utf8',
        );
      },
    } as Plugin,
    // Resolve npm packages imported by catalyst-plugins files using the
    // frontend's node_modules (where pnpm creates symlinks).
    {
      name: 'plugin-module-resolver',
      enforce: 'pre',
      async resolveId(source, importer, options) {
        if (!importer?.includes('catalyst-plugins')) return null;
        if (source.startsWith('.') || source.startsWith('/')) return null;
        const resolved = await this.resolve(
          source,
          path.resolve(import.meta.dirname, 'src/main.tsx'),
          options,
        );
        return resolved;
      },
    } as Plugin,

    // F6 — CI bundle budget for the chunks users wait on. Fails the build when
    // the entry or the server-detail shell grows past its budget; the lazy
    // Monaco editor chunk is intentionally excluded.
    {
      name: 'bundle-budget',
      apply: 'build',
      generateBundle(_options, bundle) {
        const budgets: Array<{ pattern: RegExp; maxBytes: number; label: string }> = [
          { pattern: /^assets\/index-[^/]+\.js$/, maxBytes: 1_300_000, label: 'entry (index)' },
          { pattern: /^assets\/ServerDetailsPage-[^/]+\.js$/, maxBytes: 350_000, label: 'ServerDetailsPage' },
        ];
        const failures: string[] = [];
        for (const [fileName, output] of Object.entries(bundle)) {
          if (output.type !== 'chunk') continue;
          for (const budget of budgets) {
            if (!budget.pattern.test(fileName)) continue;
            const bytes = Buffer.byteLength(output.code, 'utf8');
            if (bytes > budget.maxBytes) {
              failures.push(`${budget.label} (${fileName}) is ${bytes} bytes > budget ${budget.maxBytes}`);
            }
          }
        }
        if (failures.length > 0) {
          this.error(`Bundle budget exceeded:\n${failures.join('\n')}`);
        }
      },
    } as Plugin,
  ];

  if (mode === 'analyze') {
    const { visualizer } = await import('rollup-plugin-visualizer');
    plugins.push(
      visualizer({
        open: true,
        gzipSize: true,
        brotliSize: true,
        filename: 'dist/stats.html',
      }) as Plugin,
    );
  }

  return {
    plugins,
    resolve: {
      alias: [
        { find: '@', replacement: path.resolve(import.meta.dirname, './src') },
        { find: '@plugins', replacement: path.resolve(import.meta.dirname, '../catalyst-plugins') },
        // Plugin frontends (embedded via import.meta.glob) import the SDK by
        // package name. The standalone plugins repo is not a pnpm workspace
        // member, so nothing links @catalyst/plugin-sdk into node_modules.
        // Resolve it from the monorepo source: no dependency on the SDK's
        // dist build order, and the panel bundles the same code the SDK ships.
        {
          find: '@catalyst/plugin-sdk/frontend',
          replacement: path.resolve(import.meta.dirname, '../packages/plugin-sdk/src/frontend/index.ts'),
        },
      ],
    },
    server: {
      host: '0.0.0.0',
      port: 5173,
      // Vite resolves VITE_* with process.env taking precedence over .env
      // files, so a tunnel configured in .env.local is silently ignored when
      // anything in the environment sets VITE_PASSKEY_RP_ID (the compose dev
      // stack used to). Accept both, so either route works.
      allowedHosts: [
        ...new Set(
          [
            process.env.VITE_PASSKEY_RP_ID,
            env.VITE_PASSKEY_RP_ID,
            ...(process.env.VITE_ALLOWED_HOSTS ?? '')
              .split(',')
              .map((host) => host.trim()),
          ].filter((host): host is string => Boolean(host)),
        ),
      ],
      proxy: {
        '/api': {
          target: backendTarget,
          changeOrigin: true,
          cookieDomainRewrite: '',
          // Long-lived SSE must not be timed out / buffered by the dev proxy.
          timeout: 0,
          proxyTimeout: 0,
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq, req) => {
              // Hint upstream that this is a streaming client when Accept is event-stream.
              const accept = req.headers.accept ?? '';
              if (typeof accept === 'string' && accept.includes('text/event-stream')) {
                proxyReq.setHeader('Accept', 'text/event-stream');
              }
            });
          },
        },
        // Runtime-installed plugin frontend bundles (marketplace installs)
        '/plugins-assets': {
          target: backendTarget,
          changeOrigin: true,
          cookieDomainRewrite: '',
        },
        '/ws': {
          target: backendWsTarget,
          ws: true,
          changeOrigin: true,
        },
      },
    },
    build: {
      // Mirror tsconfig target so shipped JS matches the typechecked syntax.
      target: 'es2022',
      // Generate source maps for easier debugging in production
      sourcemap: false,
      // Chunk size warnings for large dependencies. 600 kB keeps the budget
      // honest: the entry and ServerDetailsPage chunks are asserted by the
      // bundle-budget plugin below; only the lazy Monaco chunk (and its
      // optional language workers) are allowed to be larger.
      chunkSizeWarningLimit: 600,
      rollupOptions: {
        output: {
          // Asset file names with hashes for cache busting
          assetFileNames: 'assets/[name]-[hash][extname]',
          chunkFileNames: 'assets/[name]-[hash].js',
          entryFileNames: 'assets/[name]-[hash].js',
        },
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: './src/test/setup.ts',
      include: ['src/**/__tests__/**/*.{test,spec}.{ts,tsx}'],
      coverage: {
        provider: 'v8',
        reporter: ['text', 'json', 'html'],
      },
    },
  };
});
