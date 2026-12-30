// Synthetic-only visual verification of the actual CloudFinalStatsGrid.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const modulePath = process.env.LOY_REPORTING_PLAYWRIGHT;
if (!modulePath) throw new Error('LOY_REPORTING_PLAYWRIGHT must point to an installed Playwright module');
const playwright = await import(pathToFileURL(modulePath).href);
const chromium = playwright.chromium || playwright.default?.chromium;
const out = process.env.LOY_REPORTING_OUTPUT;
if (!out) throw new Error('LOY_REPORTING_OUTPUT is required');
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
try {
  for (const [device, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
      for (const scenario of ['active', 'suspended', 'zero', 'missing', 'incomplete', 'none']) {
        await page.goto(`http://127.0.0.1:5189/scripts/qa/loy-reporting-01/?theme=${theme}&scenario=${scenario}`);
        const card = page.locator('.stat-card-modern').filter({ hasText: 'Monedero aplicado' });
        if (scenario === 'none') assert.equal(await card.count(), 0);
        else {
          assert.equal(await card.count(), 1);
          const value = scenario === 'zero' ? '$0.00' : scenario === 'missing' ? 'No disponible' : scenario === 'incomplete' ? 'Incompleto' : '$3.00';
          assert.equal((await card.locator('.card-value-small').innerText()).trim(), value);
        }
        const collected = page.locator('.stat-card-modern').filter({ hasText: 'Cobrado' }).first();
        assert.equal((await collected.locator('.card-value-main').innerText()).trim(), '$12.00');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${device}/${theme}/${scenario} horizontal overflow`);
        await page.screenshot({ path: `${out}/${device}-${theme}-${scenario}.png`, fullPage: true });
      }
      await page.close();
    }
  }
  console.log('PASS: 24 synthetic dashboard renders, four viewport/theme combinations, six states');
} finally { await browser.close(); }
