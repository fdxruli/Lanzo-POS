import { rechartsHelpersPlugin } from '../../recharts-helpers.mjs';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
for (const version of ['A', 'B']) {
  const buildId = commit + ':' + version;
  const outDir = resolve(process.env.DIRECT_QA_OUTPUT, version);
  await build({
    configFile: false,
    worker: { format: 'es' },
    envFile: false,
    plugins: [
      react(),
      rechartsHelpersPlugin(),
      {
        name: 'terminal',
        transform(code, id) {
          if (id.endsWith('/src/services/financial/financialProjectionRegistry.js'))
            return code.replace(
              'const result = await handler({',
              "if (intent.operationType.startsWith('sale.')) await fetch('/projection'); const result = await handler({",
            );
          if (id.endsWith('/src/services/utils.js'))
            return code.replace('https://www.google.com/favicon.ico', '/build-info.json');
        },
        transformIndexHtml: {
          order: 'pre',
          handler: () =>
            '<html><head></head><body><div id="root"></div><script type="module" src="/scripts/qa/direct-continuity/terminal.jsx"></script></body></html>',
        },
      },
      VitePWA({
        strategies: 'injectManifest',
        srcDir: 'src/pwa',
        filename: 'sw.js',
        registerType: 'prompt',
        injectRegister: false,
        manifest: false,
        injectManifest: {
          globPatterns: ['index.html', 'assets/*.{css,js}'],
          maximumFileSizeToCacheInBytes: 10000000,
        },
      }),
    ],
    define: Object.fromEntries(
      Object.entries({
        VITE_BUILD_ID: buildId,
        VITE_BUILD_COMMIT: commit,
        VITE_APP_VERSION: version,
        VITE_SUPABASE_URL: 'http://127.0.0.1:9',
        VITE_SUPABASE_PUBLISHABLE_KEY: 'synthetic-loopback-key',
        VITE_ENABLE_CLOUD_CASHIER_SALES: 'true',
        VITE_ENABLE_CLOUD_CASHIER_INVENTORY: 'true',
        VITE_DIRECT_QA_PRICE: process.env.DIRECT_QA_PRICE || '10',
      }).map(([k, v]) => ['import.meta.env.' + k, JSON.stringify(v)]),
    ),
    build: { outDir, emptyOutDir: true },
    logLevel: 'error',
  });
  await writeFile(
    resolve(outDir, 'build-info.json'),
    JSON.stringify({ app: 'lanzo-pos', commit, buildId, version, builtAt: new Date().toISOString() }),
  );
}
