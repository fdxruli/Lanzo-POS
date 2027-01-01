import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fixture } from './r110-fixture.mjs';
const { chromium } = await import(
  process.env.UPDATE_QA_PLAYWRIGHT ||
    '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'
);
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://localhost:4178';
const output = process.env.SUPPLIER_QA_OUTPUT;
const rates = (process.env.SUPPLIER_QA_CPU_RATES || '4,6').split(',').map(Number);
const p95 = (values) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const metrics = (samples) =>
  Object.fromEntries(Object.keys(samples[0]).map((k) => [k, p95(samples.map((s) => s[k]))]));
const scenarios = [];
const external = new Set();
const isolate = process.env.SUPPLIER_GENERATION_QA === '1';
const files = [1, 2, 3, 4].map(fixture);
const disk = process.env.SUPPLIER_QA_DISK === '1' ? await mkdtemp(join(tmpdir(), 'supplier-qa-')) : null;
try {
  if (disk) {
    for (const [index, file] of files.entries()) {
      const path = join(disk, file.name);
      await writeFile(path, file.buffer);
      files[index] = path;
    }
  }
  for (const cpu of rates) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    if (isolate)
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (/^https?:$/.test(url.protocol) && url.origin !== new URL(origin).origin) external.add(url.origin);
      });
    page.setDefaultTimeout(60000);
    page.on('pageerror', (e) => console.error(e.message));
    const cdp = await context.newCDPSession(page);
    await page.goto(origin + '/scripts/qa/supplier-catalog/r12-runtime-harness.html');
    const button = (name) => page.getByRole('button', { name, exact: true });
    const supplier = page.locator('.supplier-catalog-import select').first();
    const review = page.getByRole('heading', { name: 'Revisión antes de publicar' });
    const prepare = async (i) => {
      if (disk)
        await page.locator('input[type=file]').evaluate((input) => {
          input.value = '';
        });
      await page.locator('input[type=file]').setInputFiles(files[i - 1]);
      await page.getByText(/XLSX validado:/).waitFor();
      await page.getByLabel('Vigencia desde').fill(isolate ? '2026-12-28' : i === 4 ? '2027-01-04' : '2026-12-28');
      await page
        .getByLabel('Vigencia hasta (inclusive)')
        .fill(isolate ? '2030-01-03' : i === 4 ? '2027-01-10' : '2027-01-03');
      if (isolate && i === 4)
        await page.evaluate(() => {
          window.prepareStarted = performance.now();
        });
      await button('Validar y preparar lista').click();
    };
    for (let i = 1; i <= 3; i++) {
      await supplier.selectOption('');
      await page.getByLabel('Nombre del proveedor').fill('Proveedor ' + i);
      await prepare(i);
      await review.waitFor();
      await page.getByLabel(/Revisé el mapeo/).check();
      await button('Publicar versión local').click();
      await page
        .getByText(/Versión .* publicada localmente/)
        .first()
        .waitFor();
      await supplier
        .locator('option')
        .filter({ hasText: 'Proveedor ' + i })
        .waitFor({ state: 'attached' });
    }
    const snapshot = () => page.evaluate(() => window.__supplierR12QA.cancellationState());
    const prior = await snapshot();
    assert.equal(prior.length, 3);
    assert(prior.every((j) => j.job === 'completed' && j.rows === 1967 && j.list === 'published'));
    await supplier.selectOption({ label: 'Proveedor 1' });
    await button('Consultar').click();
    const history = page.locator('.supplier-catalog-offers');
    await history.waitFor();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
    console.log('Ready', cpu);
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'typing-probe';
      input.setAttribute('aria-label', 'Sonda de escritura QA');
      document.body.appendChild(input);
      window.phase = 'idle';
      window.timing = { tasks: [], inputs: [], clicks: [], gaps: [] };
      new PerformanceObserver((list) => {
        for (const e of list.getEntries())
          window.timing.tasks.push({ phase: window.phase, ms: e.duration, at: e.startTime });
      }).observe({ type: 'longtask' });
      let last = performance.now();
      const frame = (now) => {
        if (now - last > 50) window.timing.gaps.push({ phase: window.phase, ms: now - last });
        last = now;
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      for (const type of ['input', 'click'])
        document.addEventListener(
          type,
          (e) => {
            if (type === 'input' && e.target !== input) return;
            const phase = window.phase;
            if (type === 'click' && /Descartar preparación|Cancelar importación/.test(e.target.textContent))
              window.discardAt = e.timeStamp;
            requestAnimationFrame(() =>
              requestAnimationFrame(() => {
                window.timing[type + 's'].push({ phase, ms: performance.now() - e.timeStamp });
              })
            );
          },
          true
        );
    });
    if (process.env.SUPPLIER_MODE === 'diagnostic')
      await page.evaluate(() => {
        window.readTrace = [];
        window.writeTrace = [];
        // Dexie may retain the database transaction factory. Observe the
        // first request against the offer store, then that same tx's end.
        const seen = new WeakSet();
        for (const [prototype, operation] of [
          [IDBObjectStore.prototype, 'add'],
          [IDBIndex.prototype, 'getAll']
        ]) {
          const original = prototype[operation];
          prototype[operation] = function (...args) {
            const store = this.objectStore ?? this;
            const tx = store.transaction;
            if (
              /^supplier_(price_offers|bank_[0-3])$/.test(store.name) &&
              tx.mode === 'readwrite' &&
              !seen.has(tx)
            ) {
              seen.add(tx);
              const timing = {
                phase: window.phase,
                stores: Array.from(tx.objectStoreNames),
                operation,
                start: performance.timeOrigin + performance.now()
              };
              tx.addEventListener('complete', () => {
                timing.end = performance.timeOrigin + performance.now();
                window.writeTrace.push(timing);
              });
            }
            return original.apply(this, args);
          };
        }
      });
    const trace =
      process.env.SUPPLIER_MODE === 'main-trace'
        ? await (await import('./r110-trace.mjs')).traceMain(cdp, page)
        : null;
    const setPhase = (phase) =>
      page.evaluate(
        ([p, diagnose]) => {
          if (diagnose) performance.mark('supplier-' + p);
          window.phase = p;
          return performance.now();
        },
        [phase, Boolean(trace)]
      );
    const heap = () => page.evaluate(() => performance.memory.usedJSHeapSize);
    const heapBytes = [await heap()];
    await page.waitForTimeout(5000);
    const stable = async (expected) => {
      const stop = await page.evaluate(async (expected) => {
        while (performance.now() - window.discardAt < 30000) {
          const state = await window.__supplierR12QA.cancellationState();
          if (state.filter((j) => j.job === 'cancelled' && !j.list && !j.rows).length === expected)
            return { ms: performance.now() - window.discardAt, state };
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw Error('CANCEL_TIMEOUT');
      }, expected);
      await page.waitForTimeout(500);
      assert.deepEqual(await snapshot(), stop.state);
      assert.deepEqual(
        stop.state.filter((j) => j.job === 'completed'),
        prior
      );
      return stop;
    };
    if (isolate) {
      const { measureGeneration } = await import('./r19-weekly.mjs');
      scenarios.push(
        await measureGeneration({ page, cpu, button, prepare, stable, setPhase, heap, history, review, snapshot })
      );
      if (trace) scenarios.at(-1).mainTrace = await trace();
      await writeFile(output, JSON.stringify({ scenarios, external: [...external] }, null, 2) + '\n');
      await context.close();
      continue;
    }
    await setPhase('cancel-import');
    await prepare(4);
    await page.getByText(/filas guardadas en preparación local/).waitFor();
    await button('Cancelar importación').click();
    const cancel = await stable(1);
    await page.evaluate(() => window.__supplierR12QA.weeklyQuery(1));
    const start = await setPhase('analysis');
    await prepare(4);
    await button('Cancelar importación').waitFor();
    const staged = await setPhase('staging');
    const previous = async (n) => page.evaluate((n) => window.__supplierR12QA.weeklyQuery(n), n);
    const type = () => page.locator('#typing-probe').pressSequentially('farmacia1234', { delay: 30 });
    const during = [];
    const searchDuring = async () => {
      for (let n = 1; n <= 20; n++) during.push(await previous(n));
    };
    const turn = async (root, n) => {
      const before = await page.evaluate(() => performance.now());
      await root.getByRole('button', { name: 'Siguiente' }).click();
      await root.getByText(new RegExp('Página ' + n + '( |$)')).waitFor();
      return (await page.evaluate(() => performance.now())) - before;
    };
    const [, , historyTurnMs, ready] = await Promise.all([
      searchDuring(),
      type(),
      turn(history, 2),
      review.waitFor().then(() => setPhase('review'))
    ]);
    heapBytes.push(await heap());
    const reviewTurnMs = await turn(page.locator('.supplier-catalog-review'), 2);
    await type();
    const samples = { exact: [], miss: [], page10: [], page50: [] };
    for (let i = 1; i <= 20; i++) {
      samples.exact.push(await previous(i));
      const miss = await page.evaluate(() => window.__supplierR12QA.query('999999999999', 'Inexistente'));
      assert.equal(miss.exactCount + miss.nameCount, 0);
      samples.miss.push({ barcodeMs: miss.barcodeMs, nameMs: miss.nameMs });
      for (const size of [10, 50])
        samples['page' + size].push(
          await page.evaluate((size) => window.__supplierR12QA.weeklyQuery(1, size), size)
        );
    }
    heapBytes.push(await heap());
    await setPhase('discard');
    await button('Descartar preparación').click();
    const stop = await stable(2);
    await previous(1);
    heapBytes.push(await heap());
    const timing = await page.evaluate(() => window.timing);
    const active = timing.tasks.filter((t) => t.phase !== 'idle');
    const max = (rows) => Math.max(0, ...rows.map((r) => r.ms));
    const result = {
      cpu,
      analysisMs: staged - start,
      stagingToReviewMs: ready - staged,
      historyTurnMs,
      reviewTurnMs,
      cancelImportMs: cancel.ms,
      stopMs: stop.ms,
      heapBytes,
      taskCount: active.length,
      maxTaskMs: max(active),
      idleMaxMs: max(timing.tasks.filter((t) => t.phase === 'idle')),
      gapMs: max(timing.gaps.filter((t) => t.phase !== 'idle')),
      interactionP95: Object.fromEntries(['inputs', 'clicks'].map((k) => [k, p95(timing[k].map((t) => t.ms))])),
      p95: Object.fromEntries(Object.entries({ during, ...samples }).map(([k, v]) => [k, metrics(v)])),
      timing,
      during,
      samples
    };
    if (process.env.SUPPLIER_MODE === 'diagnostic')
      result.trace = await page.evaluate(() => ({ reads: window.readTrace, writes: window.writeTrace }));
    scenarios.push(result);
    console.log(cpu, result.maxTaskMs, result.p95);
    await writeFile(output, JSON.stringify({ scenarios }, null, 2) + '\n');
    await context.close();
  }
} finally {
  await browser.close();
  if (disk) await rm(disk, { recursive: true, force: true });
}
