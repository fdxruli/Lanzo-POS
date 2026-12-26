import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const out = path.resolve('docs/qa/evidence/sales-history-receipt-01');
await mkdir(out, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage']
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.message || error)));
await page.goto('http://127.0.0.1:5173/scripts/qa/sales-history-receipt-01/harness.html', { waitUntil: 'networkidle' });
const openReceipt = async () => {
  const summary = page.locator('.sale-item > summary').filter({ hasText: 'POS-DEMO-108' });
  if (!await summary.evaluate((element) => element.parentElement.open)) await summary.click();
  await page.getByRole('button', { name: 'Ver comprobante' }).click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Descargar imagen' }).waitFor({ state: 'visible' });
};
await openReceipt();
const observations = [];

for (const [label, width, height, theme] of [
  ['desktop-light-1280', 1280, 900, 'light'],
  ['mobile-320-light', 320, 900, 'light'],
  ['mobile-375-dark', 375, 812, 'dark'],
  ['tablet-1024-light', 1024, 768, 'light']
]) {
  await page.setViewportSize({ width, height });
  const currentTheme = await page.locator('html').getAttribute('data-theme');
  if (currentTheme !== theme) {
    await page.getByRole('button', { name: 'Cerrar comprobante' }).click();
    await page.getByRole('button', { name: 'Cambiar tema' }).click();
    await openReceipt();
  }
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  const metrics = await page.locator('.historical-receipt-dialog').evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    clientHeight: element.clientHeight,
    bodyClientHeight: element.querySelector('.historical-receipt-dialog__body')?.clientHeight,
    bodyScrollHeight: element.querySelector('.historical-receipt-dialog__body')?.scrollHeight,
    documentScrollWidth: document.documentElement.scrollWidth
  }));
  await page.screenshot({ path: path.join(out, `${label}.png`), fullPage: false });
  observations.push({ label, width, height, theme, metrics });
}

const popupPromise = page.waitForEvent('popup');
await page.getByRole('button', { name: 'Imprimir', exact: true }).click();
const printPopup = await popupPromise;
await printPopup.waitForLoadState('domcontentloaded');
const printText = await printPopup.locator('body').innerText();
const printEvidence = {
  hasReceipt: printText.includes('Comprobante informativo de venta'),
  hasOriginalTotal: printText.includes('$182.50'),
  hasLastLine: printText.includes('Producto sintético 18'),
  excludesDashboardControls: !printText.includes('Descargar imagen') && !printText.includes('Cambiar tema')
};
await printPopup.close();

const downloadPromise = page.waitForEvent('download');
await page.getByRole('button', { name: 'Descargar imagen' }).click();
const download = await downloadPromise;
const pngPath = path.join(out, 'comprobante-sintetico-18-partidas.png');
await download.saveAs(pngPath);
const pngBytes = await readFile(pngPath);
const pngEvidence = {
  filename: download.suggestedFilename(),
  bytes: pngBytes.byteLength,
  hasPngSignature: pngBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  width: pngBytes.readUInt32BE(16),
  height: pngBytes.readUInt32BE(20),
  hasImageEnd: pngBytes.subarray(-8, -4).toString('ascii') === 'IEND'
};

await page.getByRole('button', { name: 'Compartir' }).click();
const shareNotice = await page.getByRole('status').innerText();
const summary = { browser: 'Chromium', observations, printEvidence, pngEvidence, shareNotice, pageErrors: errors };
await writeFile(path.join(out, 'browser-smoke.json'), `${JSON.stringify(summary, null, 2)}\n`);
await browser.close();
if (errors.length || Object.values(printEvidence).some((value) => value === false)
  || !pngEvidence.hasPngSignature || !pngEvidence.hasImageEnd || pngEvidence.width !== 1080 || pngEvidence.height < 1000) {
  process.exitCode = 1;
}
