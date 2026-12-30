// After npm run build, use the same NODE_PATH and Chromium as audit-boot-recovery.
import { startSwitchableStaticServer } from './lib/pwa-audit-helpers.mjs';
import { transitions } from './audit-recovery-transitions.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const browser = await chromium.launch({ executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
const html = await readFile('dist/recovery.html','utf8');
const { buildId:build } = JSON.parse(await readFile('dist/build-info.json'));
const assets = Object.keys(JSON.parse(html.match(/const assets = (.*);/)[1]));
const previous = 'a17ffbb821a41baa7abc2631a1bc36580aa2bbdf'+build.slice(40);
const server=await startSwitchableStaticServer('dist');
const origin=server.baseUrl.origin;
const cases = {
  waiting:'Actualización lista', installing:'Instalando una versión', update:'Busca la actualización',
  cache:'Revisa los archivos locales', unknown:'Prueba a abrir el POS', offline:'Intenta abrir sin red',
  network:'Revisa tu conexión', version:'Vuelve a abrir el centro', worker:'Prueba el inicio habitual',
  uncontrolled:'Usa tu perfil habitual', conflict:'Espera un momento', unidentified:'Conserva los archivos'
};
const variants = {anonymous:'waiting',dates:'waiting',missing:'cache',occupied:'cache',partial:'cache',timeout:'cache',changed:'cache'};
try {
  for (const mode of [...Object.keys(cases),...Object.keys(variants)]) {
    const expected=variants[mode] || mode;
    const page=await browser.newPage({viewport:{width:1280,height:820}});
    page.setDefaultTimeout(15000);
    await page.addInitScript(({mode,expected,build,previous,assets})=>{
      window.calls={writes:[],updates:0,locks:0};
      localStorage.setItem('lanzo.boot.0',JSON.stringify({v:1,attempt:Date.now(),build,stage:'operational'}));
      const worker=(id,state='activated')=>({state,scriptURL:location.origin+'/sw.js',
        postMessage({type},ports){
          if(type!=='ADMIN_BUILD_INFO') throw Error(type);
          ports[0].postMessage({buildId:id});
        }});
      const active=worker(mode==='dates'?build.slice(0,41)+'2000-01-01T00:00:00.000Z':
        ['waiting','update'].includes(expected)?previous:mode==='unidentified'?null:build);
      const reg={scope:location.origin+'/',active,update(){window.calls.updates++}};
      if(expected==='waiting') reg.waiting=worker(mode==='anonymous'?null:build,'installed');
      if(mode==='installing') reg.installing=worker(build,'installing');
      const serviceWorker={controller:mode==='uncontrolled'?null:active,getRegistration(){
        if(mode==='conflict') queueMicrotask(()=>{serviceWorker.controller=worker(build)});
        return mode==='worker'?undefined:reg;
      }};
      Object.defineProperties(navigator,{
        onLine:{value:mode!=='offline'},serviceWorker:{value:serviceWorker},
        locks:{value:mode==='missing'?undefined:{request(name,opts,fn){
          window.calls.locks++;
          return fn(mode==='occupied'?null:{name});
        }}},
        clipboard:{value:{writeText(text){if(mode==='offline') throw Error();window.copied=text}}}
      });
      const stored=new Map();
      const cache={
        async match(path){
          if(stored.has(path)) return stored.get(path).clone();
          if(expected==='cache' && assets.indexOf(path)<(mode==='partial'?2:1)) return;
          return fetch(path);
        },
        put(path,response){window.calls.writes.push(path);stored.set(path,response)}
      };
      Object.defineProperty(window,'caches',{value:{keys:()=>[],has:()=>true,match:cache.match,open:()=>{
        if(mode==='changed') serviceWorker.controller=worker(build);
        if(mode==='timeout') return new Promise(resolve=>{window.releaseOpen=()=>resolve(cache)});
        return cache;
      }}});
    },{mode,expected,build,previous,assets});
    await page.route('**/*',async r=>{
      const req=r.request(),url=new URL(req.url()),path=url.pathname;
      assert.equal(url.origin,origin);
      if(path==='/build-info.json') return r.fulfill({json:{app:'lanzo-pos',buildId:mode==='version'?null:build}});
      if(path==='/index.html') return r.fulfill({path:'dist/index.html'});
      if(assets.includes(path)) {
        if(mode==='network' && req.method()==='HEAD') return r.fulfill({status:503});
        if(req.method()==='HEAD' || !['unknown','cache','partial'].includes(mode))
          return r.fulfill({contentType:path.endsWith('.css')?'text/css':'text/javascript',body:''});
        if(mode==='partial' && url.search && path===assets[1]) return r.fulfill({contentType:path.endsWith('.css')?'text/css':'text/javascript',body:'wrong'});
        return r.continue();
      }
      return r.fulfill({contentType:'text/html',body:html});
    });
    await page.goto(origin+'/conoce-lanzo/recuperacion'+(mode==='waiting'?'':'/'));
    const ready=()=>page.waitForFunction(()=>document.querySelector('#report').value);
    await ready();
    const report=async()=>JSON.parse(await page.inputValue('#report'));
    assert.equal((await report()).action,expected,mode);
    assert.equal(await page.innerText('#title'),mode==='anonymous'?'Versión en espera':cases[expected]);
    assert.equal(await page.getAttribute('#retry','href'),'/');
    assert(await page.innerText('#steps'));
    const available=['unknown','update','cache'].includes(expected) && mode!=='missing';
    assert.equal(await page.isVisible('#repair'),available);
    await page.evaluate(()=>document.querySelector('#repair').click());
    assert.deepEqual(await page.evaluate(()=>window.calls),{writes:[],updates:0,locks:0});
    if(mode==='waiting'){
      assert.match(await page.innerText('#steps'),/incluida esta página/);
      assert.match(await page.innerText('#facts'),new RegExp(assets.length+' de '+assets.length));
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(()=>document.activeElement.id),'refresh');
      await page.keyboard.press('Enter');
      await ready();
      // 1280 × 820 at 200% page zoom has 640 × 410 CSS pixels.
      for(const [width,height] of [[320,680],[390,844],[768,1024],[1024,768],[1280,820],[1440,900],[1280,540],[844,390],[640,410]]){
        await page.setViewportSize({width,height});
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        if(width===640){
          const session=await page.context().newCDPSession(page);
          await session.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:2,mobile:false});
        }
        await page.screenshot({path:'/tmp/wait-'+width+'-'+height+'.png',fullPage:true});
      }
    }
    const first=expected==='unknown'||['offline','worker'].includes(expected)||mode==='missing'?'retry':available?'repair':'';
    await page.focus('#refresh');
    await page.keyboard.press('Tab');
    if(first) assert.equal(await page.evaluate(()=>document.activeElement.id),first,mode);
    else assert(await page.locator('#extra summary').evaluate(node=>node===document.activeElement),mode);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'refresh',mode);
    if(mode==='anonymous') assert.doesNotMatch(await page.innerText('#facts'),/7d5ce375/);
    if(mode==='missing') assert.match(await page.innerText('#message'),/coordinar/);
    if(mode==='dates') assert.match(await page.innerText('#facts'),/2000-01-01/);
    if(mode==='unknown') assert.match(await page.innerText('#facts'),/Último arranque registrado/);
    await page.click('#copy');
    if(mode==='offline'){
      assert(await page.isVisible('#report'));
      assert(await page.evaluate(()=>document.activeElement.selectionEnd===document.querySelector('#report').value.length));
      assert.match(await page.innerText('#result'),/Ctrl/);
    } else assert.equal(await page.evaluate(()=>window.copied),await page.inputValue('#report'));
    if(['cache','unknown','offline','dates'].includes(mode)){
      await page.setViewportSize({width:mode==='dates'||mode==='offline'?320:1024,height:680});
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.screenshot({path:'/tmp/'+mode+'.png',fullPage:true});
    }
    if(available){
      await page.locator('#repair').dblclick();
      if(mode==='timeout'){
        await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('pendiente'));
        assert(await page.isDisabled('#refresh'));
        assert.equal(await page.inputValue('#report'),'');
        await page.evaluate(()=>window.releaseOpen());
      }
      await ready();
      const result=await report();
      const action=({cache:'checked',unknown:'checked',partial:'partial',update:'check'})[mode]||'blocked';
      assert.deepEqual(result.history,['started',action],mode);
      assert.deepEqual(await page.evaluate(()=>window.calls),{writes:['cache','partial'].includes(mode)?[assets[0]]:[],updates:Number(mode==='update'),locks:1});
      assert.match(await page.innerText('article'),({timeout:/agotó/,occupied:/Otra revisión/,partial:/parcial/,cache:/verificados: 1/,unknown:/No fue necesario/,update:/solicitada/})[mode]||/No se completó/);
    }
    console.info('PASS',mode);
    await page.close();
  }
  await transitions(browser,html,build,assets,origin);
} finally { await browser.close(); await server.close(); }
