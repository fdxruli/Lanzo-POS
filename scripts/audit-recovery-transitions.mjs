// Shared-origin Chromium pages. Only the worker, network and storage effects are synthetic.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

export async function transitions(browser, html, build, assets, origin) {
  const index=await readFile('dist/index.html','utf8');
  const entry=index.match(/<script type="module"[^>]* src="([^"]+)"/)[1];
  const other=assets.find(path=>path!==entry && path.endsWith('.js'));
  assert(other);
  const failures=[];
  const ready=page=>page.waitForFunction(()=>document.querySelector('#report').value);
  const read=async page=>JSON.parse(await page.inputValue('#report'));
  async function refresh(page) {
    await page.click('#refresh');
    await ready(page);
  }
  async function check(name, test) {
    const context=await browser.newContext({hasTouch:name.startsWith('D01')});
    const page=await context.newPage();
    let document=index, publication=build;
    const fixture={
      change(value){ document=value; },
      publish(value){ publication=value; }
    };
    try {
      await context.route('**/*',route=>{
        const {pathname,origin:host}=new URL(route.request().url());
        assert.equal(host,origin);
        if(pathname==='/') return route.fulfill({contentType:'text/html',body:'POS'});
        if(pathname==='/build-info.json') return route.fulfill({json:{app:'lanzo-pos',buildId:publication}});
        if(pathname==='/index.html') return route.fulfill({contentType:'text/html',body:document});
        if(assets.includes(pathname)) return route.request().method()==='HEAD'
          ? route.fulfill({contentType:pathname.endsWith('.js')?'text/javascript':'text/css',body:''})
          : route.continue();
        return route.fulfill({contentType:'text/html',body:html});
      });
      await page.addInitScript(({build,assets,name})=>{
        const worker=(buildId,state='activated')=>({scriptURL:location.origin+'/sw.js',state,
          postMessage({type},ports){
            if(type!=='ADMIN_BUILD_INFO') throw Error(type);
            ports[0].postMessage({buildId});
          }});
        const active=worker(name.includes('update')||name.includes('waiting')?'a'.repeat(40)+build.slice(40):build);
        const calls=window.calls=[];
        const gate=async kind=>{
          calls.push(kind);
          if(window.defer===kind) {
            window.defer=null;
            await new Promise((resolve,reject)=>{window.finish=fail=>fail?reject(Error()):resolve()});
          }
          calls.push(kind+' done');
        };
        window.reg={active,scope:location.origin+'/',update:()=>gate('update')};
        const sw={controller:active,async getRegistration(){
          const current=window.reg;
          if(window.swap){
            window.swap=false;
            window.reg={...current};
          }
          return current;
        }};
        window.changeController=()=>{sw.controller=worker(build)};
        window.waiting=id=>{window.reg.waiting=worker(id,'installed')};
        window.missing=name.includes('keyboard')?0:2;
        const saved=new Map();
        const cache={
          async match(path){
            if(saved.has(path)) return saved.get(path).clone();
            if(assets.indexOf(path)<window.missing) return;
            return fetch(path);
          },
          async put(path,response){await gate('put');saved.set(path,response)}
        };
        Object.defineProperty(navigator,'serviceWorker',{value:sw});
        Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>{window.copied=text}}});
        Object.defineProperty(window,'caches',{value:{
          keys:()=>[],has:()=>true,match:cache.match,async open(){await gate('open');return cache}
        }});
      },{build,assets,name});
      await page.goto(origin+'/conoce-lanzo/recuperacion');
      await ready(page);
      await test(page,fixture);
      console.info('PASS',name);
    } catch(error) {
      failures.push(error);
      console.error('FAIL',name,error.message.slice(0,240));
    } finally { await context.close(); }
  }
  async function restored(page) {
    const retry=page.getByRole('link',{name:/Reintentar inicio/});
    assert(await retry.isVisible());
    assert(await retry.isEnabled());
    assert.equal(await retry.getAttribute('href'),'/');
    await retry.focus();
    assert(await retry.evaluate(node=>document.activeElement===node));
  }
  async function pending(page,available,touch) {
    const retry=page.locator('#retry');
    await retry.scrollIntoViewIfNeeded();
    const {x,y,width,height}=await retry.boundingBox();
    const point=[x+width/2,y+height/2];
    if(touch) await page.touchscreen.tap(...point);
    else await page.mouse.click(...point);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    assert.deepEqual([page.url(),await available()],[origin+'/conoce-lanzo/recuperacion',false]);
    await page.mouse.click(...point,{button:'middle'});
    await retry.evaluate(node=>{node.focus();node.click()});
    assert.equal(await retry.getAttribute('href'),null);
    assert.equal(await retry.evaluate(node=>document.activeElement===node),false);
    assert.equal(await page.getByRole('link',{name:/Reintentar inicio/}).count(),0);
    await page.focus('#support summary');
    await page.keyboard.press('Tab');
    assert.equal(await retry.evaluate(node=>document.activeElement===node),false);
    assert.equal(page.context().pages().length,2);
    assert.equal(page.url(),origin+'/conoce-lanzo/recuperacion');
    assert.equal(await available(),false);
  }
  for(const [kind,reject] of [['put',false],['put',true],['update',false],['update',true],['open',true]]) {
    await check('D01 '+kind+(reject?' reject':' resolve'),async page=>{
      const peer=await page.context().newPage();
      await peer.goto(origin+'/peer');
      await page.bringToFront();
      const available=()=>peer.evaluate(()=>navigator.locks.request('lanzo-recovery',{ifAvailable:true},lock=>!!lock));
      await page.evaluate(kind=>{window.defer=kind},kind);
      await page.click('#repair');
      await page.waitForFunction(()=>!!window.finish);
      assert.equal(await available(),false);
      if(reject) await pending(page,available,true);
      await page.waitForFunction(()=>/agotó/i.test(document.querySelector('article').innerText));
      assert.equal(await available(),false,'lock released before settlement');
      assert(await page.isDisabled('#refresh'));
      assert.match(await page.innerText('article'),/pendiente/i);
      await pending(page,available,!reject);
      await pending(page,available,reject);
      await page.evaluate(()=>window.changeController());
      assert.equal(await available(),false);
      await page.evaluate(reject=>window.finish(reject),reject);
      await ready(page);
      assert.equal(await available(),true);
      await restored(page);
      assert.deepEqual((await read(page)).history,['started','blocked']);
      assert.doesNotMatch(await page.innerText('#title'),/verificados|solicitada/i);
      assert.deepEqual(await page.evaluate(()=>window.calls),[
        ...(kind==='put'?['open','open done']:[]),kind,...(reject?[]:[kind+' done'])
      ]);
      await page.evaluate(()=>{navigator.serviceWorker.controller=window.reg.active});
      await refresh(page);
      await page.click('#copy');
      assert.deepEqual(JSON.parse(await page.evaluate(()=>window.copied)),await read(page));
      await page.click('#repair');
      await ready(page);
      assert.equal((await read(page)).history.at(-1),kind==='update'?'check':'checked');
      assert.equal(await available(),true);
      await restored(page);
      await page.keyboard.press('Enter');
      await page.waitForURL(origin+'/');
    });
  }
  for(const javaScriptEnabled of [false,true]) {
    const page=await browser.newPage({javaScriptEnabled});
    try {
      await page.route('**/*',route=>route.fulfill({contentType:'text/html',
        body:route.request().url()===origin+'/'?'POS':html}));
      if(javaScriptEnabled) await page.addInitScript(()=>{window.matchMedia=()=>{throw Error()}});
      await page.goto(origin+'/conoce-lanzo/recuperacion');
      if(javaScriptEnabled) await page.getByText('No se completó la revisión',{exact:true}).waitFor();
      await restored(page);
      await page.click('#retry');
      await page.waitForURL(origin+'/');
      console.info('PASS emergency',javaScriptEnabled?'diagnosis failed':'no JS');
    } finally { await page.close(); }
  }
  for(const [name,doc] of Object.entries({
    unknown:index.replace(entry,'/unknown.js'),absent:index.replace(entry,''),critical:index.replace(entry,other),
    duplicate:index+'<script type="module" src="/other.js"></script>',missing:''
  })) await check('D02 '+name,async(page,fixture)=>{
    fixture.change(doc);
    await page.click('#repair');
    await ready(page);
    assert.deepEqual(await page.evaluate(()=>window.calls),[]);
    assert.equal((await read(page)).history.at(-1),'blocked');
    await refresh(page);
    assert.equal((await read(page)).action,'version');
    assert(await page.isHidden('#repair'));
  });
  await check('D02 before put',async(page,fixture)=>{
    await page.evaluate(()=>{window.defer='open'});
    await page.click('#repair');
    await page.waitForFunction(()=>!!window.finish);
    fixture.change(index.replace(entry,other));
    await page.evaluate(()=>window.finish(false));
    await ready(page);
    assert.equal((await read(page)).history.at(-1),'blocked');
    assert.deepEqual(await page.evaluate(()=>window.calls),['open','open done']);
  });
  for(const change of ['document','publication','registration','freeze','update']) {
    await check('D02 late '+change,async(page,fixture)=>{
      await page.evaluate(kind=>{window.defer=kind},change==='update'?'update':'put');
      await page.click('#repair');
      await page.waitForFunction(()=>!!window.finish);
      if(change==='publication') fixture.publish(null);
      else if(change==='registration') await page.evaluate(()=>{window.reg={...window.reg}});
      else if(change==='freeze') await page.evaluate(()=>document.dispatchEvent(new Event('freeze')));
      else fixture.change(index.replace(entry,other));
      await page.evaluate(()=>window.finish(false));
      await ready(page);
      assert.match((await read(page)).history.at(-1),/^(blocked|partial)$/);
      assert.equal(await page.evaluate(()=>window.calls.filter(x=>x==='put').length),Number(change!=='update'));
      assert.doesNotMatch(await page.innerText('#title'),/verificados|solicitada/i);
    });
  }
  await check('D03 waiting',async(page,fixture)=>{
    for(const id of ['b'.repeat(40)+build.slice(40),build.slice(0,41)+'2001-01-01T00:00:00.000Z',null,build]){
      await page.evaluate(id=>window.waiting(id),id);
      await refresh(page);
      assert.equal((await read(page)).action,'waiting');
      assert(await page.isHidden('#repair'));
      if(id && id!==build){
        assert.match(await page.innerText('#intro'),/distinta.*publicada/i);
        assert.match(await page.innerText('#steps'),/revisa de nuevo/i);
      } else assert.equal(await page.innerText('#title'),id?'Actualización lista':'Versión en espera');
      await page.click('#copy');
      assert.equal(JSON.parse(await page.evaluate(()=>window.copied)).registration[1].build,id||'sin verificar');
    }
    await page.evaluate(()=>{window.swap=true});
    await refresh(page);
    assert.equal((await read(page)).action,'conflict');
    assert(await page.isHidden('#repair'));
    fixture.publish(null);
    await refresh(page);
    assert.equal((await read(page)).action,'version');
    assert.doesNotMatch(await page.innerText('article'),/actualización lista/i);
    assert.deepEqual(await page.evaluate(()=>window.calls),[]);
  });
  for(const width of [390,1280]) await check('D04 keyboard '+width,async page=>{
    await page.setViewportSize({width,height:820});
    for(const missing of [0,1,0]){
      await page.evaluate(n=>{window.missing=n},missing);
      await refresh(page);
      assert.equal(await page.evaluate(()=>document.activeElement.id),'refresh');
      const order=missing?['repair','retry']:['retry','repair'];
      const focused=()=>page.evaluate(()=>document.activeElement.id);
      for(const id of order){
        await page.keyboard.press('Tab');
        assert.equal(await focused(),id);
      }
      await page.keyboard.press('Shift+Tab');
      assert.equal(await focused(),order[0]);
      assert(await page.evaluate(([a,b])=>document.getElementById(a).offsetTop<document.getElementById(b).offsetTop,order));
    }
    await page.focus('#copy');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('#result').textContent.includes('copiado'));
    assert.equal(await page.evaluate(()=>document.activeElement.id),'copy');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    assert(await page.isVisible('#report'));
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'report');
    await page.focus('#repair');
    await page.keyboard.press('Enter');
    await ready(page);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'title');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'retry');
  });
  if(failures.length) throw new AggregateError(failures,'Recovery transitions failed');
}
