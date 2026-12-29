import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import react from '@vitejs/plugin-react';
import { createServer as createViteServer } from 'vite';

const require = createRequire(import.meta.url);
const playwright = process.env.LOY_EXCLUSIONS_UI_QA_PLAYWRIGHT
  ? await import(pathToFileURL(process.env.LOY_EXCLUSIONS_UI_QA_PLAYWRIGHT).href)
  : require('playwright');
const { chromium } = playwright;
const root = process.cwd();
const fixtureRoot = resolve(root, 'scripts/qa/loy-exclusions-ui-02');
const output = resolve(process.env.LOY_EXCLUSIONS_UI_QA_OUTPUT || '/tmp/lanzo-loy-exclusions-ui-02-browser');
await mkdir(output, { recursive: true });

const vite = await createViteServer({
  configFile: false,
  root: fixtureRoot,
  appType: 'spa',
  logLevel: 'error',
  plugins: [react()],
  resolve: {
    alias: [
      { find: '../../services/salesCloud/loyaltyWalletRepository', replacement: resolve(fixtureRoot, 'repositoryStub.js') },
      { find: '../../services/salesCloud/loyaltyWalletExclusionCatalog', replacement: resolve(fixtureRoot, 'catalogStub.js') }
    ]
  },
  server: { host: '127.0.0.1', port: 0, strictPort: false, fs: { allow: [root] } }
});

