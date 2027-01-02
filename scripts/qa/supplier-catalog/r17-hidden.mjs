import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
const { chromium } = await import(process.env.UPDATE_QA_PLAYWRIGHT || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs');
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const results = [];
try {
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await page.goto((process.env.SUPPLIER_QA_BASE_URL || 'http://localhost:4178') + '/scripts/qa/supplier-catalog/r12-runtime-harness.html');
  await page.getByLabel('Nombre del proveedor').waitFor();
  let from = 0;
  for (const size of [1967, 10000, 20000]) {
    await page.evaluate(([from, size]) => window.__supplierR12QA.seedHidden(from, size), [from, size]);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
    const result = await page.evaluate(async () => {
      const query = () => window.__supplierR12QA.query('0007', 'Control');
      await query();
      const samples = [];
      for (let n = 0; n < 50; n++) {
        const sample = await query();
        if (sample.exactCount || sample.nameCount) throw Error('Hidden result exposed');
        samples.push(sample);
      }
      const reads = [];
      const original = IDBIndex.prototype.getAll;
      try {
        IDBIndex.prototype.getAll = function (range, ...rest) {
          reads.push([this.name, range.lower]);
          return original.call(this, range, ...rest);
        };
        await query();
      } finally { IDBIndex.prototype.getAll = original; }
      const p95 = key => samples.map(s => s[key]).sort((a, b) => a - b)[47];
      return { barcode: p95('barcodeMs'), name: p95('nameMs'), reads, samples };
    });
    assert.deepEqual(result.reads.filter(([key]) => key.startsWith('[listId')), [
      ['[listId+barcode]', ['published', '0007']], ['[listId+normalizedName]', ['published', 'control']]
    ]);
    console.log(size, result.barcode, result.name);
    results.push({ size, ...result });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    from = size;
  }
  await writeFile('docs/reports/SUPPLIER-CATALOG-01-R17-HIDDEN.json', JSON.stringify(results, null, 2) + '\n');
} finally { await browser.close(); }
