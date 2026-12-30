import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import react from '@vitejs/plugin-react';
import { createServer as createViteServer } from 'vite';
import { createProductOgHandler } from '../../store/api/og/product.js';

const require = createRequire(import.meta.url);
const playwright = process.env.PRODUCT_SHARE_QA_PLAYWRIGHT
  ? await import(pathToFileURL(process.env.PRODUCT_SHARE_QA_PLAYWRIGHT).href)
  : require('playwright');
const chromiumPath = process.env.PRODUCT_SHARE_QA_CHROMIUM || '/usr/bin/chromium';
const slug = 'tienda-segura';
const shareCode = 'Ab12Cd34Ef56Gh';
const revision = '0123456789abcdef01234567';
const pngBytes = new Uint8Array(1_001);
pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class BrowserAcceptanceImageResponse {
  constructor(_element, options) {
    return new Response(pngBytes, {
      status: options.status,
      headers: { 'content-type': 'image/png' },
    });
  }
}

const product = {
  id: '00000000-0000-4000-8000-000000000001',
  shareCode,
  name: 'Producto de aceptación',
  description: '',
  price: 10,
  currency: 'MXN',
  imageUrl: null,
  isAvailable: true,
  sharingAvailable: true,
  shareRevision: revision,
  configuration: { requiresConfiguration: false },
  stock: { mode: 'status', status: 'available' },
};
const portalClient = {
  async getPortalBySlug() {
    return {
      status: 'ok',
      portal: {
        slug,
        name: 'Tienda de aceptación',
        theme: { primaryColor: '#166534', secondaryColor: '#bef264' },
        logoUrl: null,
      },
    };
  },
  async getPublicProductByShareCode(_portalSlug, candidateCode) {
    if (candidateCode === shareCode) return { status: 'ok', product };
    return { status: 'ok', product: { ...product, sharingAvailable: false } };
  },
};

function start(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function close(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

const storeServer = createServer(async (incoming, outgoing) => {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === 'string') headers.set(name, value);
    }
    headers.set('x-forwarded-host', 'lanzo-store.vercel.app');
    headers.set('x-forwarded-proto', 'https');
    const request = new Request(`http://127.0.0.1:${storeServer.address().port}${incoming.url}`, {
      method: incoming.method,
      headers,
    });
    const result = await handler(request);
    const responseHeaders = Object.fromEntries(result.headers.entries());
    outgoing.writeHead(result.status, responseHeaders);
    outgoing.end(incoming.method === 'HEAD' ? undefined : Buffer.from(await result.arrayBuffer()));
  } catch {
    outgoing.writeHead(500, { 'cache-control': 'no-store' });
    outgoing.end('acceptance server error');
  }
});
const testEnvironment = {
  NODE_ENV: 'test',
  PRODUCT_STATUS_CORS_ORIGINS: '',
  PUBLIC_STORE_ORIGINS: 'https://lanzo-store.vercel.app',
};
const handler = createProductOgHandler({
  portalClient,
  imageLoader: async () => null,
  ImageResponseImpl: BrowserAcceptanceImageResponse,
  environment: testEnvironment,
});

const publicServer = createServer((_request, response) => {
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end('<!doctype html><meta charset="utf-8"><title>Public store CORS QA</title>');
});
const attackerServer = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><meta charset="utf-8"><title>Untrusted origin CORS QA</title>');
});
let browser;
let viteServer;

