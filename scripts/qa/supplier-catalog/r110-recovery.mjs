import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture } from './r110-fixture.mjs';
const { chromium } = await import(
  process.env.UPDATE_QA_PLAYWRIGHT ||
    '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'
);
const url = 'http://localhost:4178/scripts/qa/supplier-catalog/r12-runtime-harness.html';
const output = process.env.SUPPLIER_QA_OUTPUT;
const results = process.env.QA_FAULTS ? JSON.parse(await readFile(output, 'utf8')) : {};
const storage = (page) => page.evaluate(async () => (await navigator.storage.estimate()).usageDetails.indexedDB);
const open = async (context, leases = false) => {
  const page = await context.newPage();
  page.setDefaultTimeout(45000);
  page.on('pageerror', (e) => console.error(e.message));
  await page.goto(url + (leases ? '?leases' : ''));
  await page.waitForFunction(() => window.__supplierR12QA?.ready);
  return page;
};
const lookup = (page) => page.evaluate(() => window.__supplierR12QA.leasePage());
const version = async (page, i) => {
  const result = await lookup(page);
  assert.equal(result.label, 'Última lista publicada');
  const expected = ['12.84', '13.84', 10 + i + '.84'].sort();
  assert.deepEqual(result.prices.slice(0, 3).sort(), expected);
  return result.cursor;
};
const publish = (page) => page.getByRole('button', { name: 'Publicar versión local', exact: true }).click();
const confirm = (page) =>
  page
    .getByText(/Versión .* publicada localmente/)
    .first()
    .waitFor();
