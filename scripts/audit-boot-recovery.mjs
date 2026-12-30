// NODE_PATH=<temporary install of playwright-core>/node_modules node scripts/audit-boot-recovery.mjs <baseline dist>
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { startSwitchableStaticServer } from './lib/pwa-audit-helpers.mjs';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const baseline = process.argv[2];
const version = async dir => JSON.parse(await readFile(dir + '/build-info.json')).buildId;
const a = await version(baseline);
const b = await version('dist');
assert.notEqual(a, b);
const server = await startSwitchableStaticServer(baseline);
const origin = server.baseUrl.origin;
const center = origin + '/conoce-lanzo/recuperacion';
const context = await chromium.launchPersistentContext('', {
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  viewport: { width: 320, height: 680 },
});
const report = page => page.evaluate(() => JSON.parse(document.querySelector('#report').value));
const login = page => page.getByText('Crear mi licencia gratuita', { exact: true }).waitFor({ timeout: 60000 });
async function damage(page) {
  await page.evaluate(async () => {
    const path = document.querySelector('script[type=module]').src;
    const cache = await caches.open('workbox-precache-v2-' + location.origin + '/');
    if (!await cache.delete(path)) throw Error('Entry missing before injection');
  });
}
async function diagnose(page) {
  await page.goto(center + '/?repair=1&token=SECRET');
  await page.waitForFunction(() => document.querySelector('#report')?.value);
  assert.equal(await page.locator('script[src]').count(), 0);
  const info = await report(page);
  console.info('Controller', info.controller, 'action', info.action);
  assert.equal(info.history.length, 0);
  assert(!JSON.stringify(info).includes('SECRET'));
  assert.equal(info.published, b);
  return info;
}
try {
  await context.route('**/*', route => route.request().url().startsWith(origin+'/') ? route.continue() : route.abort());
  let page = await context.newPage();
  await page.goto(origin);
  await login(page);
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.evaluate(async () => {
    localStorage.setItem('synthetic','SECRET');
    await (await caches.open('fixture-other')).put('/fixture',new Response('intact'));
    await new Promise((resolve,reject)=>{
      const req=indexedDB.open('synthetic-SECRET',1);
      req.onupgradeneeded=()=>req.result.createObjectStore('fixture').put('pending','checkout');
      req.onerror=reject;
      req.onsuccess=()=>{req.result.close();resolve()};
    });
  });
  await damage(page);
  server.setOffline(true);
  await page.reload();
  await page.waitForTimeout(1800);
  assert.equal((await page.locator('body').innerText()).trim(),'');
  console.info('A: blank after missing entry');
  await server.setRoot('dist');
  server.setOffline(false);
  const before = await diagnose(page);
  assert.equal(before.controller,a);
  if (before.action === 'update') {
    await page.click('#repair');
    await page.waitForFunction(()=>!document.querySelector('#refresh').disabled);
    assert((await report(page)).history.includes('check'));
  }
  await page.waitForFunction(async()=>!!(await navigator.serviceWorker.getRegistration('/')).waiting);
  await page.close();
  // Simulate a user closing all windows and reopening after a short pause.
  // The assertions below independently verify both document and controller.
  await new Promise(resolve => setTimeout(resolve, 4000));
  page = await context.newPage();
  await page.goto(origin);
  await login(page);
  await page.waitForFunction(()=>Object.keys(localStorage).some(k=>k.startsWith('lanzo.boot.') && JSON.parse(localStorage[k]).stage==='ui'));
  assert.equal(await page.locator('meta[name=lanzo-build]').getAttribute('content'), b);
  assert.equal(await page.evaluate(async () => {
    if(localStorage.synthetic!=='SECRET') return null;
    return new Promise(resolve=>{
      const req=indexedDB.open('synthetic-SECRET');
      req.onsuccess=()=>{
        const read=req.result.transaction('fixture').objectStore('fixture').get('checkout');
        read.onsuccess=()=>resolve(read.result);
      };
    });
  }), 'pending');
  console.info('B: UI and fixture intact');
  await damage(page);
  server.setOffline(true);
  await page.reload();
  await page.locator('#boot-help').waitFor({ timeout:35000 });
  await page.screenshot({path:'/tmp/boot-fallback.png'});
  server.setOffline(false);
  const opened = context.waitForEvent('page');
  await page.locator('#boot-help a[href="/conoce-lanzo/recuperacion"]').click();
  const blocked = page;
  page = await opened;
  await page.waitForFunction(() => document.querySelector('#report')?.value);
  assert.equal(page.url(),center);
  await blocked.close();
  const after = await report(page);
  assert.equal(after.controller,b);
  assert.equal(after.action,'cache');
  for (const width of [320,390,768,1280]) {
    await page.setViewportSize({width,height:800});
    await page.emulateMedia({colorScheme:width===320||width===768?'dark':'light'});
    await page.screenshot({path:'/tmp/boot-'+width+'.png',fullPage:true});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  await page.click('#repair');
  await page.waitForFunction(()=>!document.querySelector('#refresh').disabled);
  const result = await report(page);
  console.info('Same build', result.history,result.restored);
  assert(result.history.includes('checked'));
  assert.equal(result.restored,1);
  assert.equal(await page.evaluate(async()=> (await caches.match('/fixture',{cacheName:'fixture-other'}))?.text()),'intact');
  await context.setOffline(true);
  server.setOffline(true);
  await page.goto(origin);
  await login(page);
  console.info('B offline login OK');
} finally {
  await context.close();
  await server.close();
}
