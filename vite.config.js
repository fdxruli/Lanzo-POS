import { readFileSync } from 'node:fs';
import { writeRecovery } from './scripts/build-recovery.mjs';
import { transformWithEsbuild } from 'vite';
import { adminStringPool } from './scripts/admin-string-pool.mjs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { execSync } from 'node:child_process';
import packageJson from './package.json';
import { incidentLabBuildPlugin, incidentLabInputs } from './scripts/incident-lab-build.mjs';
import { rechartsHelpersPlugin } from './scripts/recharts-helpers.mjs';
import { serializeAdminManifest } from './src/pwa/adminManifest';

const ADMIN_LOCAL_OFFLINE_GLOB_PATTERNS = Object.freeze([
  'assets/{AssistantBot,botIntelligence,botReadService,botWorkerClient,inventoryAnalysis,productStats,aiAgentAuthorization}-*.{js,css}',
  'boticon.svg',
  'assets/bot.worker-*.js',
  'assets/CashCloseReceiptDialog-*.{js,css}',
  'assets/{PosPage,CajaPage,OrderPage,ProductsPage,CustomersPage,DashboardPage,SettingsPage,AboutPage}-*.{js,css}',
  'assets/{useDismissibleHistoryLayer,usePhysicalBarcodeScanner,Encoder,InputPromptModal,customerUtils,customerCloudRepository,useCaja,useInventoryMovement,inventoryMovement,restaurantModifierDisplay,CajaModals,useConfirmDiscard,googleDriveService,AbonoModal,usePreparationStations,productRepository,planDisplay,reportsRepository,useActorRuntimeSnapshot,useFeatureConfig,vendor_charts}-*.{js,css}',
]);

const ADMIN_SHELL_GLOB_PATTERNS = Object.freeze([
  'index.html',
  'manifest.webmanifest',
  // Manifest icons remain deploy assets and load during online installation;
  // they are not part of the offline application startup closure.
  'logIcon.svg',
  'assets/index-*.{js,css}',
  'assets/App-*.{js,css}',
  'assets/databaseRuntime-*.js',
  'assets/customerLocalRepository-*.js',
  'assets/actorOperationalHandoff-*.js',
  'assets/actorRuntimeController-*.js',
  'assets/actorAccessPolicy-*.js',
  'assets/useActorAccess-*.js',
  // Recheck parked checkout evidence during offline actor handoff.
  'assets/financialCanonicalV1-*.js',
  'assets/financialReceiptClassifier-*.js',
  'assets/financialIntentRecoveryCoordinator-*.js',
  'assets/PosApplicationBootstrap-*.{js,css}',
  'assets/vendor_react-*.js',
  'assets/vendor_icons-*.js',
  'assets/{vendor_supabase,supabase}-*.js',
  'assets/vendor_utils-*.js',
  'assets/useAppStore-*.js',
  'assets/useMessageStore-*.js',
  'assets/useInventoryCatalogStore-*.js',
  'assets/usePosCatalogStore-*.js',
  'assets/Logger-*.js',
  'assets/ErrorBoundary-*.{js,css}',
  'assets/IncidentRecoveryPanel-*.{js,css}',
  'assets/IncidentReportForm-*.{js,css}',
  'assets/telegramContactReference-*.js',
  'assets/{big,businessType,ecommerceWholesalePricing,pharmacyComposition}-*.js',
  'assets/IncidentErrorBoundary-*.{js,css}',
  'assets/GlobalToaster-*.js',
  // Shared shell dependencies emitted by Vite's independent QA HTML entry.
  // No laboratory entry, fixture or adapter is precached by the POS worker.
  'assets/supportContact-*.js',
  'assets/buttons-*.{js,css}',
  'assets/contextSnapshotGuard-*.js',
  'assets/recoveryContext-*.js',
  'assets/storageManager-*.js',
  'assets/salesCloudShadowService-*.js',
  'assets/posSyncBootstrapAutoCoordinator-*.js',
  'assets/customerSyncHandler-*.js',
  'assets/customerCreditSyncHandler-*.js',
  'assets/cashSyncHandler-*.js',
  'assets/productStoreRecoveryGuard-*.js',
  'assets/devServiceWorkerCleanup-*.js',
  'assets/devConsoleCapture-*.js',
  'assets/devConsolePreferences-*.js',
  'assets/settingsAccessPolicy-*.js',
  // Shared by the lazy cloud loyalty page and the offline Bot authorization path.
  'assets/useSettingsAccess-*.js',
  'assets/incidentEventCenter-*.js',
  'assets/incidentCapture-*.js',
  'assets/IncidentReportEntry-*.js',
  'assets/localTenantGuard-*.js',
  // The developer console is optional UI. PosApplicationBootstrap loads it
  // behind a suspense/error boundary so offline startup does not depend on it.
  'assets/mobileZoomGuard-*.js',
  ...ADMIN_LOCAL_OFFLINE_GLOB_PATTERNS,
]);

