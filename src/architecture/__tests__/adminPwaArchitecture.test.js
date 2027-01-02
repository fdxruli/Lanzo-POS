// @vitest-environment node
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CORE_LOCAL_ROUTE_PREFIXES,
  auditAdminStartupPrecache,
} from '../../../scripts/admin-startup-precache-audit.mjs';

const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
const readProjectFile = (relativePath) => readFile(path.join(projectRoot, relativePath), 'utf8');
const adminBuildAvailable = existsSync(path.join(projectRoot, 'dist', 'sw.js'));
const itWithAdminBuild = adminBuildAvailable ? it : it.skip;

async function walk(relativeDirectory) {
  const directory = path.join(projectRoot, relativeDirectory);
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relativePath = path.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(relativePath));
    else if (entry.isFile()) files.push(relativePath.replaceAll('\\', '/'));
  }
  return files;
}

const storeBuildAvailable = existsSync(path.join(projectRoot, 'dist-store', 'index.html'));
const adminBuildRequired = process.env.LANZO_ADMIN_PWA_BUILD_REQUIRED === '1';
const storeBuildRequired = process.env.LANZO_STORE_PWA_BUILD_REQUIRED === '1';
const itWithStoreBuild = storeBuildAvailable ? it : it.skip;

async function precacheInventory() {
  const source = await readProjectFile('dist/sw.js');
  const urls = Array.from(source.matchAll(/[,{](?:url|"url"):"([^"]+)"/g), (match) => match[1]);
  const uniqueUrls = [...new Set(urls)];
  const files = await Promise.all(uniqueUrls.map(async (url) => {
    const filePath = path.join(projectRoot, 'dist', url);
    return { url, bytes: (await stat(filePath)).size, extension: path.extname(url) };
  }));
  return { urls, uniqueUrls, files };
}

// PR #547 measured 6,501,348 bytes; FIX-PERF-R3 measured 6,520,893 bytes
// with the CI-equivalent local build. The owner approved a bounded 40,000-byte
// budget increase (0.614%) for catalog import and its safety protections,
// leaving 29,107 bytes of measured headroom. All required-asset, per-file,
// JavaScript-count and offline integrity checks remain unchanged.
// PR #648 measured 6,555,428 bytes twice in CI. Owner approved a further
// 50,000-byte increase (0.76%) to 6,600,000 bytes, leaving 44,572 bytes
// of measured headroom. All other offline integrity checks remain unchanged.
// PWA-PRECACHE-BUDGET-02: the owner authorized a further 50,000-byte increase
// (0.758%) for functional corrections, pharmaceutical safety, inventory
// consistency and alert preservation. The verified precache is 6,608,345 bytes,
// leaving 41,655 bytes. Offline integrity checks remain unchanged.
// ECOM-POS-ZOMBIE-P1: with the CI synthetic Supabase settings, base dee6eed
// measured 6,654,007 bytes and the first candidate measured 6,657,177 bytes.
// After rebasing on a302a401, the candidate measures 6,659,957 bytes. The prior
// envelope rejected the initial base build; a bounded 25,000-byte adjustment
// leaves 15,043 bytes for the rebased candidate. Offline integrity checks
// remain unchanged.
// PWA-PRECACHE-BUDGET-03 authorizes 50,000 additional bytes for controlled
// POS growth; all individual-file, JavaScript-count and offline checks remain.
const MAX_ADMIN_PRECACHE_BYTES = 6_725_000;
const MAX_ADMIN_OFFLINE_JAVASCRIPT = 48;

describe('ECOM.PUBLIC.PWA.1 architecture', () => {
  if (adminBuildRequired) {
    it('has generated administrative build artifacts when required by the workflow', () => {
      expect(adminBuildAvailable).toBe(true);
    });
  }

  if (storeBuildRequired) {
    it('has generated public-store build artifacts when required by the workflow', () => {
      expect(storeBuildAvailable).toBe(true);
    });
  }

  it('keeps the shared source HTML free of globally requested PWA identity', async () => {
    const html = await readProjectFile('index.html');

    expect(html).not.toMatch(/rel=["']manifest|beforeinstallprompt|appinstalled/i);
    expect(html).not.toMatch(/apple-mobile-web-app-capable|mobile-web-app-capable|apple-touch-icon/i);
  });

  it('disables plugin HTML injection while preserving an emitted administrative manifest', async () => {
    const config = await readProjectFile('vite.config.js');

    expect(config).toMatch(/injectRegister:\s*false/);
    expect(config).toMatch(/manifest:\s*false/);
    expect(config).toContain("fileName: 'manifest.webmanifest'");
    expect(config).toMatch(/strategies:\s*'injectManifest'/);
    expect(config).toContain('maximumFileSizeToCacheInBytes: 3 * 1024 * 1024');
  });

  it('fails the production build when the generated startup closure is not completely precached', async () => {
    const [config, packageSource, audit] = await Promise.all([
      readProjectFile('vite.config.js'),
      readProjectFile('package.json'),
      readProjectFile('scripts/admin-startup-precache-audit.mjs'),
    ]);
    const packageJson = JSON.parse(packageSource);

    expect(config).not.toContain('createAdminStartupPrecacheAuditPlugin');
    expect(packageJson.scripts.build).toBe('vite build');
    expect(packageJson.scripts.postbuild.split(' && ')).toEqual(['node scripts/admin-startup-precache-audit.mjs', 'node scripts/audit-bot-precache.mjs']);
    expect(audit).toContain('findMissingStartupPrecacheAssets');
    expect(audit).toContain('findMissingCoreLocalRoutePrecacheAssets');
    expect(audit).toContain('Administrative startup assets are missing from the Service Worker precache');
    expect(audit).toContain('Core Local route assets are missing from the Service Worker precache');
    expect(audit).toContain("const outDir = path.resolve(process.cwd(), 'dist');");
    expect(audit).toMatch(/if \(invokedPath === modulePath\)[\s\S]*auditAdminStartupPrecache/);
  });

  it('fails the startup audit when a required emitted asset is missing', async () => {
    const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'lanzo-admin-pwa-audit-'));
    try {
      const assetsDirectory = path.join(fixtureRoot, 'assets');
      const requiredAsset = 'assets/required-startup.js';
      await mkdir(assetsDirectory, { recursive: true });
      await writeFile(
        path.join(assetsDirectory, 'PosApplicationBootstrap-fixture.js'),
        `const startupAsset = '${requiredAsset}';`,
        'utf8'
      );
      await writeFile(path.join(assetsDirectory, 'App-fixture.js'), '', 'utf8');
      await writeFile(path.join(fixtureRoot, 'sw.js'), `[{url:'${requiredAsset}'}]`, 'utf8');

      await expect(auditAdminStartupPrecache({ outDir: fixtureRoot }))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it('keeps every canonical Local route statically linked into the offline App shell', async () => {
    const app = await readProjectFile('src/App.jsx');

    for (const routePrefix of CORE_LOCAL_ROUTE_PREFIXES) {
      expect(app).toMatch(new RegExp(
        `import\\s+\\w+\\s+from\\s+['"]\\.\\/pages\\/${routePrefix}['"]`
      ));
    }
  });

  it('precaches the shared manual support helper emitted by the preview QA entry', async () => {
    const config = await readProjectFile('vite.config.js');

    expect(config).toContain("'assets/supportContact-*.js'");
  });

  it('starts install and worker infrastructure only in the administrative branch', async () => {
    const main = await readProjectFile('src/main.jsx');
    const publicStart = main.indexOf('if (isPublicStorePath');
    const adminStart = main.indexOf('} else {', publicStart);
    const publicBranch = main.slice(publicStart, adminStart);
    const adminBranch = main.slice(adminStart);

    expect(publicStart).toBeGreaterThanOrEqual(0);
    expect(adminStart).toBeGreaterThan(publicStart);
    expect(publicBranch).not.toMatch(/installAdminPwaDocument\(|startAdminInstallPromptCapture\(|startAdminServiceWorker\(/);
    expect(publicBranch).toContain('updateExistingAdminWorkerOnPublicRoute()');
    expect(adminBranch).toMatch(/installAdminPwaDocument\(\)[\s\S]*startAdminInstallPromptCapture\(\)[\s\S]*startAdminServiceWorker\(\)/);
  });

  it('mounts the recovery bootstrap before business runtime and keeps the public route isolated', async () => {
    const [main, bootstrap] = await Promise.all([
      readProjectFile('src/main.jsx'),
      readProjectFile('src/components/common/PosApplicationBootstrap.jsx')
    ]);
    const renderStart = main.indexOf('async function renderPosApplication');
    const routeStart = main.indexOf('if (isPublicStorePath');
    const renderPosSource = main.slice(renderStart, routeStart);
    const publicStart = routeStart;
    const adminStart = main.indexOf('} else {', publicStart);
    const publicBranch = main.slice(publicStart, adminStart);
    const staticBootstrapImports = bootstrap.slice(0, bootstrap.indexOf('export const loadPosReadyRuntime'));

    expect(renderStart).toBeGreaterThanOrEqual(0);
    expect(renderPosSource).toContain("import('./services/db/databaseRuntime')");
    expect(renderPosSource).toContain("import('./components/common/PosApplicationBootstrap')");
    expect(renderPosSource).toMatch(/ReactDOM\.createRoot\(rootElement\)\.render\([\s\S]*PosApplicationBootstrap/);
    expect(renderPosSource).not.toMatch(/prepareLocalDatabase\(|import\('\.\/App|posSyncBootstrapAutoCoordinator|productStoreRecoveryGuard/);
    expect(publicBranch).not.toMatch(/databaseRuntime|PosApplicationBootstrap|DatabaseRecoveryGate|App\.jsx/);
    expect(staticBootstrapImports).not.toMatch(/App\.jsx|useAppStore|useProductStore|posSyncBootstrapAutoCoordinator|productStoreRecoveryGuard/);
    expect(bootstrap).toContain("import('../../App.jsx')");
    expect(bootstrap).toContain("import('../../services/sync/posSyncBootstrapAutoCoordinator')");
    expect(bootstrap).toMatch(/recovery\.status !== DATABASE_RECOVERY_STATUS\.READY/);
  });

  it('keeps optional developer diagnostics out of the offline startup contract', async () => {
    const [bootstrap, config] = await Promise.all([
      readProjectFile('src/components/common/PosApplicationBootstrap.jsx'),
      readProjectFile('vite.config.js'),
    ]);

    expect(bootstrap).toContain("lazy(() => import('../debug/DevConsole').catch(");
    expect(bootstrap).toContain('<Suspense fallback={null}>');
    expect(config).not.toContain("'assets/DevConsole-*.{js,css}'");
  });

  itWithAdminBuild('generates a valid Lanzo POS manifest without injecting it into dist HTML', async () => {
    const [html, manifestSource] = await Promise.all([
      readProjectFile('dist/index.html'),
      readProjectFile('dist/manifest.webmanifest'),
    ]);
    const manifest = JSON.parse(manifestSource);

    expect(html.match(/rel=["']manifest/gi) || []).toHaveLength(0);
    expect(manifest).toMatchObject({ name: 'Lanzo POS', scope: '/', start_url: '/', display: 'standalone' });
    expect(manifest.icons).toHaveLength(3);
  });

  itWithStoreBuild('keeps the public standalone build completely PWA-free', async () => {
    const files = await walk('dist-store');
    const joined = files.join('\n');
    const html = await readProjectFile('dist-store/index.html');

    expect(joined).not.toMatch(/(?:^|\/)sw\.js$|workbox-|manifest\.webmanifest/i);
    expect(html).not.toMatch(/rel=["']manifest|beforeinstallprompt|appinstalled|serviceWorker/i);
  });

  it('keeps the legacy bridge pending until explicit activation and avoids forced navigation', async () => {
    const [registration, worker, bridge] = await Promise.all([
      readProjectFile('src/pwa/adminServiceWorker.js'),
      readProjectFile('src/pwa/sw.js'),
      readProjectFile('src/pwa/adminUpgradeBridge.js'),
    ]);

    expect(registration).toMatch(/scope:\s*['"]\/['"]/);
    expect(worker).toMatch(/event\.data\?\.type !== 'SKIP_WAITING'[\s\S]*self\.skipWaiting\(\)/);
    expect(worker).toContain('requestAdminUpgradeBridgeInstall');
    expect(worker).toContain('activateAdminUpgradeBridge');
    expect(bridge).toContain("lanzo-admin-upgrade-bridge-v1");
    expect(bridge).toMatch(/registration\?\.active/);
    expect(bridge).toContain("reason: 'already-completed'");
    expect(bridge).toContain('await clients.claim()');
    expect(bridge).not.toContain('skipWaiting');
    expect(bridge).not.toContain('client.navigate');
  });

  it('uses anchored public, api, and auth exclusions plus explicit NetworkOnly', async () => {
    const [policy, worker] = await Promise.all([
      readProjectFile('src/pwa/publicNavigationPolicy.js'),
      readProjectFile('src/pwa/sw.js'),
    ]);

    expect(policy).toMatch(/\^\\\/api/);
    expect(policy).toMatch(/\^\\\/auth/);
    expect(policy).toMatch(/\^\\\/tienda/);
    expect(policy).toMatch(/\^\\\/conoce-lanzo/);
    expect(worker).toMatch(/isPublicNavigationRequest[\s\S]*new NetworkOnly\(\)/);
  });

  itWithAdminBuild('precaches lazy cash close receipt JavaScript and styles for first offline use', async () => {
    const inventory = await precacheInventory();
    for (const extension of ['.js', '.css']) {
      expect(inventory.files.some(({ url }) => url.startsWith('assets/CashCloseReceiptDialog-') && url.endsWith(extension))).toBe(true);
    }
  });

  itWithAdminBuild('keeps Supplier views and import worker out of startup precache', async () => {
    const [inventory, assets] = await Promise.all([
      precacheInventory(),
      readdir(path.join(projectRoot, 'dist', 'assets')),
    ]);
    const supplierAssets = assets.filter((name) => /^(?:SupplierCatalogPage|supplierImport\.worker)-[^/]+\.(?:js|css)$/.test(name));
    expect(supplierAssets.some((name) => /^SupplierCatalogPage-.*\.js$/.test(name))).toBe(true);
    expect(supplierAssets.some((name) => /^SupplierCatalogPage-.*\.css$/.test(name))).toBe(true);
    expect(supplierAssets.some((name) => /^supplierImport\.worker-.*\.js$/.test(name))).toBe(true);
    expect(supplierAssets.every((name) => !inventory.uniqueUrls.includes(`assets/${name}`))).toBe(true);
  });

  itWithAdminBuild('keeps the reviewed administrative offline precache within the legacy production envelope', async () => {
    const [inventory, manifestSource] = await Promise.all([
      precacheInventory(),
      readProjectFile('dist/manifest.webmanifest'),
    ]);
    const bytes = inventory.files.reduce((total, file) => total + file.bytes, 0);
    const javascriptCount = inventory.files.filter((file) => file.extension === '.js').length;
    const manifest = JSON.parse(manifestSource);

    expect(bytes).toBeLessThanOrEqual(MAX_ADMIN_PRECACHE_BYTES);
    expect(javascriptCount).toBeLessThanOrEqual(MAX_ADMIN_OFFLINE_JAVASCRIPT);
    expect(inventory.urls).toHaveLength(inventory.uniqueUrls.length);
    expect(manifest.icons.some((icon) => icon.src === '/pwa-192x192.png')).toBe(true);
    expect(inventory.uniqueUrls).not.toContain('pwa-192x192.png');
  });

  itWithAdminBuild('precaches the emitted Supabase chunk variants within the existing per-file limit and excludes incident-lab assets', async () => {
    const [inventory, emittedAssets, config] = await Promise.all([
      precacheInventory(),
      walk('dist/assets'),
      readProjectFile('vite.config.js'),
    ]);
    const supabaseAssets = emittedAssets
      .map((asset) => asset.replace(/^dist\//, ''))
      .filter((asset) => /^assets\/(?:vendor_)?supabase-[^/]+\.js$/.test(asset));
    const previewBuildAvailable = existsSync(path.join(projectRoot, 'dist', 'incident-qa.html'));

    expect(supabaseAssets.length).toBeGreaterThan(0);
    expect(config).toContain('assets/{vendor_supabase,supabase}-*.js');
    expect(config).toContain('maximumFileSizeToCacheInBytes: 3 * 1024 * 1024');
    expect(config).not.toMatch(/assets\/\*\.js/);

    for (const asset of supabaseAssets) {
      expect(inventory.uniqueUrls).toContain(asset);
      const { size } = await stat(path.join(projectRoot, 'dist', asset));
      expect(size).toBeLessThanOrEqual(3 * 1024 * 1024);
    }

    if (previewBuildAvailable) {
      expect(supabaseAssets.some((asset) => asset.startsWith('assets/supabase-'))).toBe(true);
    }

    expect(inventory.uniqueUrls.join('\n')).not.toMatch(/incident-qa|IncidentRecoveryQaGallery|IncidentLabBoot|incidentLabAdapters/);
  });

  itWithAdminBuild('loads optional diagnostics on demand while keeping the Local settings route offline-ready', async () => {
    const [settings, inventory, emittedAssets] = await Promise.all([
      readProjectFile('src/pages/SettingsPage.jsx'),
      precacheInventory(),
      walk('dist/assets').then((assets) => assets.map((asset) => asset.replace(/^dist\//, ''))),
    ]);
    const precached = inventory.uniqueUrls.join('\n');

    expect(settings).toContain("lazy(() => import('../components/debug/DbMigrationTester')");
    expect(settings).toContain("lazy(() => import('../components/debug/SystemHealthTester')");
    expect(settings).toContain('Las funciones locales siguen disponibles.');
    expect(settings).toContain("import GeneralSettings from '../components/settings/GeneralSettings'");
    expect(settings).toContain("import OperationalSettings from '../components/settings/OperationalSettings'");
    for (const prefix of ['DbMigrationTester-', 'SystemHealthTester-']) {
      expect(emittedAssets.some((asset) => asset.startsWith(`assets/${prefix}`))).toBe(true);
      expect(precached).not.toMatch(new RegExp(`assets/${prefix}`));
    }
  });

  itWithAdminBuild('loads the cloud-only pharmacy wallet from Fidelización without adding it to the offline shell', async () => {
    const [page, settings, app, manager, inventory, emittedAssets] = await Promise.all([
      readProjectFile('src/pages/PharmacyLoyaltyPage.jsx'),
      readProjectFile('src/components/settings/OperationalSettings.jsx'),
      readProjectFile('src/App.jsx'),
      readProjectFile('src/components/settings/PharmacyWalletSettings.jsx'),
      precacheInventory(),
      walk('dist/assets').then((assets) => assets.map((asset) => asset.replace(/^dist\//, ''))),
    ]);
    const loyaltyPageChunks = emittedAssets.filter((asset) => /^assets\/PharmacyLoyaltyPage-[^/]+\.js$/.test(asset));
    const walletChunks = emittedAssets.filter((asset) => /^assets\/PharmacyWalletSettings-[^/]+\.(?:js|css)$/.test(asset));
    const exclusionManagerChunks = emittedAssets.filter((asset) => /^assets\/LoyaltyExclusionManager-[^/]+\.(?:js|css)$/.test(asset));
    const walletTenderChunks = emittedAssets.filter((asset) => /^assets\/LoyaltyWalletTender-[^/]+\.js$/.test(asset));
    const precached = inventory.uniqueUrls.join('\n');

    expect(page).toContain("import('../components/settings/PharmacyWalletSettings')");
    expect(page).toContain('lazy(() => (');
    expect(page).not.toContain('<Suspense fallback={null}>');
    expect(settings).not.toContain('PharmacyWalletSettings');
    expect(loyaltyPageChunks).toHaveLength(1);
    for (const asset of loyaltyPageChunks) expect(precached).not.toContain(asset);
    expect(walletChunks.some((asset) => asset.endsWith('.js'))).toBe(true);
    expect(walletChunks.some((asset) => asset.endsWith('.css'))).toBe(true);
    for (const asset of walletChunks) expect(precached).not.toContain(asset);
    expect(manager).toContain("lazy(() => import('./LoyaltyExclusionManager')");
    expect(exclusionManagerChunks.some((asset) => asset.endsWith('.js'))).toBe(true);
    expect(exclusionManagerChunks.some((asset) => asset.endsWith('.css'))).toBe(true);
    for (const asset of exclusionManagerChunks) expect(precached).not.toContain(asset);
    expect(walletTenderChunks).toHaveLength(1);
    for (const asset of walletTenderChunks) expect(precached).not.toContain(asset);
    expect(app).toContain("lazyRetry(() => import('./pages/PharmacyLoyaltyPage'), 'PharmacyLoyaltyPage')");
    expect(app).toContain('path={ADMIN_ROUTE_PATHS.loyalty}');
    expect(app).toContain("import SettingsPage from './pages/SettingsPage'");
    expect(precached).toMatch(/assets\/App-.*\.js/);
  });

  itWithAdminBuild('loads the cloud cashier sale mapper only when a cloud sale is submitted', async () => {
    const [cashier, inventory, emittedAssets] = await Promise.all([
      readProjectFile('src/services/salesCloud/salesCloudCashierService.js'),
      precacheInventory(),
      walk('dist/assets').then((assets) => assets.map((asset) => asset.replace(/^dist\//, ''))),
    ]);
    const mapperChunks = emittedAssets.filter((asset) => /^assets\/salesCloudCashierMapper-[^/]+\.js$/.test(asset));
    const precached = inventory.uniqueUrls.join('\n');

    expect(cashier).toContain("await import('./salesCloudCashierMapper')");
    expect(mapperChunks.length).toBeGreaterThan(0);
    for (const asset of mapperChunks) expect(precached).not.toContain(asset);
  });

  itWithAdminBuild('precache covers any emitted Local startup chunks while cloud-only lazy surfaces stay excluded', async () => {
    const inventory = await precacheInventory();
    const emittedAssets = (await walk('dist/assets'))
      .map((file) => file.replace(/^dist\//, ''));
    const joined = inventory.uniqueUrls.join('\n');

    expect(inventory.uniqueUrls).toContain('index.html');
    expect(inventory.uniqueUrls).toContain('manifest.webmanifest');
    expect(joined).toMatch(/assets\/index-.*\.js/);
    expect(joined).toMatch(/assets\/App-.*\.js/);
    expect(emittedAssets.some((asset) => /^assets\/CajaStaffAuditPanel-.*\.js$/.test(asset))).toBe(true);
    expect(joined).not.toMatch(/CajaStaffAuditPanel/);
    expect(joined).toMatch(/assets\/databaseRuntime-.*\.js/);
    expect(joined).toMatch(/assets\/PosApplicationBootstrap-.*\.js/);
    expect(joined).toMatch(/assets\/useMessageStore-.*\.js/);
    expect(joined).toMatch(/assets\/useInventoryCatalogStore-.*\.js/);
    expect(joined).toMatch(/assets\/productStoreRecoveryGuard-.*\.js/);
    expect(joined).not.toMatch(/assets\/DevConsole-.*\.(?:js|css)/);
    expect(emittedAssets.some((asset) => /^assets\/DevConsole-.*\.js$/.test(asset))).toBe(true);
    expect(emittedAssets.some((asset) => /^assets\/DevConsole-.*\.css$/.test(asset))).toBe(true);

    const localStartupPrefixes = [
      'PosPage-',
      'CajaPage-',
      'OrderPage-',
      'ProductsPage-',
      'CustomersPage-',
      'DashboardPage-',
      'SettingsPage-',
      'AboutPage-',
      'vendor_charts-',
      'reportsRepository-',
      'googleDriveService-',
      'useActorRuntimeSnapshot-',
      'useFeatureConfig-',
    ];

    for (const prefix of localStartupPrefixes) {
      const emitted = emittedAssets.filter((asset) => asset.startsWith(`assets/${prefix}`));
      emitted.forEach((asset) => expect(inventory.uniqueUrls).toContain(asset));
    }

    expect(joined).not.toMatch(/EcommerceOrdersPage|CommercialAIAgentsPage|EcommercePortalPage/);
    expect(joined).not.toMatch(/ScannerModal/);
    expect(joined).not.toMatch(/PublicStorePage|PublicStoreHomePage|PublicLanzoLandingPage|PublicOrderTrackingPage/);
    expect(inventory.uniqueUrls).not.toContain('build-info.json');
    expect(inventory.uniqueUrls.some((url) => /^assets\/index\.esm-/.test(url))).toBe(false);
    expect(inventory.uniqueUrls.some((url) => /^assets\/telegramContact-[^.]+\.js$/.test(url))).toBe(false);
    const botWorkers = inventory.uniqueUrls.filter(url => /bot\.worker-.*\.js$/.test(url));
    expect(botWorkers).toHaveLength(1);
    expect(inventory.uniqueUrls.filter(url => /\.worker-/.test(url))).toEqual(botWorkers);
    expect(joined).toMatch(/AssistantBot/); // optional execution, intentional offline availability
    const botWorker = await readProjectFile(`dist/${botWorkers[0]}`);
    expect(botWorker).not.toMatch(/tenantRuntimeRouter|LanzoTenantDirectory|supabaseClient/);
  });

  itWithAdminBuild('keeps public storefront routes outside the administrative precache', async () => {
    const [inventory, main] = await Promise.all([
      precacheInventory(),
      readProjectFile('src/main.jsx'),
    ]);
    const precachedSource = inventory.uniqueUrls
      .filter((url) => /\.(?:js|css)$/.test(url))
      .map((url) => readFile(path.join(projectRoot, 'dist', url), 'utf8'));
    const joined = (await Promise.all(precachedSource)).join('\n');

    expect(main).toContain("const { publicStoreRoutes } = await import('./router/publicStoreRoutes')");
    expect(main).not.toMatch(/import\s+\{\s*publicStoreRoutes\s*\}\s+from\s+['"]\.\/router\/publicStoreRoutes['"]/);
    expect(inventory.uniqueUrls.join('\n')).not.toMatch(/publicStoreRoutes|PublicStore(?:HomePage|Page)|PublicLanzoLandingPage|PublicOrderTrackingPage/);
    expect(joined).not.toMatch(/Enlace de tienda no válido|No pudimos identificar la tienda/);
  });

  it('defines bounded versioned runtime caches and status-200-only writes', async () => {
    const [worker, runtimePolicy] = await Promise.all([
      readProjectFile('src/pwa/sw.js'),
      readProjectFile('src/pwa/adminRuntimeCache.js'),
    ]);

    expect(runtimePolicy).toContain('lanzo-admin-static-v1');
    expect(runtimePolicy).toContain('lanzo-admin-media-v1');
    expect(worker).toMatch(/maxEntries:\s*60/);
    expect(worker).toMatch(/maxEntries:\s*30/);
    expect(worker).toMatch(/maxAgeSeconds:/);
    expect(worker).toMatch(/statuses:\s*\[200\]/);
  });

  it('does not unregister the PWA or broadly clear origin caches from App recovery', async () => {
    const app = await readProjectFile('src/App.jsx');

    expect(app).not.toMatch(/registration\.unregister|getRegistrations\(/);
    expect(app).not.toMatch(/caches\.delete|clearCurrentAdminRuntimeCaches|cleanupObsoleteAdminRuntimeCaches/);
  });

  it('preserves explicit waiting activation in UpdatePrompt without virtual auto registration', async () => {
    const prompt = await readProjectFile('src/components/common/UpdatePrompt.jsx');

    expect(prompt).toContain('activateAdminServiceWorkerUpdate');
    expect(prompt).toContain('workerState.waiting');
    expect(prompt).not.toMatch(/virtual:pwa-register|useRegisterSW/);
  });
});
