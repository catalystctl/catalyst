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
    react(),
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
      // Chunk size warnings for large dependencies
      chunkSizeWarningLimit: 1000,
      // Manual chunks for better caching — vendors change less frequently
      manualChunks: {
        'vendor-react': ['react', 'react-dom', 'react-router'],
        'vendor-csync': [
          path.resolve(import.meta.dirname, './src/csync/index.ts'),
        ],
        'vendor-radix': [
          '@radix-ui/react-dialog',
          '@radix-ui/react-dropdown-menu',
          '@radix-ui/react-select',
          '@radix-ui/react-tabs',
          '@radix-ui/react-toast',
          '@radix-ui/react-tooltip',
          '@radix-ui/react-popover',
          '@radix-ui/react-switch',
          '@radix-ui/react-checkbox',
          '@radix-ui/react-alert-dialog',
          '@radix-ui/react-separator',
          '@radix-ui/react-toggle',
          '@radix-ui/react-toggle-group',
          '@radix-ui/react-label',
          '@radix-ui/react-scroll-area',
          '@radix-ui/react-avatar',
        ],
        'vendor-motion': ['motion/react'],
        'vendor-charts': ['recharts'],
        'vendor-form': ['react-hook-form', 'zod', '@hookform/resolvers'],
        'vendor-cmdk': ['cmdk'],
        'vendor-date': ['date-fns'],
        'vendor-sonner': ['sonner'],
        'vendor-utils': [
          'clsx',
          'tailwind-merge',
          'class-variance-authority',
        ],
      },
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
