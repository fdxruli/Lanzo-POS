import { rechartsHelpersPlugin } from '../../recharts-helpers.mjs';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
for (const version of ['A', 'B']) {
  const buildId = `${commit}:2026-12-30T00:00:0${version === 'A' ? '0' : '1'}.000Z`;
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
          if (id.endsWith('/src/services/financial/checkoutProjectionAdmission.js')) {
            const projectionAdmissionAnchor = 'projectionStarted = true;\n      const result = await project(projectionArgs);';
            if (!code.includes(projectionAdmissionAnchor)) {
              throw new Error('Direct continuity projection barrier anchor is missing');
            }
            return `import Dexie from 'dexie';\n${code.replace(
              'const localSaleId = intent?.requestPayload?.sale?.local_sale_id;',
              `const localSaleId = intent?.requestPayload?.sale?.local_sale_id;
      try { const key = '__qaProjectionAdmission'; const events = JSON.parse(localStorage.getItem(key) || '[]');
        events.push({ stage: 'intent', operationType: intent?.operationType, localSaleId,
          databaseName: actorHandle?.tenant?.databaseName, tenantOpaqueId: actorHandle?.tenant?.opaqueId,
          actorKey: actorHandle?.actorKey, deviceRef: actorHandle?.deviceRef,
          ecommerce: Boolean(intent?.requestPayload?.sale?.metadata?.ecommerceConversionKey
            || intent?.canonicalRequest?.sale?.metadata?.ecommerceConversionKey) });
        localStorage.setItem(key, JSON.stringify(events.slice(-30))); } catch {}`,
            ).replace(
              'if (isOtherActiveCheckout(order, currentOrderId, actorHandle)) {',
              `try { const key = '__qaProjectionAdmission'; const events = JSON.parse(localStorage.getItem(key) || '[]');
                events.push({ stage: 'row', id: order?.id, status: order?.status, locked: order?.isLockedForCheckout === true,
                  hasAttempt: typeof order?.checkoutAttemptId === 'string', direct: order?.checkoutRecoveryVersion === 1,
                  parked: order?.checkoutParkedAttemptId === order?.checkoutAttemptId,
                  actorMatches: order?.checkoutActorKey === actorHandle?.actorKey,
                  deviceMatches: order?.checkoutDeviceRef === actorHandle?.deviceRef,
                  tenantMatches: order?.checkoutTenantOpaqueId === actorHandle?.tenant?.opaqueId
                    && order?.checkoutTenantDatabaseName === actorHandle?.tenant?.databaseName });
                localStorage.setItem(key, JSON.stringify(events.slice(-30))); } catch {}
      if (isOtherActiveCheckout(order, currentOrderId, actorHandle)) {`,
            ).replace(
              'if (found) {',
              `try { const key = '__qaProjectionAdmission'; const events = JSON.parse(localStorage.getItem(key) || '[]');
                events.push({ stage: 'scan', found }); localStorage.setItem(key, JSON.stringify(events.slice(-30))); } catch {}
      await Dexie.waitFor(fetch('/admission?stage=scan&found=' + (found ? '1' : '0')
        + '&order=' + encodeURIComponent(currentOrderId)));
      if (found) {`,
            ).replace(
              projectionAdmissionAnchor,
              `projectionStarted = true;
      try { const key = '__qaProjectionAdmission'; const events = JSON.parse(localStorage.getItem(key) || '[]');
        events.push({ stage: 'admitted' }); localStorage.setItem(key, JSON.stringify(events.slice(-30))); } catch {}
      await Dexie.waitFor(fetch("/projection"));
      const result = await project(projectionArgs);`,
            ).replace(
              '} catch (error) {\n    if (String(error?.code || \'\').startsWith(\'ACTOR_\')) throw error;',
              `} catch (error) {
    try { localStorage.setItem('__qaProjectionAdmissionError', JSON.stringify({ code: error?.code || null,
      message: error?.message || String(error), projectionStarted })); } catch {}
    if (String(error?.code || '').startsWith('ACTOR_')) throw error;`,
            )}`;
          }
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
