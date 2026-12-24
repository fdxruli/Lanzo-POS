// Isolated, unauthenticated smoke test of the actual built application's gate.
// This does not claim cashier handoff, financial recovery, or PWA acceptance.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = resolve(process.env.DIRECT_QA_DIST || 'dist');
const output = process.env.DIRECT_QA_OUTPUT;
const playwright = process.env.DIRECT_QA_PLAYWRIGHT;
const executablePath = process.env.DIRECT_QA_CHROMIUM;
assert.ok(output && playwright && executablePath, 'Set DIRECT_QA_OUTPUT, DIRECT_QA_PLAYWRIGHT and DIRECT_QA_CHROMIUM');
const { chromium } = await import(pathToFileURL(resolve(playwright)).href);
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const file = resolve(dist, `.${url.pathname === '/' ? '/index.html' : url.pathname}`);
  if (!file.startsWith(dist + sep)) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': mime[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const results = [];
try {
  for (const mode of ['web-locks', 'broadcast-channel']) {
    const context = await browser.newContext();
    try {
      await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
      if (mode === 'broadcast-channel') await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
      const first = await context.newPage();
      await first.goto(origin);
      await first.waitForFunction(() => document.querySelector('#root')?.textContent?.trim().length > 0);
      if (mode === 'web-locks') {
        await first.waitForFunction(async () => (await navigator.locks.query()).held.some(lock => lock.name === 'lanzo_pos_active_window'));
      } else {
        await first.waitForTimeout(1000); // The actual fallback election takes 300 ms.
      }
      const second = await context.newPage();
      await second.goto(origin);
      await second.getByRole('heading', { name: 'Aplicación ya abierta' }).waitFor();
      assert.equal(await first.locator('.single-instance-screen').count(), 0);
      await first.close();
      await second.getByRole('button', { name: 'Reintentar acceso' }).click();
      if (mode === 'web-locks') {
        await second.waitForFunction(async () => (await navigator.locks.query()).held.some(lock => lock.name === 'lanzo_pos_active_window'));
      } else {
        await second.waitForTimeout(1000);
      }
      assert.equal(await second.locator('.single-instance-screen').count(), 0);
      results.push({ mode, duplicateBlocked: true, retryAfterOwnerClosed: true });
    } finally { await context.close(); }
  }
  await writeFile(resolve(output), JSON.stringify({ chromium: browser.version(), origin, results, scope: 'built application gate; no authenticated or financial flow' }, null, 2));
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
  await new Promise(resolveClose => server.close(resolveClose));
}