async function prepare(page, i) {
  const select = page.locator('.supplier-catalog-import select').first();
  if (i <= 3) {
    await select.selectOption('');
    await page.getByLabel('Nombre del proveedor').fill('Proveedor ' + i);
  } else await select.selectOption({ label: 'Proveedor 1' });
  await page.locator('input[type=file]').setInputFiles(fixture(i));
  await page.getByText(/XLSX validado:/).waitFor();
  await page.getByLabel('Vigencia desde').fill('2026-12-28');
  await page.getByLabel('Vigencia hasta (inclusive)').fill('2030-01-03');
  await page.getByRole('button', { name: 'Validar y preparar lista', exact: true }).click();
  await page.getByRole('heading', { name: 'Revisión antes de publicar' }).waitFor();
  if (i > 3) await page.locator('input[value^="replace:"]').check();
  await page.getByLabel(/Revisé el mapeo/).check();
}
async function fault(page, mode) {
  await page.evaluate((mode) => {
    // Deliberately hold a real transaction in the fault run only.
    const original = IDBObjectStore.prototype.put;
    const getAll = IDBIndex.prototype.getAll;
    window.hit = false;
    if (mode === 'tabs') {
      IDBIndex.prototype.getAll = function (...args) {
        const store = this.objectStore;
        if (
          !window.hit &&
          store.transaction.mode === 'readwrite' &&
          store.transaction.objectStoreNames.contains('supplier_heads') &&
          store.name === 'supplier_bank_3'
        ) {
          window.hit = true;
          const stop = performance.now() + 20000;
          const request = getAll.apply(this, args);
          request.addEventListener(
            'success',
            (e) => {
              e.stopImmediatePropagation();
              const loop = () => {
                if (!window.release && performance.now() < stop) store.get('qa').onsuccess = loop;
                else request.dispatchEvent(new Event('success'));
              };
              loop();
            },
            { once: true, capture: true }
          );
          return request;
        }
        return getAll.apply(this, args);
      };
    } else {
      IDBObjectStore.prototype.put = function (value, ...args) {
        const request = original.call(this, value, ...args);
        const before = mode === 'before' && this.name === 'supplier_price_lists' && value.status === 'published';
        const after = mode === 'after' && this.name === 'supplier_gate' && value.lease === null;
        if (before || after) {
          request.addEventListener('success', () => {
            window.hit = true;
            const stop = performance.now() + 20000;
            const loop = () => {
              if (performance.now() < stop) this.get('qa').onsuccess = loop;
            };
            loop();
          });
        }
        return request;
      };
    }
  }, mode);
}
async function run(mode) {
  const dir = await mkdtemp(join(tmpdir(), 'r110-profile-'));
  const start = () =>
    chromium.launchPersistentContext(dir, { executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
  let context = await start();
  try {
    const page = await open(context);
    for (let i = 1; i <= 3; i++) {
      await prepare(page, i);
      await publish(page);
      await confirm(page);
    }
    const usage = [await storage(page)];
    await version(page, 1);
    await prepare(page, 4);
    const peer = mode === 'tabs' ? await open(context, true) : null;
    const cursor = peer && (await version(peer, 1));
    const frozen = peer && (await open(context, true));
    const cdp = frozen && (await context.newCDPSession(frozen));
    if (frozen) {
      await version(frozen, 1);
      await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
    }
    await fault(page, mode);
    await publish(page);
    await page.waitForFunction(() => window.hit);
    if (mode !== 'tabs') {
      const browser = context.browser();
      const session = await browser.newBrowserCDPSession();
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      const pid = processInfo.find((p) => p.type === 'browser').id;
      assert((await readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0').includes('--user-data-dir=' + dir));
      const disconnected = new Promise((resolve) => browser.once('disconnected', resolve));
      process.kill(pid, 'SIGKILL');
      await disconnected;
      context = await start();
      const recovered = await open(context);
      await version(recovered, mode === 'before' ? 1 : 4);
      const jobs = await recovered.evaluate(() => window.__supplierR12QA.cancellationState());
      assert.equal(jobs.filter((j) => j.list === 'published' && j.rows === 1967).length, 3);
      return {
        signal: 'SIGKILL',
        active: mode === 'before' ? 1 : 4,
        jobs: jobs.map(({ job, list, rows }) => ({ job, list, rows }))
      };
    }
    await version(peer, 1);
    const newcomer = await context.newPage();
    await newcomer.addInitScript(() => {
      window.scope = [];
      const original = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = original.apply(this, args);
        if (tx.objectStoreNames.contains('supplier_heads')) {
          const timing = { count: tx.objectStoreNames.length, mode: tx.mode, start: performance.now() };
          window.scope.push(timing);
          tx.addEventListener('complete', () => (timing.end = performance.now()));
        }
        return tx;
      };
    });
    await newcomer.goto(url + '?leases', { waitUntil: 'commit' });
    await newcomer.waitForFunction(() => window.scope.some((t) => t.count > 10 && !t.end), null, {
      timeout: 10000
    });
    await newcomer.waitForTimeout(1200);
    const pending = await newcomer.evaluate(() => ({
      ready: !!window.__supplierR12QA,
      text: document.body.innerText,
      scope: window.scope
    }));
    assert(!pending.ready && pending.text.includes('Actualizando listas') && !pending.text.includes('.84'));
    await version(peer, 1);
    assert(!(await page.getByText(/Versión .* publicada localmente/).count()));
    await page.evaluate(() => {
      window.release = true;
    });
    await confirm(page);
    await assert.rejects(
      peer.evaluate((c) => window.__supplierR12QA.leasePage(c), cursor),
      /RESET/
    );
    await cdp.send('Page.setWebLifecycleState', { state: 'active' });
    await version(frozen, 4);
    await newcomer.waitForFunction(() => window.__supplierR12QA?.ready);
    await version(newcomer, 4);
    const opened = await newcomer.evaluate(() => window.scope);
    await peer.waitForFunction(() => document.querySelector('#lease-prices').textContent.includes('14.84'));
    await version(peer, 4);
    const lost = await peer.evaluate(async () => {
      const qa = window.__supplierR12QA;
      const read = qa.leasePage().then(
        () => false,
        () => true
      );
      qa.grantStaff();
      qa.grantAdmin();
      return read;
    });
    assert(lost);
    const restored = await peer.evaluate(() => window.__supplierR12QA.access().allowed);
    if (!restored) {
      await peer.reload();
      await peer.waitForFunction(() => window.__supplierR12QA?.access().allowed);
    }
    await version(peer, 4);
    usage.push(await storage(page));
    for (let i = 5; i <= 7; i++) {
      await prepare(page, i);
      await publish(page);
      await confirm(page);
      await version(peer, i);
      usage.push(await storage(page));
    }
    const jobs = await page.evaluate(() => window.__supplierR12QA.cancellationState());
    assert.equal(jobs.filter((j) => j.list === 'published' && j.rows === 1967).length, 3);
    assert.equal(jobs.filter((j) => j.list === 'archived' && j.rows === 1967).length, 4);
    return {
      restoredWithoutReload: restored,
      pending,
      opened,
      oldRead: true,
      newTab: true,
      frozenResume: true,
      staleCursorRejected: true,
      staleActorRejected: lost,
      usage
    };
  } finally {
    await context.close();
    await rm(dir, { recursive: true, force: true });
  }
}
for (const mode of (process.env.QA_FAULTS || 'before,after,tabs').split(',')) {
  console.log(mode);
  results[mode] = await run(mode);
  await writeFile(output, JSON.stringify(results, null, 2) + '\n');
}
