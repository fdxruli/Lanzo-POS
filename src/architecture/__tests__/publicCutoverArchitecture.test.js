// @vitest-environment node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
const readProjectFile = (relativePath) => readFile(path.join(projectRoot, relativePath), 'utf8');

describe('ECOM.PUBLIC.CUTOVER.1 architecture', () => {
  it('centralizes both production origins and Vite overrides', async () => {
    const source = await readProjectFile('src/config/publicOrigins.js');
    expect(source).toContain('https://lanzo-store.vercel.app');
    expect(source).toContain('https://lanzo-pos.vercel.app');
    expect(source).toContain('VITE_PUBLIC_STORE_ORIGIN');
    expect(source).toContain('VITE_ADMIN_APP_ORIGIN');
  });

  it('uses the central builder for every administrative store action', async () => {
    const administrativeStoreFiles = [
      'src/components/ecommerce/EcommercePortalSettings.jsx',
      'src/components/ecommerce/EcommerceBusinessInformationPanel.jsx'
    ];
    const [settingsSource, informationSource] = await Promise.all(
      administrativeStoreFiles.map(readProjectFile)
    );
    const administrativeStoreSource = [settingsSource, informationSource].join('\n');

    expect(settingsSource).toContain('buildPublicStoreUrl(portal.slug)');
    expect(settingsSource).toContain('reservedLink={reservedLink}');
    expect(settingsSource).toContain('navigator.share');
    expect(settingsSource).toContain('copyTextWithFallback(reservedLink)');
    expect(informationSource).toContain('href={reservedLink}');
    expect(informationSource).toContain('<PublicStoreQrCode value={reservedLink}');
    expect(informationSource).toContain('href={whatsappShareUrl}');
    expect(administrativeStoreSource).not.toMatch(
      /(?:window|globalThis)\.location(?:\?\.|\.)origin[^;\n]*\/tienda/
    );
    expect(administrativeStoreSource).not.toMatch(/[`'"]\/tienda\/\$\{/);
  });

  it('uses the central tracking builder after checkout', async () => {
    const source = await readProjectFile('src/components/ecommerce/public/PublicOrderConfirmation.jsx');
    expect(source).toContain('buildPublicTrackingUrl(slug, trackingToken)');
    expect(source).not.toContain('globalThis.location?.origin');
    expect(source).toContain('appendPublicTrackingToWhatsappUrl');
  });

  it('uses the administrative origin for landing acquisition CTAs', async () => {
    const source = await readProjectFile('src/pages/PublicLanzoLandingPage.jsx');
    expect(source).toContain('buildAdminWelcomeUrl()');
    expect(source).not.toContain('href="/?welcome=1"');
  });

  it('loads the public router only in the public navigation branch', async () => {
    const source = await readProjectFile('src/main.jsx');
    const publicBranchStart = source.indexOf('if (isPublicStorePath(window.location.pathname))');
    const adminBranchStart = source.indexOf('} else {', publicBranchStart);
    const publicBranch = source.slice(publicBranchStart, adminBranchStart);

    expect(publicBranchStart).toBeGreaterThanOrEqual(0);
    expect(adminBranchStart).toBeGreaterThan(publicBranchStart);
    expect(source).toContain("const { publicStoreRoutes } = await import('./router/publicStoreRoutes')");
    expect(source).not.toMatch(/import\s+\{\s*publicStoreRoutes\s*\}\s+from\s+['"]\.\/router\/publicStoreRoutes['"]/);
    expect(publicBranch).toContain('renderPublicStore().catch');
    expect(publicBranch).toContain('updateExistingAdminWorkerOnPublicRoute()');
    expect(publicBranch).not.toMatch(/installAdminPwaDocument\(|startAdminInstallPromptCapture\(|startAdminServiceWorker\(/);
  });

  it('preserves all public route registrations', async () => {
    const source = await readProjectFile('src/router/publicStoreRoutes.jsx');
    expect(source).toContain("path: '/:slug/pedido/:trackingToken'");
    expect(source).toContain("path: '/:slug'");
    expect(source).toContain("path: '/tienda/:slug/pedido/:trackingToken'");
    expect(source).toContain("path: '/tienda/:slug'");
    expect(source).toContain("path: '/tienda'");
    expect(source).toContain("path: '/conoce-lanzo'");
  });

  it('adds no administrative redirect and keeps static files outside the legacy SPA fallback', async () => {
    const config = JSON.parse(await readProjectFile('vercel.json'));
    expect(config.redirects || []).toEqual([]);
    const fallback = config.rewrites.find(({ destination }) => destination === '/index.html');
    expect(fallback?.source).toContain('(?!assets/');
    expect(fallback?.source).toContain('sw\\.js$');
    expect(fallback?.source).toContain('workbox-');
  });

  it('keeps the public deployment ordered routes and canonical trailing slash policy', async () => {
    const config = JSON.parse(await readProjectFile('store/vercel.json'));

    expect(config).not.toHaveProperty('rewrites');
    expect(config).not.toHaveProperty('trailingSlash');
    expect(Array.isArray(config.routes)).toBe(true);

    const canonical = config.routes.find((route) => (
      route.src === '^/(.*)/$'
      && route.status === 308
      && route.headers?.Location === '/$1'
    ));
    expect(canonical?.headers?.['X-Robots-Tag']).toBe('noindex, nofollow, noarchive');

    const filesystem = config.routes.findIndex((route) => route.handle === 'filesystem');
    const root = config.routes.findIndex((route) => route.src === '^/$' && route.dest === '/home.html');
    const legacyTracking = config.routes.findIndex(
      (route) => route.src === '^/tienda/([^/]+)/pedido/([^/]+)$' && route.dest === '/index.html'
    );
    const shortTracking = config.routes.findIndex(
      (route) => route.dest === '/index.html' && route.src.includes('/pedido/([^/]+)$')
    );
    const legacyStore = config.routes.findIndex(
      (route) => route.src === '^/tienda/([a-z0-9][a-z0-9-]{1,62}[a-z0-9])$' && route.status === 308
    );
    const dynamicStore = config.routes.findIndex(
      (route) => route.dest === '/api/store-page?slug=$1' && route.src.includes('([^/]+)$')
    );
    const knownPublicRoutes = config.routes.findIndex(
      (route) => route.src === '^/(?:tienda|conoce-lanzo)$' && route.dest === '/index.html'
    );
    const fallback = config.routes.findIndex(
      (route) => route.dest === '/index.html' && route.src.includes('(?!(?:api|assets)')
    );

    expect(root).toBeGreaterThanOrEqual(0);
    expect(filesystem).toBeGreaterThan(root);
    expect(legacyTracking).toBeGreaterThan(filesystem);
    expect(shortTracking).toBeGreaterThan(filesystem);
    expect(legacyStore).toBeGreaterThan(legacyTracking);
    expect(dynamicStore).toBeGreaterThan(legacyStore);
    expect(knownPublicRoutes).toBeGreaterThan(dynamicStore);
    expect(fallback).toBeGreaterThan(knownPublicRoutes);

    const fallbackSource = config.routes[fallback]?.src || '';
    for (const reserved of [
      '(?:api|assets)',
      '(?:home|index)',
      'robots',
      'sw\\.js',
      'manifest\\.webmanifest',
      'workbox-',
      '\\.env',
      'package',
      'vite\\.store\\.config',
      'vercel\\.json',
      'src(?:/|$)',
      '_src(?:/|$)'
    ]) {
      expect(fallbackSource).toContain(reserved);
    }
    expect(config.routes[dynamicStore].src).toContain('conoce-lanzo');
    expect(config.routes[dynamicStore].src).toContain('tienda');
  });

  it('keeps public paths in the administrative Service Worker denylist', async () => {
    const source = await readProjectFile('src/pwa/publicNavigationPolicy.js');
    expect(source).toMatch(/\^\\\/tienda/);
    expect(source).toMatch(/\^\\\/conoce-lanzo/);
  });

  it('keeps the standalone public build free of PWA configuration', async () => {
    const source = await readProjectFile('vite.store.config.js');
    expect(source).not.toMatch(/VitePWA|workbox|manifest\.webmanifest|serviceWorker/);
    expect(source).toMatch(/publicDir:\s*false/);
  });

  it('keeps administrative order navigation relative', async () => {
    const [navbar, orderSummary] = await Promise.all([
      readProjectFile('src/components/layout/Navbar.jsx'),
      readProjectFile('src/components/pos/OrderSummary.jsx')
    ]);
    expect(navbar).toContain("to: '/pedidos-online'");
    expect(orderSummary).toContain('navigate(`/pedidos-online?order=');
  });

  it('does not add a public PWA entry point or administrative import to main-store', async () => {
    const source = await readProjectFile('src/main-store.jsx');
    expect(source).not.toMatch(/App\.jsx|VitePWA|virtual:pwa-register|serviceWorker/);
    expect(source).toContain("from './router/publicStoreRoutes'");
  });
});
