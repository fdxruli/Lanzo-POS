"""Cold boot regression. Requires Python Playwright and Chromium.

From the repository root, in separate terminals:
VITE_SUPABASE_URL=https://qa.invalid VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-qa npm run dev -- --port 5182 --host 127.0.0.1 --strictPort
python scripts/pos-boot-qa.py
"""
from shutil import which

from playwright.sync_api import sync_playwright

ORIGIN = "http://127.0.0.1:5182/"


def check_boot(browser, catalog_first):
    context = browser.new_context(service_workers="block")
    context.route("**/*", lambda route: route.continue_()
                  if route.request.url.startswith(ORIGIN) else route.abort())
    page = context.new_page()
    if catalog_first:
        # Make the problematic import win the race between bootstrap modules.
        page.add_init_script("""
            window.catalogReady = import('/src/services/products/productCatalogQueryService.js')
                .then(() => null, error => String(error));
        """)

    page.goto(ORIGIN, wait_until="domcontentloaded")
    if catalog_first:
        error = page.evaluate("window.catalogReady")
        if error:
            raise AssertionError(error)

    login = page.get_by_text("Acceder con licencia", exact=True)
    failure = page.get_by_text("No pudimos iniciar Lanzo POS", exact=True)
    login.or_(failure).first.wait_for(state="visible", timeout=60000)
    if not login.is_visible():
        raise AssertionError(page.locator("body").inner_text())
    print("PASS", "catalog first" if catalog_first else "normal boot")
    context.close()


with sync_playwright() as playwright:
    chromium = playwright.chromium.launch(executable_path=which("chromium"))
    check_boot(chromium, catalog_first=True)
    check_boot(chromium, catalog_first=False)
    chromium.close()
