import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const origin = process.env.SUPPLIER_QA_BASE_URL || 'http://127.0.0.1:4178';
const playwrightPath = process.env.UPDATE_QA_PLAYWRIGHT
  || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs';
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [];
const samples = [];

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => process.stderr.write(`[atomic-chromium] ${message.text()}\n`));
  await page.goto(`${origin}/scripts/qa/supplier-catalog/r12-runtime-harness.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__supplierR12QA?.ready === true, null, { timeout: 60_000 });

  for (const phase of ['ready', 'publish']) {
    for (const mutation of ['price', 'compensated-delete-insert']) {
      const sample = await page.evaluate(({ phase: nextPhase, mutation: nextMutation }) => (
        window.__supplierR12QA.runR2AtomicOfferCommitRace({ phase: nextPhase, mutation: nextMutation })
      ), { phase, mutation });
      samples.push(sample);
      assertAtomicBoundary(sample.boundary, `${phase}/${mutation}`);
      assert.equal(sample.writerWasBlockedBeforeCommit, true, `${phase}/${mutation}: second Dexie writer crossed the commit barrier`);
      assert.equal(sample.beforeMutation.priceAmount, phase === 'publish' ? '9.00' : '10.00');
      if (phase === 'ready') {
        assert.equal(sample.beforeMutation.jobStatus, 'ready');
        assert.equal(sample.beforeMutation.listStatus, 'staging');
        assert.equal(sample.beforeMutation.previousStatus, 'published');
        assert.equal(sample.mutationApplied, false);
        assert.equal(sample.publishAfterReady, null);
        assert.equal(sample.final.previousStatus, 'published', `${phase}/${mutation}: stale review archived the previous list`);
        assert.equal(sample.final.listStatus, 'staging');
        assert.equal(sample.final.priceAmount, '10.00');
      } else {
        assert.equal(sample.beforeMutation.jobStatus, 'completed');
        assert.equal(sample.beforeMutation.listStatus, 'published');
        assert.equal(sample.beforeMutation.previousStatus, 'archived');
        assert.equal(sample.mutationApplied, false, `${phase}/${mutation}: writer changed a published offer`);
        assert.equal(sample.final.priceAmount, '9.00');
      }
      assert.equal(sample.final.count, 2, `${phase}/${mutation}: compensated mutation changed offer count`);
    }
  }

  const correction = await page.evaluate(() => window.__supplierR12QA.runR2ConcurrentCorrection());
  samples.push({ phase: 'correction', ...correction });
  assertAtomicBoundary(correction.boundary, 'correction');
  assert.equal(correction.correctionBlockedBeforeCommit, true);
  assert.equal(correction.firstReadyStatus, 'ready');
  assert.deepEqual(correction.correction, { barcode: '000000000099', barcodeState: 'valid' });
  assert.equal(correction.statusAfterCorrection, 'staging');
  assert.equal(correction.finalStatus, 'ready');
  assert.equal(correction.evidenceDigestChanged, true);
  assert.deepEqual(errors, []);

  const report = { result: 'PASS', browser: 'Chromium', secondConnection: 'Dexie',
    barrier: 'after offer inspection and status writes, before RW transaction completion', races: samples, pageErrors: errors };
  const outputPath = resolve(process.env.SUPPLIER_R2_ATOMIC_OUTPUT
    || 'docs/reports/SUPPLIER-CATALOG-02-R2-atomic-accreditation.json');
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ ...report, outputPath }, null, 2)}\n`);
} finally {
  await browser.close();
}

function assertAtomicBoundary(boundary, label) {
  assert.equal(boundary.mode, 'rw', `${label}: offer accreditation is not in a readwrite transaction`);
  assert.equal(boundary.insideTransaction, true, `${label}: barrier is outside the transaction`);
  for (const store of ['supplier_price_lists', 'supplier_import_jobs', 'supplier_price_offers', 'suppliers']) {
    assert.ok(boundary.stores.includes(store), `${label}: atomic transaction omits ${store}`);
  }
}
