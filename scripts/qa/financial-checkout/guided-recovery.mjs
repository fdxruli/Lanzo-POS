import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function runGuidedRecovery({ browser, origin, output }) {
  for (const fault of [false, true]) {
    const name = fault ? 'fault' : 'probe';
    const context = await browser.newContext({ viewport: { width: fault ? 390 : 1280, height: 844 },
      isMobile: fault, hasTouch: fault, colorScheme: fault ? 'dark' : 'light' });
    await context.route(url => url.origin !== origin, route => route.abort());
    const page = await context.newPage();
    const state = () => page.evaluate(() => globalThis.financialQA.cloudEvidence());
    const click = label => page.getByRole('button', { name: label, exact: true }).click();
    try {
      await page.goto(origin + '/?scenario=cloud');
      await page.waitForFunction(() => globalThis.financialQA);
      await page.evaluate(() => {
        globalThis.results = [];
        window.addEventListener('lanzo:checkout-recovery-result', e => globalThis.results.push(e.detail));
      });
      await click('Agregar producto QA');
      await click('Cobrar');
      await page.evaluate(() => globalThis.financialQA.armCloudResponseLoss());
      await click('Confirmar Pago');
      await page.getByText('CLOUD_COMMIT_UNCERTAIN', { exact: true }).waitFor();
      // Capture the baseline after S2 settles its first automatic receipt read.
      await page.waitForFunction(() => globalThis.results.some(r => r.code === 'CHECKOUT_RECOVERY_PENDING'));
      const before = await state();
      const [intent] = before.intents;
      assert.equal(intent.status, 'PENDING_RECEIPT');
      assert.equal(before.activeOrders[0].checkoutParkedAttemptId, before.activeOrders[0].checkoutAttemptId);
      assert.doesNotMatch(await page.locator('body').innerText(), /Estamos consultando/);
      await page.screenshot({ path: join(output, name + '-before.png'), fullPage: true });
      if (process.env.SHELL_QA) {
        await page.evaluate(dark => globalThis.mountGuidedPos(dark), fault);
        const tab = page.getByRole('button', { name: /En revisión/i });
        await tab.waitFor();
        await page.screenshot({ path: join(output, name + '-shell.png'), fullPage: true });
        await tab.click();
        if (fault) await click('Revisar pedido');
        const verify = page.getByRole('button', { name: 'Verificar estado del cobro' });
        await verify.waitFor();
        await page.screenshot({ path: join(output, name + '-detail.png'), fullPage: true });
        await page.evaluate(() => globalThis.financialQA.restoreFinancialReceipt());
        // Selecting A may itself finish the bounded passive pass.
        if (await verify.isVisible()) {
          await verify.click({timeout: 3000}).catch(async error => {
            if (!(await state()).sales.length) throw error;
          });
        }
      } else {
        await page.evaluate(() => globalThis.financialQA.restoreFinancialReceipt());
        if (fault) {
          await page.evaluate(async () => {
            globalThis.financialQA.failCartOnce();
            await globalThis.financialQA.recoverCloudWithCoordinator();
          });
        } else await click('Verificar estado del cobro');
      }
      await page.waitForFunction(() => globalThis.results.some(r => r.state === 'confirmed'), null, { timeout: 25000 });
      if (process.env.SHELL_QA) {
        await page.getByText(/Venta confirmada ·/).waitFor();
        if (fault) {
          await page.locator('.mobile-pos-cart-modal').waitFor({ state: 'detached' });
          await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Estado de los pedidos');
        }
        await page.getByRole('link', { name: /historial y comprobantes/ }).waitFor();
        await page.screenshot({ path: join(output, name + '-success.png'), fullPage: true });
      }
      const after = await state();
      const results = await page.evaluate(() => globalThis.results);
      await writeFile(join(output, name + '.json'), JSON.stringify({before, after, results}, null, 2));
      if (fault && !process.env.SHELL_QA) assert.equal(await page.evaluate(() => globalThis.qaCartFailure), true);
      const [applied] = after.intents;
      for (const field of ['id','idempotencyKey','requestHash','saleId','originActorKey','dispatchAttemptCount']) {
        assert.equal(applied[field], intent[field]);
      }
      assert.equal(applied.status, 'COMPLETED');
      assert.equal(applied.projectionStatus, 'APPLIED');
      assert.equal(applied.dispatchAttemptCount, 1);
      assert.equal(after.transport.dispatches.length, 1);
      if (!process.env.SHELL_QA) assert.equal(after.transport.receipts.length, before.transport.receipts.length + 1);
      assert.equal(after.sales.length, 1);
      assert.equal(after.sales[0].posFolio, 'QA-000001');
      assert.equal(results.filter(r => r.state === 'confirmed').at(-1).message.split(' · ')[1], 'QA-000001');
      assert.equal(after.sales[0].cloudSaleId, applied.responseSaleId);
      assert.equal(after.sales[0].payments.length, 1);
      assert.equal(after.transactionLogs.filter(log => log.saleId === intent.saleId && log.status === 'COMPLETED').length, 1);
      assert.ok(!after.activeOrders.some(o => o.id === intent.saleId));
      assert.ok(!results.some(r => r.message?.includes('no coinciden')));
      assert.doesNotMatch(await page.locator('body').innerText(), /sigue sin confirmarse|no coincide con el recibo/);
      await page.screenshot({ path: join(output, name + '-after.png'), fullPage: true });
      console.log(name, 'PASS');
    } catch (error) {
      console.error(await page.locator('body').innerText(), await page.evaluate(() => globalThis.results));
      throw error;
    } finally { await context.close(); }
  }
}
