// Same prerequisites as audit-boot-recovery.mjs. No real worker or business storage.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

const {chromium}=createRequire(import.meta.url)('playwright-core');
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium'});
const build='d'.repeat(40)+':2026-12-29T05:00:00.000Z';
const html=(await readFile('scripts/recovery.html','utf8')).replace('__ENTRY__','"/assets/a.js"').replace('__BUILD__',build).replace('__RESOURCES__','{"/assets/a.js":"hash"}');
try {
  for (const [mode,expected] of Object.entries({
    timeout:'unidentified',invalid:'unidentified',absent:'uncontrolled',conflict:'conflict',
    incompatible:'worker',installing:'installing',waiting:'waiting',different:'update',same:'cache'
  })) {
    const page=await browser.newPage();
    await page.addInitScript(({mode,build})=>{
      window.updates=0;
      const worker={state:'activated',scriptURL:location.origin+'/sw.js',postMessage(_,ports){
        if(mode!=='timeout') ports[0].postMessage({buildId:mode==='invalid'?'unknown':mode==='different'?build.replace('05:', '06:'):build});
      }};
      const registration={scope:location.origin+(mode==='incompatible'?'/other/':'/'),active:worker,update:()=>window.updates++};
      if(['installing','waiting'].includes(mode)) registration[mode]={...worker,state:mode==='waiting'?'installed':'installing'};
      Object.defineProperty(navigator,'serviceWorker',{value:{
        controller:mode==='absent'?null:mode==='conflict'?{...worker}:worker,
        getRegistration:async()=>registration
      }});
    },{mode,build});
    await page.route('**/*',r=>{
      const path=new URL(r.request().url()).pathname;
      if(path==='/build-info.json') return r.fulfill({json:{app:'lanzo-pos',buildId:build}});
      if(path==='/assets/a.js') return r.fulfill({contentType:'text/javascript',body:''});
      return r.fulfill({contentType:'text/html',body:path==='/index.html'?
        `<meta name="lanzo-build" content="${build}"><script type="module" src="/assets/a.js"></script>`:html});
    });
    await page.goto('http://127.0.0.1:8089/conoce-lanzo/recuperacion');
    await page.waitForFunction(()=>document.querySelector('#report').value);
    assert.equal(await page.evaluate(()=>JSON.parse(document.querySelector('#report').value).action),expected,mode);
    assert.equal(await page.locator('#repair').isEnabled(),['update','cache'].includes(expected),mode);
    assert.equal(await page.evaluate(()=>window.updates),0);
    console.info(mode,expected);
    await page.close();
  }
} finally { await browser.close(); }
