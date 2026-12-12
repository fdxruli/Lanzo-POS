import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(process.env.FINANCIAL_QA_PLAYWRIGHT || '/tmp/pos-recovery-browser/node_modules/playwright/index.mjs').href);
const output = process.env.POS_UI_EVIDENCE || '/tmp/pos-ecom-ui-evidence';
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.FINANCIAL_QA_CHROMIUM || '/usr/bin/chromium', args: ['--no-sandbox'] });
const sizes = [[1920,959],[1280,720],[960,720],[905,428],[540,1169],[390,844]];
try {
 if (!process.env.POS_UI_DIALOGS_ONLY) for (const [width,height] of sizes) for (const scenario of ['protected','pending','converted']) {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(`http://127.0.0.1:5173/scripts/qa/pos-ecom-recovery-ui/?scenario=${scenario}`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Pedido aceptado' }).waitFor();
  const detail = page.getByRole('dialog', { name: 'Detalle del pedido online' });
  if (width < 960) {
   await page.getByRole('button', { name: /Estado financiero/ }).click();
   await page.getByRole('button', { name: 'Reserva de inventario' }).click();
  }
  await page.getByRole('button', { name: 'Consultar intento local' }).click();
  await page.getByText(/Consulta sintética de solo lectura/).waitFor();
  if (scenario === 'converted') {
   assert.equal(await detail.getByText('Reserva histórica vencida · venta conciliada').count(), 1);
   assert.equal(await detail.getByText(/stock debe verificarse nuevamente/i).count(), 0);
  }
  const metrics = await detail.evaluate(shell => {
   const d = shell.querySelector('.ecommerce-order-detail');
   const sections = [...d.querySelectorAll(':scope > section, :scope > aside')].filter(e => e.offsetHeight);
   return { width: d.clientWidth, scrollWidth: d.scrollWidth, height: d.clientHeight, scrollHeight: d.scrollHeight,
    overlaps: sections.flatMap((a,i) => sections.slice(i+1).filter(b => { const x=a.getBoundingClientRect(), y=b.getBoundingClientRect(); return x.left<y.right-1 && x.right>y.left+1 && x.top<y.bottom-1 && x.bottom>y.top+1; }).map(b=>[a.className,b.className])) };
  });
  assert.ok(metrics.scrollWidth <= metrics.width + 1, JSON.stringify(metrics));
  assert.deepEqual(metrics.overlaps, []);
  await page.getByText(/Consulta sintética de solo lectura/).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${output}/${scenario}-${width}x${height}-financial.png` });
  await page.getByText('Operación del pedido').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${output}/${scenario}-${width}x${height}-fulfillment.png` });
  console.log(JSON.stringify({ scenario, width, height, metrics }));
  await page.close();
 }
 for (const [width,height] of [[1920,959],[960,720],[905,428],[390,844]]) for (const [scenario,action,title] of [
  ['pending','Conciliar venta existente','Conciliar venta existente'],
  ['protect','Proteger revisión y continuar vendiendo','Proteger revisión histórica']
 ]) {
  const page = await browser.newPage({ viewport: { width,height } });
  await page.goto(`http://127.0.0.1:5173/scripts/qa/pos-ecom-recovery-ui/?scenario=${scenario}`, { waitUntil:'networkidle' });
  await page.getByRole('heading',{name:'Pedido aceptado'}).waitFor();
  if (width < 960 && scenario === 'pending') await page.getByRole('button',{name:/Estado financiero/}).click();
  await page.getByRole('button',{name:action,exact:true}).click();
  const dialog=page.getByRole('alertdialog',{name:title});
  await dialog.waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement?.textContent?.trim()),'Volver');
  const box=await dialog.boundingBox();
  assert.ok(box && box.x>=0 && box.y>=0 && box.x+box.width<=width+1 && box.y+box.height<=height+1, JSON.stringify(box));
  await dialog.getByRole('button',{name:'Volver',exact:true}).scrollIntoViewIfNeeded();
  await page.screenshot({path:`${output}/${scenario}-${width}x${height}-dialog.png`});
  await page.keyboard.press('Escape');
  assert.equal(await dialog.count(),0);
  await page.close();
 }
} finally { await browser.close(); }
