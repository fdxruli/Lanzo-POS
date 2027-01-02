import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const baseDirectory = path.resolve(process.env.SUPPLIER_QA_BASE_DIST || '/tmp/lz-pr2-base/dist-r12-qa');
const candidateDirectory = path.resolve(process.env.SUPPLIER_QA_CANDIDATE_DIST || 'dist-r12-qa');
const outputPath = path.resolve(process.env.SUPPLIER_QA_TRAFFIC_OUTPUT
  || 'docs/reports/SUPPLIER-CATALOG-02-TRAFFIC.json');
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const origin = 'http://127.0.0.1:4181';
let activeDirectory = baseDirectory;
const contentTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

const server = createServer(async (request, response) => {
  const pathname = new URL(request.url || '/', origin).pathname;
  if (pathname.startsWith('/rest/v1/') || pathname.startsWith('/auth/v1/')) {
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
    response.end('[]');
    return;
  }
  const relative = decodeURIComponent(pathname).replace(/^\/+/, '');
  const candidate = path.resolve(activeDirectory, relative || 'index.html');
  if (!candidate.startsWith(`${activeDirectory}${path.sep}`) && candidate !== path.join(activeDirectory, 'index.html')) {
    response.writeHead(403).end('forbidden');
    return;
  }
  let filePath = candidate;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) filePath = path.join(activeDirectory, 'index.html');
  } catch {
    filePath = path.join(activeDirectory, 'index.html');
  }
  try {
    const body = await readFile(filePath);
    response.writeHead(200, { 'content-type': contentTypes[path.extname(filePath)] || 'application/octet-stream' });
    response.end(body);
  } catch {
    response.writeHead(404).end('not found');
  }
});

await new Promise((resolve, reject) => server.listen(4181, '127.0.0.1', resolve).once('error', reject));
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const snapshots = {};
try {
  for (const [name, directory] of [['base', baseDirectory], ['candidate', candidateDirectory]]) {
    activeDirectory = directory;
    await stat(path.join(directory, 'index.html'));
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'allow' });
    const page = await context.newPage();
    const requests = [];
    const blockedExternal = [];
    const pageErrors = [];
    page.on('request', (request) => requests.push(request.url()));
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    await page.route('**/*', async (route) => {
      if (new URL(route.request().url()).origin !== origin) {
        blockedExternal.push(route.request().url());
        await route.abort('blockedbyclient');
        return;
      }
      await route.continue();
    });
    await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(500);
    const resources = await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname));
    const supplierAssetRequests = requests.filter((url) => /\/(?:SupplierCatalogPage|supplierImport\.worker)-[^/]+\.(?:js|css)$/.test(new URL(url).pathname));
    const remoteApiRequests = requests.filter((url) => /\/(?:rest\/v1|auth\/v1)\//.test(new URL(url).pathname));
    snapshots[name] = {
      requestCount: requests.length,
      requestPaths: requests.map((url) => new URL(url).pathname).sort(),
      resourcePaths: resources.sort(),
      supplierAssetRequests,
      remoteApiRequests,
      blockedExternal,
      pageErrors,
      appLoaded: !documentText(await page.locator('body').innerText()).includes('No pudimos mostrar esta sección')
    };
    await context.close();
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

const basePaths = new Set(snapshots.base.remoteApiRequests.map((url) => new URL(url).pathname));
const candidatePaths = new Set(snapshots.candidate.remoteApiRequests.map((url) => new URL(url).pathname));
const report = {
  baseDirectory,
  candidateDirectory,
  externalRequestsBlocked: true,
  noExternalRequests: snapshots.base.blockedExternal.length === 0 && snapshots.candidate.blockedExternal.length === 0,
  supplierStartupAssetsRequested: [
    ...snapshots.base.supplierAssetRequests,
    ...snapshots.candidate.supplierAssetRequests
  ],
  candidateAddedApiPaths: [...candidatePaths].filter((pathname) => !basePaths.has(pathname)),
  snapshots
};
if (!report.noExternalRequests || report.supplierStartupAssetsRequested.length || report.candidateAddedApiPaths.length) {
  throw new Error(`PR2_TRAFFIC_COMPARE_FAILED:${JSON.stringify(report)}`);
}
await import('node:fs/promises').then(({ writeFile }) => writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`));
process.stdout.write(`${JSON.stringify({ outputPath, report }, null, 2)}\n`);

function documentText(value) {
  return String(value || '');
}
