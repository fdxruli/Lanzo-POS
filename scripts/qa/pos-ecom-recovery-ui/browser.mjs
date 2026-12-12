import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(process.env.FINANCIAL_QA_PLAYWRIGHT || '/tmp/pos-recovery-browser/node_modules/playwright/index.mjs').href);
import { mkdir } from 'node:fs/promises';
const browser = await chromium.launch({executablePath: process.env.FINANCIAL_QA_CHROMIUM || '/usr/bin/chromium',args:['--no-sandbox']});
await mkdir(process.env.POS_UI_EVIDENCE || '/tmp/pos-ecom-ui-evidence',{recursive:true});
for (const [width,height] of [[1920,959],[1280,720],[960,720],[905,428],[540,1169],[390,844]]) {
 const page = await browser.newPage({viewport:{width,height}});
 await page.goto('http://127.0.0.1:5173/scripts/qa/pos-ecom-recovery-ui/',{waitUntil:'networkidle'});
 await page.getByRole('dialog',{name:'Detalle del pedido online'}).waitFor();
 if (width < 960) {
   await page.getByRole('button',{name:/Estado financiero/}).click();
   await page.getByRole('button',{name:'Reserva de inventario'}).click();
 }
 const metrics = await page.evaluate(() => {
  const detail=document.querySelector('.ecommerce-order-detail');
  const sections=[...detail.querySelectorAll(':scope > section, :scope > aside')].filter(x=>x.offsetHeight);
  return {scrollWidth:detail.scrollWidth,clientWidth:detail.clientWidth,scrollHeight:detail.scrollHeight,clientHeight:detail.clientHeight,
   overlaps:sections.flatMap((a,i)=>sections.slice(i+1).filter(b=>{const x=a.getBoundingClientRect(),y=b.getBoundingClientRect();return x.left<y.right-1&&x.right>y.left+1&&x.top<y.bottom-1&&x.bottom>y.top+1}).map(()=>a.className))};
 });
 await page.screenshot({path:`${process.env.POS_UI_EVIDENCE || "/tmp/pos-ecom-ui-evidence"}/${width}x${height}.png`});
 console.log(`${width}x${height} ${JSON.stringify(metrics)}`);
 if(metrics.scrollWidth>metrics.clientWidth+1 || metrics.overlaps.length) throw Error('layout overflow or overlap');
 await page.getByRole('button',{name:'Restaurar revisión en esta terminal'}).scrollIntoViewIfNeeded();
 await page.getByRole('button',{name:'Consultar intento local'}).scrollIntoViewIfNeeded();
 await page.screenshot({path:`${process.env.POS_UI_EVIDENCE || "/tmp/pos-ecom-ui-evidence"}/${width}x${height}-financial.png`});
 await page.close();
}
await browser.close();