let browser;
const results = [];
const pageErrors = [];
try {
  await vite.listen();
  const address = vite.httpServer.address();
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.LOY_EXCLUSIONS_UI_QA_CHROMIUM || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(origin, { waitUntil: 'networkidle' });
  await page.getByText('Versión 1').waitFor();

  const viewports = [
    { width: 360, height: 640 },
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
    { width: 1280, height: 720 }
  ];
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(75);
    const noDocumentOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.equal(noDocumentOverflow, true, `document has horizontal overflow at ${viewport.width}x${viewport.height}`);
    await page.screenshot({ path: resolve(output, `form-${viewport.width}x${viewport.height}.png`), fullPage: true });
    const trigger = page.getByRole('button', { name: 'Administrar exclusiones' });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Administrar exclusiones' });
    await dialog.waitFor();
    await page.getByText('Paracetamol 500 mg').waitFor();
    const modalOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.equal(modalOverflow, true, `modal caused horizontal page overflow at ${viewport.width}x${viewport.height}`);
    await page.screenshot({ path: resolve(output, `dialog-${viewport.width}x${viewport.height}.png`) });
    if (viewport.width === 360) {
      const body = dialog.locator('.loyalty-exclusion-manager__dialog-body');
      const scrollable = await body.evaluate((element) => element.scrollHeight > element.clientHeight);
      assert.equal(scrollable, true, 'the long mobile catalog should scroll inside the dialog body');
      await body.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await page.waitForFunction(() => {
        const bodyElement = document.querySelector('.loyalty-exclusion-manager__dialog-body');
        return bodyElement && bodyElement.scrollTop > 0;
      });
      assert.equal(await dialog.getByRole('button', { name: 'Listo; conservar borrador' }).isVisible(), true);
      await page.screenshot({ path: resolve(output, 'dialog-scrolled-360x640.png') });
      await body.evaluate((element) => { element.scrollTop = 0; });
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction((element) => document.activeElement === element, await trigger.elementHandle());
    assert.equal(await trigger.evaluate((element) => document.activeElement === element), true);
    results.push({ viewport: `${viewport.width}x${viewport.height}`, pageOverflow: false, dialogOverflow: false, focusRestored: true });
  }

  const trigger = page.getByRole('button', { name: 'Administrar exclusiones' });
  await trigger.click();
  let dialog = page.getByRole('dialog', { name: 'Administrar exclusiones' });
  await page.getByText('Producto Paracetamol 24').waitFor();
  await page.getByRole('button', { name: 'Cargar más resultados' }).click();
  await page.getByText('Producto Paracetamol 31').waitFor();

  await page.getByRole('button', { name: /Categorías/ }).click();
  await page.getByText('Analgésicos', { exact: true }).waitFor();
  let categoryRow = page.getByRole('list', { name: 'Resultados de categorías' }).getByRole('listitem').filter({ hasText: 'Analgésicos' });
  await categoryRow.getByRole('button', { name: 'Agregar al borrador' }).click();
  assert.match(await page.getByLabel('Conteo de exclusiones').innerText(), /Categorías 1\/500/);
  await categoryRow.getByRole('button', { name: 'Usar como filtro de productos' }).click();
  await page.getByRole('button', { name: /Laboratorios/ }).click();
  await page.getByText('Alias reconocido por Cloud: Norte Labs').waitFor();
  let laboratoryRow = page.getByRole('list', { name: 'Resultados de laboratorios' }).getByRole('listitem').filter({ hasText: 'Laboratorio Norte' });
  await laboratoryRow.getByRole('button', { name: 'Agregar al borrador' }).click();
  await laboratoryRow.getByRole('button', { name: 'Usar como filtro de productos' }).click();
  await page.getByRole('button', { name: /Productos/ }).click();
  await page.getByText('Laboratorio: Laboratorio Norte', { exact: true }).first().waitFor();
  await page.getByRole('button', { name: 'Cargar más resultados' }).click();
  await page.getByText('Producto Paracetamol 31').waitFor();

  const search = page.getByRole('searchbox', { name: 'Buscar productos' });
  await search.fill('sin-resultados');
  await page.getByText(/No encontramos coincidencias/).waitFor();
  await search.fill('network');
  await page.getByRole('alert').filter({ hasText: /no pudo verificarse/ }).waitFor();
  assert.equal(await page.getByText(/No encontramos coincidencias/).count(), 0);
  await search.fill('paracetamol');
  await page.getByText('Paracetamol 500 mg').waitFor();
  const productRow = page.getByRole('listitem').filter({ hasText: 'Paracetamol 500 mg' }).last();
  await productRow.getByRole('button', { name: 'Agregar al borrador' }).click();
  assert.match(await page.getByLabel('Conteo de exclusiones').innerText(), /Productos 3\/500/);
  await page.screenshot({ path: resolve(output, 'dialog-populated-1280x720.png') });
  await page.getByRole('button', { name: 'Listo; conservar borrador' }).click();
  await page.getByRole('button', { name: 'Guardar política' }).click();
  await page.getByText('Política guardada en la versión 2. El estado del programa sigue siendo draft.').waitFor();
  const saved = await page.evaluate(() => globalThis.__loyExclusionsQa);
  assert.equal(saved.saves.length, 1);
  assert.equal(saved.transitions.length, 0);
  assert.deepEqual(saved.saves[0].policy.excluded_category_ids, ['category-pain']);
  assert.deepEqual(saved.saves[0].policy.excluded_laboratory_ids, ['legacy-lab-alias', 'laboratory-north']);
  assert.deepEqual(saved.saves[0].policy.excluded_product_ids, ['legacy-archived-id', 'legacy-pending-local', 'product-fixture-00']);
  results.push({ flow: 'search, filters, pagination, errors, draft, confirmed save', saveCount: saved.saves.length, transitionCount: saved.transitions.length });

  const closedPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  closedPage.on('pageerror', (error) => pageErrors.push(String(error)));
  await closedPage.goto(`${origin}/?closed=1`, { waitUntil: 'networkidle' });
  await closedPage.getByText('Cerrado', { exact: true }).waitFor();
  await closedPage.getByRole('button', { name: 'Consultar catálogo' }).click();
  const closedDialog = closedPage.getByRole('dialog', { name: 'Administrar exclusiones' });
  await closedPage.getByText('Producto Paracetamol 24').waitFor();
  await closedPage.getByRole('button', { name: 'Cargar más resultados' }).click();
  await closedPage.getByText('Producto Paracetamol 31').waitFor();
  await closedPage.getByRole('button', { name: 'Cargar más resultados' }).click();
  await closedPage.getByText('Producto Paracetamol 56').waitFor();
  assert.equal(await closedDialog.getByRole('button', { name: /Agregar al borrador/ }).count(), 0);
  assert.equal(await closedDialog.getByRole('button', { name: /Retirar ocurrencia/ }).count(), 0);
  assert.equal(await closedPage.getByRole('button', { name: 'Guardar política' }).isDisabled(), true);
  const closedState = await closedPage.evaluate(() => globalThis.__loyExclusionsQa);
  assert.equal(closedState.saves.length, 0);
  assert.equal(closedState.transitions.length, 0);
  await closedPage.screenshot({ path: resolve(output, 'closed-readonly-page-three-390x844.png') });
  results.push({ flow: 'closed read-only pages 1→2→3', additions: false, removals: false, saves: closedState.saves.length, transitions: closedState.transitions.length });
  await closedPage.close();

  assert.deepEqual(pageErrors, []);
  const evidence = {
    status: 'PASS',
    browser: `Chromium ${browser.version()}`,
    simulatedBackend: true,
    liveCloudCalls: false,
    viewports,
    results,
    pageErrors,
    screenshots: viewports.flatMap(({ width, height }) => [`form-${width}x${height}.png`, `dialog-${width}x${height}.png`])
      .concat(['dialog-scrolled-360x640.png', 'dialog-populated-1280x720.png', 'closed-readonly-page-three-390x844.png'])
  };
  await writeFile(resolve(output, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, evidence }, null, 2));
} catch (error) {
  await writeFile(resolve(output, 'evidence.json'), JSON.stringify({ status: 'FAIL', results, pageErrors, error: String(error) }, null, 2));
  throw error;
} finally {
  await browser?.close();
  await vite.close();
}
