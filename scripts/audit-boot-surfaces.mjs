// Chromium, React 19 ref cleanup, real Suspense and the production inline supervisor.
// Run with the same temporary playwright-core install as audit-boot-recovery.mjs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const watch = await readFile('scripts/boot-watch.js','utf8');
const fixture = await build({
  stdin: { resolveDir:process.cwd(), loader:'jsx', contents:`
    import React, {Suspense} from 'react';
    import {createRoot} from 'react-dom/client';
    import {flushSync} from 'react-dom';
    import {authSurface,operationalSurface,recoverySurface,protectedSurface} from './src/pwa/bootSurface';
    import StartupRecoveryLink from './src/components/common/StartupRecoveryLink';
    const root=createRoot(document.querySelector('#root'));
    window.signals=[];
    window.lanzoWhenUsable(()=>window.signals.push('complete'));
    addEventListener('lanzo-ui',e=>window.signals.push(e.detail));
    window.live=true;
    window.lanzoScope(()=>window.live);
    const stall = new Promise(()=>{});
    function Route({mode}){
      if(mode==='lazy') throw stall;
      if(mode==='text') return <p>Preparando datos…</p>;
      if(mode==='support') return <a href="mailto:test@example.invalid">Contactar a soporte</a>;
      if(mode==='disabled') return <button ref={recoverySurface} disabled>Reintentar</button>;
      if(mode==='recovery') return <StartupRecoveryLink/>;
      if(mode==='migration') return <section ref={protectedSurface}>Migrando</section>;
      if(mode==='login') return <input ref={authSurface} aria-label="Usuario"/>;
      if(mode==='opacity') return <section style={{opacity:0}}><button ref={authSurface}>Entrar</button></section>;
      return <main ref={operationalSurface}><h1>Productos</h1><p role="alert">Información</p></main>;
    }
    window.show=mode=>flushSync(()=>root.render(mode==='empty'?null:
      <div><nav><button>Menú</button></nav>
        <Suspense fallback={<p>Cargando módulo...</p>}><Route mode={mode}/></Suspense>
      </div>));
  ` },
  write:false, jsx:'automatic', bundle:true, define:{'process.env.NODE_ENV':'"production"'}
});
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium'});
try {
  const page=await browser.newPage();
  page.on('pageerror', error=>{throw error});
  await page.clock.install();
  const check=async (help,kind=null,verified=!!kind)=>{
    const actual=await page.evaluate(()=>[
      !document.querySelector('#boot-help').hidden, window.signals,window.lanzoVerifiedBuild||null
    ]);
    assert.deepEqual(actual,[help,kind?['complete',kind]:[],verified?'B':null]);
  };
  await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<meta name="lanzo-build" content="B"><div id="root"></div><aside id="boot-help" hidden><small></small></aside>'}));
  const start=async(mode, mismatch=false)=>{
    await page.goto('http://127.0.0.1:8297/');
    await page.evaluate(bad=>{
      sessionStorage.setItem('lanzo:update-target',bad?'C':'B');
      sessionStorage.setItem('lanzo.target',JSON.stringify({v:2,source:'A',target:'B',at:Date.now()-500}));
    },mismatch);
    await page.addScriptTag({content:watch});
    await page.addScriptTag({content:fixture.outputFiles[0].text});
    await page.evaluate(value=>window.show(value),mode);
    await page.clock.runFor(80);
  };
  for (const mode of ['lazy','text','empty','disabled','support','opacity']) {
    await start(mode);
    await check(false);
    await page.clock.fastForward(26000);
    await check(true);
    console.log(mode,'pending, independent help');
  }
  await page.evaluate(()=>document.querySelector('section').style.opacity='1');
  await page.clock.runFor(100);
  await check(false,'auth');
  await start('login',true);
  await check(false,'auth',false);
  await start('ready');
  await check(false,'operational');
  await page.evaluate(()=>window.show('lazy'));
  await page.clock.runFor(150);
  await page.clock.fastForward(26000);
  await check(true,'operational');
  await page.evaluate(()=>window.show('ready'));
  await page.clock.runFor(100);
  await check(false,'operational');
  for(const mode of ['recovery','migration']) {
    await start(mode);
    await page.clock.fastForward(70000);
    await check(false);
  }
  await start('text');
  await page.evaluate(()=>{
    window.show('ready');
    window.show('text');
    window.noise=setInterval(()=>document.querySelector('nav').append(' '),500);
  });
  await page.clock.runFor(26000);
  await check(true);
  await page.clock.fastForward(45000);
  await page.evaluate(()=>{clearInterval(window.noise);window.live=false;window.show('ready')});
  await page.clock.runFor(100);
  await check(true);
  await page.evaluate(()=>{window.live=true;window.show('login')});
  await page.clock.runFor(100);
  await check(false,'auth');
  await start('lazy');
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{value:true,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(50000);
  await check(false);
  await page.evaluate(()=>{
    delete document.hidden;
    window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
  });
  await page.clock.runFor(14000);
  await page.evaluate(()=>window.show('ready'));
  await page.clock.runFor(100);
  await check(false,'operational');
  console.log('auth, recovery, alert, late mount, stale context, remount, hidden and resume OK');
} finally { await browser.close(); }
