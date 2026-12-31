import { build } from 'esbuild';
import { writeFile } from 'node:fs/promises';
const { chromium } = await import(process.env.UPDATE_QA_PLAYWRIGHT || '/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs');
const bundle = await build({ stdin: { contents: "import {sha256} from '@noble/hashes/sha2.js';window.sha=sha256", resolveDir: process.cwd() }, bundle:true, minify:true, write:false });
const browser = await chromium.launch({ executablePath:'/usr/bin/chromium',args:['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.route('http://localhost/**', route => route.fulfill({contentType:'text/html', body:'<html></html>'}));
  await page.goto('http://localhost/');
  await page.addScriptTag({ path:'node_modules/dexie/dist/dexie.min.js' });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const cdp = await page.context().newCDPSession(page);
  const results = [];
  for (const cpu of [4,6]) {
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:cpu});
    for (const n of [1967,20000]) {
      const rows = await page.evaluate(async n => {
        const db = new Dexie('isolated'+n);
        db.version(1).stores({ offers:'id,listId,barcode,normalizedName,quality,rowNumber,[listId+rowNumber],[listId+barcode],[listId+quality]' });
        await db.open();
        const result = [];
        const tasks = [];
        const observer = new PerformanceObserver(l => tasks.push(...l.getEntries().map(e=>e.duration)));
        observer.observe({type:'longtask'});
        const worker = new Worker(URL.createObjectURL(new Blob([`onmessage=async ({data})=>postMessage(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(data))))`])));
        let gets=0;
        const get=IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get=function(...args){gets++;return get.apply(this,args)};
        for (const mode of ['insert100','insert200','insertSplit200','worker100','pipeline100','sync25']) {
          if(mode.startsWith('insert')) await db.offers.clear();
          const size=Number(mode.match(/\d+/)[0]);
          tasks.length=gets=0;
          const start=performance.now();
          let busy=0, maxSlice=0;
          const measure=fn=>{
            const t=performance.now();
            const value=fn();
            const ms=performance.now()-t;
            busy+=ms;
            maxSlice=Math.max(maxSlice,ms);
            return value;
          };
          if(mode.startsWith('insert')){
            for(let i=0;i<n;i+=size){
              const records=measure(()=>Array.from({length:Math.min(n-i,size)},(_,j)=>({
                id:'list:'+(i+j),listId:'list',rowNumber:i+j,barcode:String(i+j).padStart(13,'0'),
                normalizedName:'producto '+(i+j),quality:'valid',currency:'MXN',description:'Producto '+(i+j),
                finalPrice:{state:'valid',amount:'17.84'},listPrice:{state:'valid',amount:'18.20'},issues:[],promotion:'N/A',
                fieldEvidence:{barcode:{source:'csv',raw:String(i+j)}},presentation:'pieza'
              })));
              await db.transaction('rw',db.offers,async()=>{
                const part=mode==='insertSplit200'?50:size;
                for(let j=0;j<records.length;j+=part) await measure(()=>db.offers.bulkAdd(records.slice(j,j+part)));
              });
            }
          } else await db.transaction('rw',db.offers,async()=>{
            const hash=window.sha.create();
            let pending;
            const flush=async()=>{
              if(!pending.bytes) await Dexie.waitFor(pending.promise);
              hash.update(new Uint8Array(pending.bytes));
            };
            for(let i=0;i<n;i+=size){
              const page=await db.offers.where('[listId+rowNumber]').between(['list',i],['list',n]).limit(size).toArray();
              if(mode==='pipeline100'){
                if(pending) await flush();
                pending={};
                pending.promise=new Promise(resolve=>{
                  worker.onmessage=e=>{pending.bytes=e.data;resolve()};
                  measure(()=>worker.postMessage(page));
                });
              } else if(mode==='worker100'){
                const bytes=await Dexie.waitFor(new Promise(resolve=>{
                  worker.onmessage=e=>resolve(e.data);
                  measure(()=>worker.postMessage(page));
                }));
                hash.update(new Uint8Array(bytes));
              } else measure(()=>hash.update(new TextEncoder().encode(JSON.stringify(page))));
            }
            if(pending) await flush();
            hash.digest();
          });
          const elapsed=performance.now()-start;
          await new Promise(resolve=>setTimeout(resolve,60));
          result.push({mode,elapsed,busy,maxSlice,gets,longTasks:tasks.length,maxTask:Math.max(0,...tasks)});
        }
        observer.disconnect();
        IDBObjectStore.prototype.get=get;
        worker.terminate();
        await db.delete();
        return result;
      },n);
      results.push({cpu,n,rows});
      await writeFile('docs/reports/SUPPLIER-CATALOG-01-R14-ALTERNATIVES.json',JSON.stringify(results,null,2)+'\n');
    }
  }
} finally {await browser.close();}