const adminManifestPlugin = () => ({
  name: 'lanzo-admin-manifest',
  apply: 'build',
  generateBundle() {
    this.emitFile({
      type: 'asset',
      fileName: 'manifest.webmanifest',
      source: serializeAdminManifest(),
    });
  },
});

const getGitCommit = () => {
  try {
    return execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return 'local';
  }
};

const buildDate = new Date().toISOString();
const buildCommit = process.env.VERCEL_GIT_COMMIT_SHA || getGitCommit();
const buildInfo = {
  app: 'lanzo-pos',
  version: packageJson.version,
  commit: buildCommit,
  builtAt: buildDate,
  buildId: `${buildCommit}:${buildDate}`,
};
const buildInfoPlugin = () => ({
  name: 'lanzo-build-info',
  apply: 'build',
  async transformIndexHtml(html) {
    if (!html.includes('<!--boot-watch-->')) return html;
    const { code } = await transformWithEsbuild(readFileSync('scripts/boot-watch.js', 'utf8'), 'watch.js', { minify: true });
    return html.replace('__BUILD__', buildInfo.buildId).replace('<!--boot-watch-->', () => `<script>${code}</script>`);
  },
  writeBundle({ dir }) {
    writeRecovery(dir);
  },
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'build-info.json', source: JSON.stringify(buildInfo) });
  },
});

// Terser leaves measurable savings across emitted JavaScript after Vite's
// initial minification. Keep offline routes and diagnostics intact; these
// passes only re-compress existing JavaScript assets.
const adminShellRecompressionPlugin = () => ({
  name: 'lanzo-admin-shell-recompression',
  enforce: 'post',
  apply: 'build',
  renderChunk: {
    order: 'post',
    async handler(code, chunk, outputOptions) {
      if (!chunk.fileName.startsWith('assets/') || !chunk.fileName.endsWith('.js')
          || !outputOptions.format?.startsWith('es')) return null;
      const { minify } = await import('terser');
      const result = await minify(code, {
        module: true,
        ecma: 2020,
        safari10: true,
        compress: { passes: 6, pure_getters: 'strict', unsafe_arrows: true },
        mangle: { toplevel: true },
      });
      if (!result.code) throw new Error('Admin shell Terser recompression produced no code.');
      const compact = await minify(result.code, {
        module: true,
        compress: true,
        mangle: true,
        format: { comments: false },
      });
      if (!compact.code) throw new Error('Admin shell Terser final pass produced no code.');
      return compact.code;
    },
  },
});

export default defineConfig(() => ({
  plugins: [
    react(),
    adminShellRecompressionPlugin(),
    rechartsHelpersPlugin(),
    adminStringPool(),
    incidentLabBuildPlugin(process.env),
    adminManifestPlugin(),
    buildInfoPlugin(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src/pwa',
      filename: 'sw.js',
      scope: '/',
      registerType: 'prompt',
      injectRegister: false,
      devOptions: {
        enabled: false,
        type: 'module',
        navigateFallback: 'index.html',
      },
      manifest: false,
      injectManifest: {
        globPatterns: ADMIN_SHELL_GLOB_PATTERNS,
        // Las rutas Local esenciales se cargan de forma eager dentro del cierre
        // administrativo. App puede superar el límite Workbox de 2 MiB sin
        // exceder el presupuesto total offline revisado (6.32 MB).
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
      },
    }),
  ],

  test: {
    setupFiles: ['./src/test/setupTestingLibrary.js'],
    testTimeout: 15_000,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/cypress/**',
      '**/.{idea,git,cache,output,temp}/**',
      '**/.tmp/**',
      '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
      '**/.oss-release/**',
    ],
  },

  resolve: {
    dedupe: ['react', 'react-dom'],
  },

  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(packageJson.version),
    'import.meta.env.VITE_BUILD_ID': JSON.stringify(buildInfo.buildId),
    'import.meta.env.VITE_BUILD_DATE': JSON.stringify(buildDate),
    'import.meta.env.VITE_BUILD_COMMIT': JSON.stringify(buildCommit),
    'import.meta.env.VITE_INCIDENT_QA_PREVIEW': JSON.stringify(process.env.VERCEL_ENV === 'preview'),
  },

  worker: { format: 'es' },

  build: {
    target: 'esnext',
    // Terser keeps the reviewed offline cache under its fixed byte budget as
    // the statically linked Local POS shell grows; the budget itself stays
    // unchanged and diagnostics remain present in production output.
    minify: 'terser',
    terserOptions: {
      module: true,
      ecma: 2020,
      compress: { passes: 6, pure_getters: 'strict', unsafe_arrows: true },
      mangle: { toplevel: true },
    },
    cssMinify: 'lightningcss',
    cssCodeSplit: true,
    chunkSizeWarningLimit: 1000,

    rollupOptions: {
      input: incidentLabInputs(process.env),
      output: {
        manualChunks: {
          'vendor_react': ['react', 'react-dom', 'react-router-dom'],
          'vendor_utils': ['zustand'],
          'vendor_icons': ['lucide-react'],
          'vendor_supabase': ['@supabase/supabase-js'],
          'vendor_charts': ['recharts']
        }
      }
    }
  }
}));