try {
  const storeOrigin = await start(storeServer);
  const adminPortProbe = createServer();
  const reservedAdminOrigin = await start(adminPortProbe);
  const adminPort = Number(new URL(reservedAdminOrigin).port);
  await close(adminPortProbe);
  viteServer = await createViteServer({
    configFile: false,
    envFile: false,
    root: resolve('scripts/qa/ecommerce-product-share-05'),
    plugins: [react()],
    define: {
      'import.meta.env.VITE_PUBLIC_STORE_ORIGIN': JSON.stringify(storeOrigin),
    },
    server: {
      host: '127.0.0.1',
      port: adminPort,
      strictPort: true,
      hmr: false,
      fs: { allow: [resolve(process.cwd())] },
    },
    logLevel: 'error',
  });
  await viteServer.listen();
  const adminOrigin = `http://127.0.0.1:${adminPort}`;
  const publicOrigin = await start(publicServer);
  const attackerOrigin = await start(attackerServer);
  testEnvironment.PRODUCT_STATUS_CORS_ORIGINS = `${adminOrigin},${publicOrigin}`;

  browser = await playwright.chromium.launch({
    executablePath: chromiumPath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text());
  });
  await page.addInitScript(() => {
    window.__shareCalls = [];
    window.__shareBehavior = 'resolve';
    window.__copiedShareUrl = '';
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async (data) => {
        window.__shareCalls.push({
          userActivation: navigator.userActivation?.isActive === true,
          files: Array.from(data.files || []).map((file) => ({
            name: file.name,
            type: file.type,
            size: file.size,
          })),
          title: data.title,
          text: data.text,
        });
        if (window.__shareBehavior !== 'resolve') {
          if (window.__shareBehavior === 'TypeError') throw new TypeError('file share unsupported');
          throw Object.assign(new Error(window.__shareBehavior), { name: window.__shareBehavior });
        }
      },
    });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: (data) => Array.isArray(data?.files) && data.files.length > 0,
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value) => { window.__copiedShareUrl = value; } },
    });
  });
  const endpoint = `${storeOrigin}/api/og/product?slug=${slug}&shareCode=${shareCode}&rv=${revision}&format=status`;

  await page.goto(`${adminOrigin}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.product-share-menu', { timeout: 5_000 }).catch(async () => {
    throw new Error(JSON.stringify({ body: await page.locator('body').innerText(), pageErrors }));
  });
  await page.locator('.product-share-menu > summary').click();
  await page.getByRole('button', { name: 'Preparar tarjeta para Estado' }).click();
  await page.getByRole('button', { name: 'Compartir imagen preparada' }).waitFor();
  await page.waitForFunction(() => navigator.userActivation?.isActive === false, null, { timeout: 6_500 });
  assert.deepEqual(await page.evaluate(() => window.__shareCalls), [], 'preparation must not consume a second share gesture');

  const failure = await page.evaluate(async (imageUrl) => {
    const deniedUrl = imageUrl.replace('Ab12Cd34Ef56Gh', 'Zz12Cd34Ef56Gh');
    const response = await fetch(deniedUrl, { credentials: 'omit' });
    return { status: response.status, type: response.headers.get('content-type') };
  }, endpoint);
  assert.deepEqual(failure, { status: 503, type: 'image/png' });

  await page.getByRole('button', { name: 'Compartir imagen preparada' }).click();
  await page.getByRole('status').filter({ hasText: 'La hoja de compartir se cerró' }).waitFor();
  const firstShare = await page.evaluate(() => window.__shareCalls[0]);
  assert.equal(firstShare.userActivation, true, 'native share must run in a fresh explicit click');
  assert.equal(firstShare.files[0].type, 'image/png');
  assert.equal(firstShare.files[0].name, 'producto-de-aceptacion-estado.png');
  assert.match(firstShare.text, /\/producto\/producto-de-aceptacion-Ab12Cd34Ef56Gh$/u);
  assert.equal(firstShare.text.includes('00000000-0000-4000-8000-000000000001'), false);
  assert.equal(firstShare.text.includes('rv='), false);

  await page.evaluate(() => { window.__shareBehavior = 'AbortError'; });
  await page.getByRole('button', { name: 'Compartir imagen preparada' }).click();
  await page.getByRole('status').filter({ hasText: 'Cancelaste la compartición' }).waitFor();

  await page.evaluate(() => { window.__shareBehavior = 'TypeError'; });
  await page.getByRole('button', { name: 'Compartir imagen preparada' }).click();
  await page.getByRole('status').filter({ hasText: 'no aceptó compartir el archivo' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Compartir imagen preparada' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Descargar tarjeta PNG' }).count(), 1);

  await page.getByRole('button', { name: 'Actualizar tarjeta de Estado' }).click();
  await page.getByRole('button', { name: 'Compartir imagen preparada' }).waitFor();
  await page.evaluate(() => { window.__shareBehavior = 'NotAllowedError'; });
  await page.getByRole('button', { name: 'Compartir imagen preparada' }).click();
  await page.getByRole('alert').filter({ hasText: 'El navegador bloqueó la hoja de compartir' }).waitFor();

  await page.evaluate(() => { window.__shareBehavior = 'SecurityError'; });
  await page.getByRole('button', { name: 'Compartir imagen preparada' }).click();
  await page.getByRole('alert').filter({ hasText: 'No se pudo compartir la tarjeta' }).waitFor();

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Descargar tarjeta PNG' }).click();
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), 'producto-de-aceptacion-estado.png');
  await page.getByRole('button', { name: 'Copiar enlace para Estado' }).click();
  await page.waitForFunction(() => Boolean(window.__copiedShareUrl));
  const copiedUrl = await page.evaluate(() => window.__copiedShareUrl);
  assert.match(copiedUrl, /\/producto\/producto-de-aceptacion-Ab12Cd34Ef56Gh$/u);
  assert.equal(copiedUrl.includes('00000000-0000-4000-8000-000000000001'), false);
  assert.equal(copiedUrl.includes('rv='), false);

  for (const origin of [publicOrigin]) {
    await page.goto(`${origin}/`);
    const result = await page.evaluate(async (imageUrl) => {
      const response = await fetch(imageUrl, { credentials: 'omit' });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        type: response.headers.get('content-type'),
        signature: Array.from(bytes.slice(0, 8)),
        bytes: bytes.byteLength,
      };
    }, endpoint);
    assert.equal(result.status, 200, `${origin} could not read the status PNG`);
    assert.equal(result.type, 'image/png');
    assert.deepEqual(result.signature, Array.from(pngBytes.slice(0, 8)));
    assert.equal(result.bytes, pngBytes.byteLength);
  }

  await page.goto(`${attackerOrigin}/`);
  const deniedRead = await page.evaluate(async (imageUrl) => {
    try {
      const response = await fetch(imageUrl, { credentials: 'omit' });
      return { readable: true, status: response.status };
    } catch (error) {
      return { readable: false, error: error?.name || 'Error' };
    }
  }, endpoint);
  assert.deepEqual(deniedRead, { readable: false, error: 'TypeError' });

  console.log(JSON.stringify({
    status: 'PASS',
    browser: 'Chromium',
    allowedOrigins: [adminOrigin, publicOrigin],
    deniedOrigin: attackerOrigin,
    componentFetchAndEligibilityErrorReadable: true,
    explicitShareGesture: true,
    cancelIncompatibilityDownloadCopy: true,
    credentials: 'omitted',
    preflight: 'not needed for GET with no non-safelisted headers',
  }));
} finally {
  if (browser) await browser.close();
  await Promise.allSettled([close(publicServer), close(attackerServer), close(storeServer)]);
  if (viteServer) await viteServer.close();
}
