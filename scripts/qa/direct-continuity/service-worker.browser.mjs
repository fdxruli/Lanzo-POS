// Two unmodified production builds on one loopback origin. This only tests
// native service-worker replacement without an authenticated financial flow.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const dirs = [process.env.DIRECT_QA_BASE_DIST, process.env.DIRECT_QA_DIST].map(value => value && resolve(value));
const { DIRECT_QA_OUTPUT: output, DIRECT_QA_PLAYWRIGHT: playwright, DIRECT_QA_CHROMIUM: executablePath } = process.env;
assert.ok(dirs.every(Boolean) && output && playwright && executablePath, 'Set both build paths, output, Playwright and Chromium');
const builds = await Promise.all(dirs.map(async dir => JSON.parse(await readFile(resolve(dir, 'build-info.json'), 'utf8'))));
assert.notEqual(builds[0].buildId, builds[1].buildId);
const { chromium } = await import(pathToFileURL(resolve(playwright)).href);
let deployed = 0;
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const file = resolve(dirs[deployed], `.${url.pathname === '/' ? '/index.html' : url.pathname}`);
  if (!file.startsWith(dirs[deployed] + sep)) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': mime[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
  }
  catch { res.writeHead(404).end(); }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const workerBuild = (page, kind) => page.evaluate(async kind => {
  const registration = await navigator.serviceWorker.getRegistration('/');
  const worker = kind === 'waiting' ? registration?.waiting : navigator.serviceWorker.controller;
  if (!worker) return null;
  return new Promise(resolveBuild => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolveBuild(null), 5000);
    channel.port1.onmessage = event => { clearTimeout(timer); resolveBuild(event.data?.buildId || null); };
    worker.postMessage({ type: 'ADMIN_BUILD_INFO' }, [channel.port2]);
  });
}, kind);
try {
  const context = await browser.newContext({ serviceWorkers: 'allow' });
  await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
  let page = await context.newPage();
  await page.goto(origin);
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 });
  assert.equal(await workerBuild(page, 'active'), builds[0].buildId);
  deployed = 1;
  await page.evaluate(async () => (await navigator.serviceWorker.getRegistration('/')).update());
  // The app may already be checking the old deployment. Wait for the exact
  // new worker, not merely a transient waiting registration from that check.
  let waitingBuild = null;
  for (let attempt = 0; attempt < 30 && waitingBuild !== builds[1].buildId; attempt += 1) {
    waitingBuild = await workerBuild(page, 'waiting');
    if (waitingBuild !== builds[1].buildId) await new Promise(done => setTimeout(done, 500));
  }
  if (!waitingBuild) console.error('Worker state:', await page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration('/');
    return { active: r?.active?.state, waiting: r?.waiting?.state, installing: r?.installing?.state, controller: navigator.serviceWorker.controller?.state, url: location.href };
  }));
  assert.equal(waitingBuild, builds[1].buildId);
  assert.equal(await workerBuild(page, 'active'), builds[0].buildId);
  await page.close();
  await new Promise(done => setTimeout(done, 1500));
  page = await context.newPage();
  await page.goto(origin);
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 60000 });
  assert.equal(await workerBuild(page, 'active'), builds[1].buildId);
  const expectedEntry = (await readFile(resolve(dirs[1], 'index.html'), 'utf8')).match(/src="([^"]+\.js)"/)?.[1];
  assert.ok(expectedEntry);
  assert.equal(await page.locator(`script[src="${expectedEntry}"]`).count(), 1);
  await page.reload();
  assert.equal(await workerBuild(page, 'active'), builds[1].buildId);
  await writeFile(resolve(output), JSON.stringify({ chromium: browser.version(), origin, builds, waitingObserved: true, activeAfterClosingOldClient: builds[1].buildId, reloaded: true, scope: 'unauthenticated native worker replacement; no payment or guarded update flow' }, null, 2));
  console.log('Real worker A → B activated and reloaded; financial flows not covered');
  await context.close();
} finally {
  await browser.close();
  await new Promise(done => server.close(done));
}
