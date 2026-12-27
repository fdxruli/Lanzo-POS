import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const outputDirectory = path.join(root, 'docs/qa/evidence/sales-history-receipt-01');
const origin = 'http://127.0.0.1:5180';
await mkdir(outputDirectory, { recursive: true });

const server = spawn(process.execPath, [
  path.join(root, 'node_modules/vite/bin/vite.js'),
  'preview', '--host', '127.0.0.1', '--port', '5180', '--strictPort',
], { cwd: root, stdio: 'ignore' });
let browser;

try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(origin);
      if (response.ok) { ready = true; break; }
    } catch { /* Preview is still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!ready) throw new Error('Vite preview did not start on port 5180.');

  browser = await chromium.launch({
    headless: true,
    executablePath: '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(String(error?.message || error)));
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    const activeRegistration = registrations.find(registration => (
      registration.active || registration.waiting
    ));
    if (!activeRegistration) return false;
    const names = await caches.keys();
    return names.some(name => name.startsWith('workbox-precache'));
  }, null, { timeout: 180_000 });

  // The first navigation installs the worker but is not controlled by it yet.
  // A second online navigation lets the installed worker take control before
  // we stop the server and verify the offline path.
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, {
    timeout: 60_000,
  });

  const beforeOffline = await page.evaluate(async () => ({
    controller: Boolean(navigator.serviceWorker.controller),
    caches: await caches.keys(),
    rootText: document.querySelector('#root')?.innerText?.slice(0, 160) || '',
  }));
  if (!beforeOffline.caches.some(name => name.startsWith('workbox-precache'))) {
    throw new Error('The Workbox precache was not installed.');
  }

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Preview server did not stop.')), 10_000);
    server.once('exit', () => { clearTimeout(timeout); resolve(); });
    server.kill('SIGTERM');
  });
  await context.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => Boolean(document.querySelector('#root')?.children.length), null, {
    timeout: 60_000,
  });
  const afterOffline = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    rootText: document.querySelector('#root')?.innerText?.slice(0, 240) || '',
    rootChildren: document.querySelector('#root')?.children.length || 0,
  }));
  await page.screenshot({
    path: path.join(outputDirectory, 'offline-shell-desktop-1280.png'),
    fullPage: false,
  });
  const result = {
    browser: 'Chromium',
    previewServerStoppedBeforeOfflineReload: true,
    beforeOffline,
    afterOffline,
    pageErrors,
    scope: 'PWA shell only; no authenticated actor, Dexie sale, or receipt query.',
  };
  await writeFile(path.join(outputDirectory, 'offline-shell-smoke.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  if (!afterOffline.rootChildren || pageErrors.length) process.exitCode = 1;
} finally {
  if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
  await browser?.close();
}
