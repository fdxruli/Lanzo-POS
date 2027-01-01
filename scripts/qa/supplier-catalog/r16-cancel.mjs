import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
const { chromium } = await import(process.env.UPDATE_QA_PLAYWRIGHT || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs');
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const results = [];
const publish = async page => {
  await page.getByLabel(/Revisé el mapeo/).check();
  await page.getByRole('button', { name: 'Publicar versión local' }).click();
};
const prepare = async (page, previous) => {
  const csv = ['Código de barras;Descripción;Precio lista;Promoción;Periodo;Precio final',
    ...Array.from({ length: previous ? 1 : 1967 }, (_, i) => previous
      ? '00099999;Anterior;20;N/A;N/A;19.90'
      : '000' + i + ';Control ' + i + ';18.20;N/A;N/A;17.84')].join('\r\n');
  await page.locator('input[type=file]').setInputFiles({ name: previous ? 'prior.csv' : 'test.csv',
    mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.getByText(/CSV validado:/).waitFor();
  await page.getByLabel('Vigencia desde').fill(previous ? '2025-01-01' : '2026-01-01');
  await page.getByLabel('Vigencia hasta (inclusive)').fill(previous ? '2025-12-31' : '2027-12-31');
  await page.getByRole('button', { name: 'Validar y preparar lista' }).click();
};
try {
  for (const phase of ['staging', 'review', 'publication']) {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
    await page.goto((process.env.SUPPLIER_QA_BASE_URL || 'http://localhost:4178') + '/scripts/qa/supplier-catalog/r12-runtime-harness.html');
    await page.getByLabel('Nombre del proveedor').fill('Cancelar ' + phase);
    await prepare(page, true);
    await publish(page);
    await page.getByText(/Versión .* publicada localmente/).first().waitFor();
    const [prior] = await page.evaluate(() => window.__supplierR12QA.cancellationState());
    await page.evaluate(phase => {
      async function observeStop() {
        while (performance.now() - window.cancelProbe < 30000) {
          if (!document.body.innerText.includes('La importación se canceló.')) {
            await new Promise(resolve => setTimeout(resolve, 25));
            continue;
          }
          const jobs = await window.__supplierR12QA.cancellationState();
          const next = jobs.find(job => job.job !== 'completed');
          if (jobs.length === 2 && next && (phase === 'publication'
            ? next.job === 'ready' && next.list === 'staging' && next.rows === 1967
            : next.job === 'cancelled' && !next.list && !next.rows)) {
            return { jobs, stopMs: performance.now() - window.cancelProbe };
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw Error(JSON.stringify(await window.__supplierR12QA.cancellationState()));
      }
      const post = Worker.prototype.postMessage;
      let batches = 0;
      Worker.prototype.postMessage = function (message, ...rest) {
        post.call(this, message, ...rest);
        if (window.cancelProbe) return;
        if (phase === 'staging' ? message.type !== 'BATCH' || ++batches !== 3 : message.type !== 'HASH_EVIDENCE_BATCH') return;
        const label = phase === 'publication' ? 'Cancelar publicación' : 'Cancelar importación';
        const button = [...document.querySelectorAll('button')].find(node => node.textContent === label);
        if (!button || button.disabled) return;
        setTimeout(() => {
          window.cancelProbe = performance.now();
          button.click();
          window.stopped = observeStop();
        }, 0);
      };
    }, phase);
    await prepare(page, false);
    if (phase === 'publication') await publish(page);
    await page.waitForFunction(() => Boolean(window.stopped));
    const { jobs, stopMs } = await page.evaluate(() => window.stopped);
    assert.deepEqual(jobs.find(j => j.job === 'completed'), prior);
    await page.waitForTimeout(500);
    const stable = await page.evaluate(async () => ({
      jobs: await window.__supplierR12QA.cancellationState(),
      prior: await window.__supplierR12QA.query('00099999', 'Anterior'),
      partial: await window.__supplierR12QA.query('0001', 'Control')
    }));
    assert.deepEqual(stable.jobs, jobs);
    assert.equal(stable.prior.exactCount + stable.prior.nameCount, 2);
    assert.equal(stable.partial.exactCount + stable.partial.nameCount, 0);
    results.push({ phase, stopMs, ...stable });
    console.log(phase, stopMs);
    await page.close();
  }
  await writeFile(process.env.SUPPLIER_QA_CANCEL_OUTPUT || 'docs/reports/SUPPLIER-CATALOG-01-R16-CANCEL.json', JSON.stringify(results, null, 2) + '\n');
} finally { await browser.close(); }
