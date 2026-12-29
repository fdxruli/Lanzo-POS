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
    import AdminLoginModal from './src/components/common/AdminLoginModal';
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
    window.show=mode=>flushSync(()=>root.render(mode==='empty'?null:mode==='admin'?<AdminLoginModal/>:
      <div><nav><button>Menú</button></nav>
        <Suspense fallback={<p>Cargando módulo...</p>}><Route mode={mode}/></Suspense>
      </div>));
  ` },
  plugins:[{
    name:'account recovery browser fixture dependencies',
    setup(build){
      build.onResolve({filter:/adminRecoveryService$/},()=>({path:'admin-recovery-service',namespace:'boot-qa'}));
      build.onLoad({filter:/admin-recovery-service$/,namespace:'boot-qa'},()=>({loader:'js',contents:`
        export async function redeemPasswordRecovery(){
          if(window.accountMode==='pending') return new Promise(resolve=>window.finishAccountRecovery=resolve);
          if(window.accountMode==='success') return {success:true,username:'fixture-owner'};
          return {success:false,code:'RECOVERY_CODE_INVALID'};
        }
        export function validRecoveryPassword(value){return typeof value==='string' && value.length>=8 && /[a-z]/i.test(value) && /[0-9]/.test(value)}
        export function recoveryErrorMessage(result){return result?.code==='RECOVERY_CODE_INVALID'?'Código incorrecto.':'No pudimos confirmar la recuperación.'}
      `}));
      build.onResolve({filter:/store\/useAppStore$/},()=>({path:'boot-app-store',namespace:'boot-qa'}));
      build.onLoad({filter:/boot-app-store$/,namespace:'boot-qa'},()=>({loader:'jsx',resolveDir:process.cwd(),contents:`
        const state={
          handleAdminLogin:async()=>({success:false}),handleFreeDeviceTakeover:async()=>({success:false}),
          resumeAdminSessionPreparation:async()=>({success:false}),initializeApp:async()=>({status:'failed'}),
          logout(){},returnToLicenseAccessChoice(){},pendingAdminSessionResult:null,
          adminLoginMessage:null,adminLoginError:null,actorAuthorityRecovery:null,
          licenseDetails:{license_key:'synthetic-qa',plan_code:'pro'},adminLoginLicenseKey:'synthetic-qa',
          companyProfile:{business_name:'Comercio sintético'},currentDeviceRole:'admin',currentAdminUser:null,
          appStatus:'admin_login_required'
        };
        export function useAppStore(selector){return selector(state)}
        useAppStore.getState=()=>state;
      `}));
      build.onResolve({filter:/services\/db\/databaseRecoveryState$/},()=>({path:'database-errors',namespace:'boot-qa'}));
      build.onLoad({filter:/database-errors/,namespace:'boot-qa'},()=>({loader:'js',contents:'export const classifyDatabaseError=()=>null'}));
      build.onResolve({filter:/services\/auth\/actorAuthorityErrors$/},()=>({path:'actor-errors',namespace:'boot-qa'}));
      build.onLoad({filter:/actor-errors/,namespace:'boot-qa'},()=>({loader:'js',contents:'export const classifyActorAuthorityError=()=>null'}));
      build.onResolve({filter:/AuthPageLayout$/},()=>({path:'auth-layout',namespace:'boot-qa'}));
      build.onLoad({filter:/auth-layout$/,namespace:'boot-qa'},()=>({loader:'jsx',resolveDir:process.cwd(),contents:'export default function AuthPageLayout({children,footer}){return <div>{children}{footer}</div>} export function AuthPageFooter({children}){return <nav>{children}</nav>}'}));
      build.onResolve({filter:/LicenseContextSummary$/},()=>({path:'license-context',namespace:'boot-qa'}));
      build.onLoad({filter:/license-context$/,namespace:'boot-qa'},()=>({loader:'jsx',resolveDir:process.cwd(),contents:'export default function LicenseContextSummary(){return null}'}));
      build.onResolve({filter:/hooks\/usePostDowngradeCashPending$/},()=>({path:'takeover',namespace:'boot-qa'}));
      build.onLoad({filter:/takeover/,namespace:'boot-qa'},()=>({loader:'js',contents:'export const markFreeDeviceTakeoverCompleted=()=>{}'}));
      build.onResolve({filter:/config\/appVersion$/},()=>({path:'app-version',namespace:'boot-qa'}));
      build.onLoad({filter:/app-version/,namespace:'boot-qa'},()=>({loader:'js',contents:'export const APP_VERSION_LABEL="synthetic-qa"'}));
      build.onResolve({filter:/services\/support\/supportContact$/},()=>({path:'support-contact',namespace:'boot-qa'}));
      build.onLoad({filter:/support-contact/,namespace:'boot-qa'},()=>({loader:'js',contents:'export const copyTextToClipboard=async()=>true'}));
      build.onResolve({filter:/diagnostics\/protectedCheckoutDiagnosis$/},()=>({path:'checkout-diagnosis',namespace:'boot-qa'}));
      build.onLoad({filter:/checkout-diagnosis/,namespace:'boot-qa'},()=>({loader:'js',contents:'export const readProtectedCheckoutDiagnosis=async()=>({status:"unavailable"})'}));
      build.onResolve({filter:/PreloginSupportAccess$/},()=>({path:'support-access',namespace:'boot-qa'}));
      build.onLoad({filter:/support-access$/,namespace:'boot-qa'},()=>({loader:'jsx',resolveDir:process.cwd(),contents:`export default function PreloginSupportAccess({triggerLabel}){return <button type="button">{triggerLabel}</button>}`}));
    }
  }],
  loader:{'.css':'empty'},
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
  const start=async(mode, mismatch=false, resizeMode=null)=>{
    await page.goto('http://127.0.0.1:8297/');
    await page.evaluate(bad=>{
      sessionStorage.setItem('lanzo:update-target',bad?'C':'B');
      sessionStorage.setItem('lanzo.target',JSON.stringify({v:2,source:'A',target:'B',at:Date.now()-500}));
    },mismatch);
    if(resizeMode) await page.evaluate(value=>{
      if(value==='missing') Object.defineProperty(window,'ResizeObserver',{configurable:true,value:undefined});
      else if(value==='constructor-failure') Object.defineProperty(window,'ResizeObserver',{configurable:true,value:class{constructor(){throw Error('synthetic unavailable')}}});
      else if(value==='observe-failure') Object.defineProperty(window,'ResizeObserver',{configurable:true,value:class{observe(){throw Error('synthetic observe failure')}disconnect(){}}});
    },resizeMode);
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
  await start('admin');
  await check(false,'auth');
  await page.getByRole('button',{name:'¿Olvidaste tus datos de acceso?'}).click();
  await page.getByRole('heading',{name:'Recuperar acceso'}).waitFor();
  await page.clock.fastForward(26000);
  await check(false,'auth');
  await page.evaluate(()=>dispatchEvent(new Event('offline')));
  await page.getByLabel('Código recibido de soporte').fill('synthetic-code');
  await page.getByLabel('Nueva contraseña',{exact:true}).fill('Newpass123');
  await page.getByLabel('Confirmar nueva contraseña').fill('Newpass123');
  assert.equal(await page.getByRole('button',{name:'Guardar nueva contraseña'}).isDisabled(),true);
  await check(false,'auth');
  await page.evaluate(()=>dispatchEvent(new Event('online')));
  await page.evaluate(()=>{window.accountMode='pending'});
  await page.getByRole('button',{name:'Guardar nueva contraseña'}).click();
  await page.getByRole('button',{name:'Confirmando recuperación…'}).waitFor();
  await page.clock.fastForward(26000);
  await check(false,'auth');
  await page.evaluate(()=>window.finishAccountRecovery({success:false,code:'RECOVERY_CODE_INVALID'}));
  await page.getByRole('alert').waitFor();
  await check(false,'auth');
  await page.evaluate(()=>{window.accountMode='success'});
  await page.getByRole('button',{name:'Guardar nueva contraseña'}).click();
  await page.getByText('fixture-owner').waitFor();
  await page.clock.fastForward(26000);
  await check(false,'auth');
  await page.getByRole('button',{name:'Volver al inicio de sesión'}).click();
  await page.getByLabel('Usuario').waitFor();
  await check(false,'auth');
  assert.deepEqual(await page.evaluate(()=>window.signals),['complete','auth']);
  await page.evaluate(()=>window.show('empty'));
  await page.clock.fastForward(26000);
  await check(true,'auth');
  console.log('AdminLoginModal recovery remains stable offline, errored, pending, successful, returned and after true loss');
  for(const resizeMode of ['missing','constructor-failure','observe-failure']) {
    await start('ready',false,resizeMode);
    await check(false,'operational');
    await page.evaluate(()=>window.show('lazy'));
    await page.clock.runFor(150);
    await page.clock.fastForward(26000);
    await check(true,'operational');
    await page.evaluate(()=>window.show('ready'));
    await page.clock.runFor(100);
    await check(false,'operational');
    console.log('ResizeObserver '+resizeMode+' degrades safely');
  }
  console.log('auth, recovery, alert, late mount, stale context, remount, hidden and resume OK');
} finally { await browser.close(); }
