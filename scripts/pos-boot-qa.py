"""Run against synthetic Vite servers. See .github/workflows/pos-boot.yml."""
import argparse
from shutil import which

from playwright.sync_api import sync_playwright


def check_login(page):
    login = page.get_by_text("Acceder con licencia", exact=True)
    failure = page.get_by_text("No pudimos iniciar Lanzo POS", exact=True)
    login.or_(failure).first.wait_for(state="visible", timeout=60000)
    if not login.is_visible():
        raise AssertionError(page.locator("body").inner_text())


def check_boot(browser, origin, catalog_first=False, preview=False, baseline=False):
    context = browser.new_context(service_workers="allow" if preview else "block")
    context.route("**/*", lambda route: route.continue_()
                  if route.request.url.startswith(origin) else route.abort())
    page = context.new_page()
    if catalog_first:
        # Make the problematic import win the race between bootstrap modules.
        page.add_init_script("""
            window.catalogReady = import('/src/services/products/productCatalogQueryService.js')
                .then(() => null, error => String(error));
        """)
    page.goto(origin, wait_until="domcontentloaded")
    if catalog_first:
        error = page.evaluate("window.catalogReady")
        if error:
            raise AssertionError(error)
    check_login(page)
    if catalog_first:
        same = page.evaluate("""async () => {
            const bridge = await import('/src/services/database.js');
            const dexie = await import('/src/services/db/dexie.js');
            const tenant = await import('/src/services/db/tenantRuntimeRouter.js');
            const runtime = await import('/src/services/db/databaseRuntime.js');
            return bridge.db === dexie.db && dexie.db === tenant.db &&
                bridge.STORES === dexie.STORES &&
                bridge.retryLocalDatabaseRecovery === runtime.retryLocalDatabaseRecovery;
        }""")
        if not same:
            raise AssertionError("Tenant database or recovery identity changed")
    print("PASS", "catalog first" if catalog_first else "normal boot", origin)
    if preview:
        page.wait_for_function("navigator.serviceWorker.controller?.state === 'activated'",
                               timeout=60000)
        cached = page.evaluate("""async () => {
            const names = (await caches.keys()).filter(name => name.includes('precache'));
            const keys = await Promise.all(names.map(async name => (await caches.open(name)).keys()));
            return keys.flat().map(req => new URL(req.url).pathname);
        }""")
        chunks = [path for path in cached if path.startswith("/assets/usePosCatalogStore-")]
        receipts = [path for path in cached if path.startswith("/assets/CashCloseReceiptDialog-")]
        print("Precache", len(cached), chunks, "cash receipt", receipts)
        if not cached or (not baseline and not chunks):
            raise AssertionError("Missing POS precache")
        if not baseline and (not any(path.endswith(".js") for path in receipts)
                             or not any(path.endswith(".css") for path in receipts)):
            raise AssertionError("Missing cold-offline cash receipt assets")
        page.close()  # Release the POS single-tab lock before a cold navigation.
        context.set_offline(True)
        offline = context.new_page()
        response = offline.goto(origin, wait_until="domcontentloaded")
        if not response or not response.from_service_worker or offline.evaluate("navigator.onLine"):
            raise AssertionError("Expected offline navigation served by the worker")
        check_login(offline)
        for chunk in [*chunks, *receipts]:
            with offline.expect_response(origin.rstrip("/") + chunk) as received:
                offline.evaluate("path => fetch(path).then(r => r.text())", chunk)
            if not received.value.from_service_worker or not received.value.ok:
                raise AssertionError(chunk)
        if receipts:
            receipt_js = next(path for path in receipts if path.endswith(".js"))
            if not offline.evaluate("path => import(path).then(m => typeof m.default === 'function')", receipt_js):
                raise AssertionError("Cash receipt module was not available on the first offline use")
            print("PASS first offline cash receipt module and stylesheet")
        print("PASS offline boot and worker responses")
    context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=5182)
    parser.add_argument("--preview", action="store_true")
    parser.add_argument("--baseline", action="store_true", help="BASE predates the separate POS chunk")
    args = parser.parse_args()
    url = f"http://127.0.0.1:{args.port}/"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=which("chromium"),
            args=["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])
        if not args.preview:
            check_boot(browser, url, catalog_first=True)
        check_boot(browser, url, preview=args.preview, baseline=args.baseline)
        browser.close()
