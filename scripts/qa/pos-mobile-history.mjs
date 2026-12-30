// Run with FINANCIAL_QA_PLAYWRIGHT and FINANCIAL_QA_CHROMIUM from the Chromium lab.
import { createServer } from 'vite';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(process.env.FINANCIAL_QA_PLAYWRIGHT).href);
const server = await createServer({ configFile:false, envFile:false, server:{host:'127.0.0.1'}, plugins:[{
  name:'mobile-history',
  configureServer(vite) {
    vite.middlewares.use('/history.html', (_,res) => {
      res.setHeader('Content-Type','text/html');
      res.end(`<meta name="viewport" content="width=device-width"><main></main><script type="module">
import React from '/node_modules/.vite/deps/react.js';
import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';
import {useMobileCartModal,usePosModals} from '/src/hooks/pos/usePosModals.js';
import {useDismissibleHistoryLayer} from '/src/hooks/useDismissibleHistoryLayer.js';
history.replaceState({page:0},'','?previous');
history.pushState({page:1},'','?pos');
function App(){
 const cart=useMobileCartModal(),modal=usePosModals();
 const dismiss=useDismissibleHistoryLayer({isOpen:!!modal.activeModal,onDismiss:()=>modal.closeModal(),layerId:'pos-'+(modal.activeModal||'modal')});
 const button=(text,fn)=>React.createElement('button',{onClick:fn},text);
 const open=name=>()=>{cart.closeCartForModalTransition();modal.openModal(name)};
 return cart.isOpen?React.createElement('div',null,button('Pago',open('payment')),button('Receta',open('prescription'))):
 modal.activeModal==='prescription'?button('Continuar',()=>modal.openModal('payment')):
 modal.activeModal?button('Cancelar',()=>dismiss()):button('Carrito',cart.openCart)
}
ReactDOM.createRoot(document.querySelector('main')).render(React.createElement(React.StrictMode,null,React.createElement(App)));
</script>`);
    });
  }
}],optimizeDeps:{noDiscovery:true,include:['react','react-dom/client']} });
await server.listen();
const browser=await chromium.launch({executablePath:process.env.FINANCIAL_QA_CHROMIUM});
try {
 const page=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:390,height:844}});
 page.on('pageerror',console.error);
 page.setDefaultTimeout(45000);
 await page.goto(server.resolvedUrls.local[0]+'history.html');
 const button=name=>page.getByRole('button',{name,exact:true});
 await button('Carrito').waitFor();
 const base=await page.evaluate(()=>history.length);
 for(const [index,path] of ['Pago','Receta','Pago','Pago','Pago'].entries()){
   await button('Carrito').tap();
   await button(path).tap();
   if(path==='Receta')await button('Continuar').tap();
   await button('Cancelar').waitFor();
   assert.equal(await page.evaluate(()=>history.length),base+1);
   if(index<2)await page.goBack();
   else await button('Cancelar').tap();
   await button('Carrito').waitFor();
   await page.waitForFunction(()=>history.state.page===1&&!history.state.__lanzoDismissibleLayer);
   console.log(path,await page.evaluate(()=>history.length));
 }
 await page.goBack();
 await page.waitForFunction(()=>history.state.page===0);
} finally {await browser.close();await server.close()}
