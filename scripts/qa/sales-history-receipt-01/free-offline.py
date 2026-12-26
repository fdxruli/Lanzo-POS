"""Run from repo root against a synthetic POS build. Only license/profile responses are fixtures."""
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from functools import partial
from threading import Thread
from shutil import which
from playwright.sync_api import sync_playwright
import json
import sys

out = Path('docs/qa/evidence/sales-history-receipt-01')
server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory=sys.argv[1]))
Thread(target=server.serve_forever, daemon=True).start()
origin = 'http://127.0.0.1:%d/' % server.server_port
features = dict.fromkeys('cloud_pos_sync cloud_products_sync staff_roles cloud_cash_sync cloud_sales_cashier cloud_sales_credit cloud_sales_sync_base cloud_customer_credit_sync cloud_customers_sync'.split(), False)
license_data = dict(license_key='FREE-QA-1234-5678', license_id='11111111-1111-4111-8111-111111111111',
                    product_name='Lanzo Local', plan_code='free_trial', max_devices=1, device_id='qa-device',
                    features=features, device_role='admin', valid=True)
session = dict(success=True, valid=True, license_id=license_data['license_id'], device_id='qa-device',
               admin_user=dict(id='qa-owner', username='ownerqa', is_owner=True, name='Muse QA'),
               admin_session_id='qa-session', admin_session_token='qa-token', device_security_token='qa-synthetic',
               admin_session_expires_at='2030-01-01T00:00:00Z', details=license_data)
profile = dict(business_name='Muse QA', name='Muse QA', business_type='abarrotes',
               license_key=license_data['license_key'], timezone='America/Mexico_City')
rpc = dict(create_free_license=dict(success=True, details=license_data, device_security_token='qa-synthetic'),
           admin_enroll_owner_on_device=session, verify_admin_session=session, verify_license=session,
           get_business_profile_anon=dict(success=True, data=profile),
           pos_list_post_downgrade_cash_sessions=dict(success=True, sessions=[]))

snapshot = """async () => {
 const [tenant] = (await indexedDB.databases()).filter(d=>d.name.startsWith('LanzoDB_t_'));
 const db = await new Promise(resolve=>{
   const q=indexedDB.open(tenant.name); q.onsuccess=()=>resolve(q.result)
 });
 const names = [...db.objectStoreNames];
 const tx=db.transaction(names,'readonly');
 const rows=await Promise.all(names.map(name=>new Promise(resolve=>{
   const q=tx.objectStore(name).getAll(); q.onsuccess=()=>resolve([name,q.result])
 })));
 db.close();
 return Object.fromEntries(await Promise.all(rows.map(async ([name,values])=>{
   const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(values)));
   return [name,[values.length,Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('')]]
 })))
}"""

with sync_playwright() as w:
    browser = w.chromium.launch(executable_path=which('chromium'))
    c = browser.new_context()
    p = c.new_page()
    errors = []
    p.on('pageerror', lambda error: errors.append(str(error)))
    def respond(route):
        key = route.request.url.split('/')[-1].split('?')[0]
        if key in rpc:
            route.fulfill(json=rpc[key])
        else:
            route.abort()
    c.route('https://**/*', respond)
    def click(text):
        p.get_by_text(text, exact=True).filter(visible=True).first.click()
    def fill(index, value):
        p.locator('input:visible').nth(index).fill(value)
    try:
        p.goto(origin)
        click('Crear mi licencia gratuita')
        fill(0, 'Muse QA')
        click('Continuar')
        click('Abarrotes / Tienda')
        click('Continuar')
        for index, value in enumerate(['Muse QA','ownerqa','Demo123456','Demo123456']):
            fill(index, value)
        click('Continuar')
        click('Entendido')
        click('Productos')
        click('Agregar Producto')
        for index, value in [(0,'Agua Muse'),(2,'8'),(3,'15'),(6,'10')]:
            fill(index,value)
        click('Guardar producto')
        p.get_by_text('1 producto mostrado').wait_for()
        click('Caja')
        for index, value in enumerate(['Muse','100','100']):
            fill(index,value)
        click('Confirmar y abrir turno')
        p.get_by_text('APERTURA REQUERIDA',exact=True).wait_for(state='hidden')
        click('Punto de Venta')
        click('Agua Muse')
        click('Cobrar')
        p.locator('input[type=checkbox]:visible').uncheck()
        click('$20')
        click('Confirmar Pago')
        p.get_by_text('9 disponibles',exact=True).wait_for()
        p.wait_for_function("navigator.serviceWorker.controller?.state==='activated'")
        server.shutdown()
        server.server_close()
        c.unroute_all(behavior="wait")
        c.set_offline(True)
        assert p.reload().from_service_worker and not p.evaluate('navigator.onLine')
        click('Ventas y Reportes')
        click('Historial y Papelera')
        click('MQ-01-000001')
        assert p.get_by_text('Ver comprobante', exact=True).is_visible()
        p.wait_for_timeout(12000)
        before = p.evaluate(snapshot)
        assert before['sales'][0] == 1
        p.evaluate("""() => {
          window.writes=[];window.calls=[];
          for(const op of ['add','put','delete','clear']){
            const orig=IDBObjectStore.prototype[op];
            IDBObjectStore.prototype[op]=function(...args){writes.push([this.name,op]);return orig.apply(this,args)}
          }
          const fetch=window.fetch;
          window.fetch=(...args)=>{calls.push(new URL(args[0]?.url || args[0],location.href).pathname);return fetch.apply(window,args)}
        }""")
        # Control for dashboard refreshes on focus, without opening a receipt.
        with p.expect_popup() as control:
            p.evaluate("() => {window.open('about:blank')}")
        control.value.wait_for_timeout(350)
        control.value.close()
        p.wait_for_timeout(1500)
        background = p.evaluate('calls.splice(0)')
        click('Ver comprobante')
        dialog = p.locator('.historical-receipt-dialog')
        p.get_by_text('Total comercial original', exact=True).wait_for()
        receipt = dialog.inner_text()
        for value in ['Agua Muse','15.00','20.00','5.00','MQ-01-000001']:
            assert value in receipt, value
        with p.expect_download() as download:
            click('Descargar imagen')
        download.value.save_as(out/'free-offline.png')
        with p.expect_popup() as popup:
            click('Imprimir')
        doc = popup.value
        doc.wait_for_function("document.body.innerText.includes('Agua Muse')")
        doc.wait_for_timeout(250)
        doc.pdf(path=out/'free-print.pdf')
        doc.close()
        p.get_by_label('Cerrar comprobante').click()
        p.wait_for_timeout(1500)
        after = p.evaluate(snapshot)
        evidence = dict(offline=True, serverStopped=True, syntheticAuth=True, before=before, after=after,
                        writes=p.evaluate('writes'), control=background, requests=p.evaluate('calls'), pageErrors=errors)
        (out/'free-offline.json').write_text(json.dumps(evidence,indent=2))
        assert before == after and not evidence['writes'] and not errors
        reads = {'/rest/v1/rpc/' + name for name in ('get_legal_policy_state', 'pos_list_post_downgrade_cash_sessions', 'get_business_profile_anon', 'ecommerce_admin_get_portal')}
        assert set(evidence['requests']) <= set(background) <= reads
        print('PASS',len(before),'stores')
        browser.close()
    except Exception:
        print(errors, p.locator('body').inner_text()[-600:])
        raise
