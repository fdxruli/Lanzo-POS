import { writeFile } from 'node:fs/promises';
const { chromium } = await import(process.env.UPDATE_QA_PLAYWRIGHT || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs');
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const results = [];
try {
  for (const phase of ['review', 'publication']) {
    const page = await browser.newPage();
    await page.goto((process.env.SUPPLIER_QA_BASE_URL || 'http://localhost:4178') + '/scripts/qa/supplier-catalog/r12-runtime-harness.html');
    await page.getByLabel('Nombre del proveedor').fill('Cancelar ' + phase);
    const csv = ['Código de barras;Descripción;Precio lista;Precio final',
      ...Array.from({length:1967}, (_,i) => '000' + i + ';Control ' + i + ';18.20;17.84')].join('\r\n');
    await page.locator('input[type=file]').setInputFiles({name:'control.csv', mimeType:'text/csv', buffer:Buffer.from(csv)});
    await page.getByText(/CSV validado:/).waitFor();
    await page.getByLabel('Vigencia desde').fill('2026-12-21');
    await page.getByLabel('Vigencia hasta (inclusive)').fill('2027-12-31');
    await page.evaluate(phase => {
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...rest) {
        post.call(this, message, ...rest);
        if (message.type !== 'HASH_EVIDENCE_BATCH' || window.cancelProbe) return;
        const label = phase === 'review' ? 'Cancelar importación' : 'Cancelar publicación';
        const button = [...document.querySelectorAll('button')].find(node => node.textContent === label);
        if (!button || button.disabled) return;
        const start = performance.now();
        window.cancelProbe = { label };
        setTimeout(() => {
          button.click();
          window.cancelProbe.clickMs = performance.now() - start;
        }, 0);
      };
    }, phase);
    await page.getByRole('button',{ name:'Validar y preparar lista' }).click();
    if (phase === 'publication') {
      await page.getByLabel(/Revisé el mapeo/).check();
      await page.getByRole('button',{ name:'Publicar versión local' }).click();
    }
    await page.getByText('La importación se canceló.').first().waitFor();
    const result = await page.evaluate(async () => ({
      ...window.cancelProbe, visible: await window.__supplierR12QA.query('0001','Control')
    }));
    if (!Number.isFinite(result.clickMs) || result.visible.exactCount || result.visible.nameCount) {
      throw new Error('Cancellation failed');
    }
    results.push(result);
    await page.close();
  }
  await writeFile(process.env.SUPPLIER_QA_CANCEL_OUTPUT || 'docs/reports/SUPPLIER-CATALOG-01-R14-CANCEL.json',JSON.stringify(results,null,2)+'\n');
} finally { await browser.close(); }
