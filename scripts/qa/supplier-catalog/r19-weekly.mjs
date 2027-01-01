import assert from 'node:assert/strict';

const p95 = (values) =>
  values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] : null;
const stats = (rows) =>
  Object.fromEntries(
    ['code', 'name', 10, 50].map((kind) => {
      const samples = rows.filter((r) => r.kind === kind);
      return [
        kind,
        {
          count: samples.length,
          p95: p95(samples.map((r) => r.ms)),
          max: Math.max(0, ...samples.map((r) => r.ms)),
          first: p95(samples.map((r) => r.first)),
          next: p95(samples.map((r) => r.next))
        }
      ];
    })
  );

// R18's real React importer, three published providers, overlapping replacement.
export async function measureGeneration({
  page,
  cpu,
  button,
  prepare,
  stable,
  setPhase,
  heap,
  history,
  review,
  snapshot
}) {
  const storage = () =>
    page.evaluate(async () => {
      const estimate = await navigator.storage.estimate();
      return { usage: estimate.usage, idb: estimate.usageDetails?.indexedDB };
    });
  const memory = [await heap()];
  const before = await storage();
  const single = async (version) => {
    const row = await page.evaluate(() => window.__supplierR12QA.generationQuery(1, 'code'));
    assert.equal(row.version, version);
  };
  await single(1);
  const reader =
    process.env.SUPPLIER_MODE === 'diagnostic'
      ? page.workers().find((w) => w.url().includes('r18-read.worker'))
      : null;
  if (process.env.SUPPLIER_MODE === 'diagnostic') {
    assert(reader);
    await reader.evaluate(() => {
      self.headTrace = [];
      const original = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function (...args) {
        const start = performance.timeOrigin + performance.now();
        const request = original.apply(this, args);
        if (this.name === 'supplier_heads') {
          const stores = Array.from(this.transaction.objectStoreNames);
          request.addEventListener('success', () =>
            self.headTrace.push({ stores, start, end: performance.timeOrigin + performance.now() })
          );
        }
        return request;
      };
    });
  }
  await setPhase('cancel-import');
  await prepare(4);
  await page.getByText(/filas guardadas en preparación local/).waitFor();
  await button('Cancelar importación').click();
  const cancel = await stable(1);
  await single(1);
  const measure = async (phase, action, version) => {
    const start = await setPhase(phase);
    let done = false;
    const rows = [];
    const sample = async () => {
      for (let i = 0; i < 20 || !done; i++) {
        if (i >= 150) throw Error('EXCESSIVE_SAMPLES');
        const group = await page.evaluate(
          (n) => Promise.all(['code', 'name', 10, 50].map((k) => window.__supplierR12QA.generationQuery(n, k))),
          i + 1
        );
        if (version) assert(group.every((row) => row.version === version));
        rows.push(...group);
        if (!action && i === 19) break;
      }
    };
    const finish = async () => {
      try {
        if (action) await action();
        return await page.evaluate(() => performance.now());
      } finally {
        done = true;
      }
    };
    const [end] = await Promise.all([finish(), sample()]);
    // Never dilute the active window with requests issued after completion.
    return {
      start,
      end,
      ms: end - start,
      stats: stats(action ? rows.filter((row) => row.start < end) : rows),
      rows
    };
  };
  const idle = await measure('published', null, 1);
  await setPhase('analysis');
  const analysisStart = await page.evaluate(() => performance.now());
  await prepare(4);
  await button('Cancelar importación').waitFor();
  const prepareStarted = await page.evaluate(() => window.prepareStarted);
  const lastBatch = page.getByText(/1967 filas guardadas en preparación local/).first();
  let staged;
  let turnMs;
  const update = await measure(
    'staging',
    async () => {
      await Promise.all([
        lastBatch.waitFor().then(async () => {
          staged = await setPhase('review');
        }),
        review.waitFor(),
        page.locator('#typing-probe').pressSequentially('farmacia1234', { delay: 30 }),
        (async () => {
          const t = await page.evaluate(() => performance.now());
          await history.getByRole('button', { name: 'Siguiente' }).click();
          await history.getByText('Página 2', { exact: true }).waitFor();
          turnMs = (await page.evaluate(() => performance.now())) - t;
        })()
      ]);
    },
    1
  );
  const ready = await storage();
  memory.push(await heap());
  await page.locator('input[value^="replace:"]').check();
  await page.getByLabel(/Revisé el mapeo/).check();
  const publish = await measure('activation', async () => {
    await button('Publicar versión local').click();
    await page
      .getByText(/Versión .* publicada localmente/)
      .first()
      .waitFor();
  });
  await setPhase('after');
  await single(4);
  const current = await snapshot();
  assert.equal(current.filter((j) => j.list === 'published' && j.rows === 1967).length, 3);
  assert.equal(current.filter((j) => j.list === 'archived' && j.rows === 1967).length, 1);
  const after = await storage();
  memory.push(await heap());
  await page.waitForTimeout(300);
  const timing = await page.evaluate(() => window.timing);
  const active = timing.tasks.filter((t) => t.phase !== 'idle');
  const max = (rows) => Math.max(0, ...rows.map((r) => r.ms));
  const result = {
    cpu,
    analysisMs: prepareStarted - analysisStart,
    stagingMs: staged - prepareStarted,
    reviewMs: update.end - staged,
    publishMs: publish.ms,
    turnMs,
    cancelMs: cancel.ms,
    heapBytes: memory,
    storage: { before, ready, after },
    taskCount: active.length,
    maxTaskMs: max(active),
    idleMaxMs: max(timing.tasks.filter((t) => t.phase === 'idle')),
    frameGapMs: max(timing.gaps.filter((t) => t.phase !== 'idle')),
    interactionP95: Object.fromEntries(['inputs', 'clicks'].map((k) => [k, p95(timing[k].map((t) => t.ms))])),
    cancelPaintMs: timing.clicks.filter((t) => t.phase === 'cancel-import').at(-1)?.ms,
    idle,
    update,
    publish,
    timing
  };
  if (reader) {
    result.headTrace = await reader.evaluate(() => self.headTrace);
    result.writeTrace = await page.evaluate(() => window.writeTrace);
  }
  console.log(cpu, result.maxTaskMs, update.stats, publish.stats);
  return result;
}
