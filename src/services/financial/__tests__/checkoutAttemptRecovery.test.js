import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bindCheckoutFinancialIntent,
  checkoutAttemptFields,
  countCommercialOrders,
  ECOMMERCE_CHECKOUT_RECOVERY_STATE,
  getEcommerceCheckoutRecoveryState,
  isParkedEcommerceFinancialReview,
  isPendingEcommerceFinancialReviewFence,
  preferredCommercialOrderId,
  checkoutIntentsForOrder,
  checkoutIntentLocalSaleReferences,
  verifyCheckoutAbort,
  releaseCheckoutWithoutIntent
} from '../checkoutAttemptRecovery';
import { financialRequestHashV1 } from '../financialCanonicalV1';

const stores = { TRANSACTION_LOG: 'transaction_log', SALES: 'sales', FINANCIAL_INTENTS: 'financial_intents' };
const actorHandle = { actorKey: 'admin:a', generation: 1, deviceRef: 'device-a',
  tenant: { opaqueId: 'tenant-a', databaseName: 'tenant-a-db' }, assertCurrent() {} };
const attemptId = 'attempt-a';
const orderId = 'order-a';
const binding = { orderId, attemptId };
const attempt = { id: 'intent-a', operationType: 'sale.cashier_inventory', idempotencyKey: 'key-a',
  requestPayload: { sale: { local_sale_id: orderId } }, status: 'PREPARED' };
let db;
let sales;
let intents;
const release = (actor = actorHandle) => releaseCheckoutWithoutIntent({ db, stores, orderId, attemptId, actorHandle: actor });
const allocate = () => db.transaction('rw', sales, intents, async () => {
  await bindCheckoutFinancialIntent({ sales, intent: attempt, binding, actorHandle });
  await intents.add(attempt);
});
beforeEach(async () => {
  db = new Dexie('checkout-recovery-' + crypto.randomUUID());
  db.version(1).stores({ transaction_log: 'id', sales: 'id,status', financial_intents: 'id,operationType,&idempotencyKey' });
  await db.open();
  sales = db.table(stores.SALES);
  intents = db.table(stores.FINANCIAL_INTENTS);
  await sales.put({ id: orderId, status: 'open', checkoutDraft: true, isLockedForCheckout: true,
    items: [{ id: 'product-a', quantity: 1 }], ...checkoutAttemptFields({ isSaved: false }, attemptId, actorHandle, '2026-11-28T10:00:00Z'),
    checkoutSaleTimestamp: '2026-11-28T10:01:00Z' });
});
afterEach(async () => { await db.delete(); });
describe('durable checkout recovery transaction', () => {
  it('classifies financial uncertainty without inferring a confirmed receipt from local confirmation', () => {
    expect(getEcommerceCheckoutRecoveryState({
      id: 'ecom-order-a', origin: 'ecommerce',
      ecommercePaymentConfirmedAt: '2026-12-20T12:00:00.000Z',
      ecommerceConversionStatus: 'processing_sale'
    })).toBe(ECOMMERCE_CHECKOUT_RECOVERY_STATE.FINANCIAL_RESULT_UNCERTAIN);

    expect(getEcommerceCheckoutRecoveryState({ id: 'ecom-order-a', origin: 'ecommerce' }, {
      financialIntent: { status: 'COMPLETED', dispatchAttemptCount: 1, projectionStatus: 'PENDING' }
    })).toBe(ECOMMERCE_CHECKOUT_RECOVERY_STATE.RECEIPT_CONFIRMED_PROJECTION_PENDING);
    expect(getEcommerceCheckoutRecoveryState({ id: 'ecom-order-a', origin: 'ecommerce' }, {
      financialIntent: { status: 'PREPARED', dispatchAttemptCount: 0 }
    })).toBe(ECOMMERCE_CHECKOUT_RECOVERY_STATE.PREPARED_NO_DISPATCH);
  });

  it('gives a sale-confirmation recovery path precedence over an expired ecommerce claim', () => {
    const order = {
      id: 'ecom-order-a', origin: 'ecommerce',
      ecommerceConversionStatus: 'confirmation_pending', ecommerceConvertedSaleId: 'sale-a',
      ecommerceRemoteDraftStatus: 'none', ecommerceRemoteClaimOwned: false, ecommerceRemoteClaimValid: false
    };
    expect(getEcommerceCheckoutRecoveryState(order))
      .toBe(ECOMMERCE_CHECKOUT_RECOVERY_STATE.SALE_CONFIRMED_CONVERSION_PENDING);
  });

  it('counts a server-protected historical review outside commercial slots and never selects it as a fallback cart', () => {
    const review = {
      id: 'ecom-order-209', origin: 'ecommerce', ecommerceOrderId: 'order-209',
      ecommerceLicenseIdentity: 'license-a', ecommerceFinancialReviewState: 'review_protected',
      ecommerceFinancialReviewGeneration: 'generation-a',
      ecommerceFinancialReview: {
        version: 1, kind: 'historical_protection', state: 'review_protected',
        financialMode: 'unknown', terminalResolution: null,
        orderId: 'ecom-order-209', ecommerceOrderId: 'order-209', generation: 'generation-a',
        licenseIdentity: 'license-a', protectedAt: '2026-12-10T12:00:00Z',
        protectedByActorKey: 'admin:a', protectedByDeviceRef: 'device-a'
      }
    };
    const orders = new Map([[review.id, review], ['commercial', { id: 'commercial' }]]);

    expect(isParkedEcommerceFinancialReview(review)).toBe(true);
    expect(countCommercialOrders(orders)).toBe(1);
    expect(preferredCommercialOrderId(orders)).toBe('commercial');
    expect(preferredCommercialOrderId(new Map([[review.id, review]]))).toBeNull();
    expect(isParkedEcommerceFinancialReview({ ...review, ecommerceFinancialReviewGeneration: 'other' })).toBe(false);
  });

  it('parks a pending historical protection fence without treating it as server proof', () => {
    const pending = {
      id: 'ecom-order-209', origin: 'ecommerce', ecommerceOrderId: 'order-209',
      ecommerceLicenseIdentity: 'license-a', status: 'open', isLockedForCheckout: true,
      ecommerceFinancialReviewPersistencePending: true,
      ecommerceFinancialReviewFence: {
        version: 1, kind: 'historical_review_protection_pending', state: 'server_protection_pending',
        orderId: 'ecom-order-209', ecommerceOrderId: 'order-209', licenseIdentity: 'license-a',
        actorKey: 'admin:a', deviceRef: 'device-a', tenantOpaqueId: 'tenant-a',
        tenantDatabaseName: 'tenant-a-db', createdAt: '2026-12-10T12:00:00Z'
      }
    };
    const orders = new Map([[pending.id, pending], ['commercial', { id: 'commercial' }]]);

    expect(isPendingEcommerceFinancialReviewFence(pending)).toBe(true);
    expect(isParkedEcommerceFinancialReview(pending)).toBe(false);
    expect(countCommercialOrders(orders)).toBe(1);
    expect(preferredCommercialOrderId(orders)).toBe('commercial');
  });

  it('keeps an empty generated POS cart available without charging it a commercial slot', () => {
    const emptyPlaceholder = {
      id: 'sal_m0jg1z00_3b12f1df', items: [], isSaved: false, total: 0,
      customer: null, tableData: null, folio: null
    };

    expect(countCommercialOrders(new Map([[emptyPlaceholder.id, emptyPlaceholder]]))).toBe(0);
    expect(preferredCommercialOrderId(new Map([[emptyPlaceholder.id, emptyPlaceholder]])))
      .toBe(emptyPlaceholder.id);
    for (const meaningfulEmptyCart of [
      { ...emptyPlaceholder, isSaved: true },
      { ...emptyPlaceholder, customer: { id: 'customer-a' } },
      { ...emptyPlaceholder, tableData: { id: 'table-a' } },
      { ...emptyPlaceholder, isLockedForCheckout: true },
      { ...emptyPlaceholder, checkoutAttemptId: 'attempt-a' },
      { ...emptyPlaceholder, total: 1 },
      { ...emptyPlaceholder, id: 'legacy-empty-cart' }
    ]) {
      expect(countCommercialOrders(new Map([[meaningfulEmptyCart.id, meaningfulEmptyCart]])))
        .toBe(1);
    }
  });

  it('never treats orphaned parking evidence as an unsent or available checkout', async () => {
    await sales.update(orderId, { checkoutParkedAttemptId: attemptId });
    expect(await release()).toMatchObject({ outcome: 'pending', reason: expect.any(String) });
    await expect(allocate()).rejects.toThrow('CHECKOUT_FINANCIAL_BINDING_STALE');
    expect(await intents.count()).toBe(0);
    expect((await sales.get(orderId)).isLockedForCheckout).toBe(true);
  });

  it('recovers a confirmed-in-UI attempt before FIN01 allocation and fences late allocation', async () => {
    expect(await release()).toEqual({ outcome: 'released' });
    expect(await sales.get(orderId)).toMatchObject({ isLockedForCheckout: false, checkoutAttemptId: null, items: [{ id: 'product-a', quantity: 1 }] });
    await expect(allocate()).rejects.toThrow('CHECKOUT_FINANCIAL_BINDING_STALE');
    expect(await intents.count()).toBe(0);
  });
  it('keeps the lock after an intent wins the transaction', async () => {
    await allocate();
    expect(await release()).toMatchObject({ outcome: 'pending', reason: expect.any(String) });
    expect(await sales.get(orderId)).toMatchObject({ isLockedForCheckout: true, checkoutFinancialIntentId: attempt.id });
  });
  it('rejects legacy incomplete identity and another device or actor', async () => {
    expect(await release({ ...actorHandle, deviceRef: 'device-b' })).toEqual({ outcome: 'unresolved' });
    expect(await release({ ...actorHandle, actorKey: 'admin:b' })).toEqual({ outcome: 'unresolved' });
    await sales.update(orderId, { checkoutRecoveryVersion: null });
    expect(await release()).toEqual({ outcome: 'unresolved' });
    expect((await sales.get(orderId)).isLockedForCheckout).toBe(true);
  });
  it('serializes concurrent allocation and recovery; cannot both succeed', async () => {
    const results = await Promise.allSettled([allocate(), release()]);
    const row = await sales.get(orderId);
    if (row.isLockedForCheckout) {
      expect(await intents.count()).toBe(1);
      expect(results[1].value.outcome).toBe('pending');
    } else {
      expect(await intents.count()).toBe(0);
      expect(results[0].status).toBe('rejected');
    }
  });
  it('does not release a legacy matching financial intent without a link', async () => {
    await intents.add({ ...attempt, status: 'PENDING_RECEIPT' });
    expect(await release()).toMatchObject({ outcome: 'pending', reason: expect.any(String) });
    expect((await sales.get(orderId)).isLockedForCheckout).toBe(true);
  });
});

it('S1 case 22 retains a draft contradicted by a completed Local transaction', async () => {
  const before = await sales.get(orderId);
  await db.transaction_log.add({ id: 'synthetic', type: 'SALE', saleId: orderId, status: 'COMPLETED' });
  expect((await release()).outcome).toBe('pending');
  expect(await sales.get(orderId)).toEqual(before);
});

it.each([
  { requestPayload: { sale: { localSaleId: orderId } } },
  { canonicalRequest: { sale: { id: orderId } } },
  { checkoutBinding: binding },
  { idempotencyKey: 'sales.cloud_commit:' + orderId },
  { status: 'ABORTED', dispatchAttemptCount: 0, lastReceiptStatus: 'NOT_DISPATCHED',
    lastRecoveryCode: 'FINANCIAL_CHECKOUT_RELEASED_UNSENT', requestPayload: attempt.requestPayload }
  , { saleId: orderId }
])('S1 rejects incomplete, alias or orphan evidence %j', async evidence => {
  await intents.add({ id: 'partial', ...evidence });
  expect(await release()).toMatchObject({ outcome: 'pending', reason: 'financial_evidence' });
  expect((await sales.get(orderId)).checkoutAttemptId).toBe(attemptId);
});

it.each(['saleId', 'orderId', 'localSaleId', 'local_sale_id'])(
  'D08.2 detects an incomplete root %s reference as related evidence', async field => {
    const row = { id: `root-${field}`, [field]: orderId };
    await intents.add(row);
    expect(await checkoutIntentsForOrder(intents, orderId, await sales.get(orderId))).toEqual([row]);
  }
);

it('D08.2 keeps a root-only incomplete reference active and ignores another order', async () => {
  const related = { id: 'root-incomplete', sale_id: orderId };
  const unrelated = { id: 'root-unrelated', orderId: 'other-order' };
  await intents.bulkPut([related, unrelated]);
  expect(await checkoutIntentsForOrder(intents, orderId, await sales.get(orderId))).toEqual([related]);
});

it('D08.4 classifies local intent aliases separately from the Cloud receipt sale id', () => {
  expect(checkoutIntentLocalSaleReferences({
    saleId: orderId,
    sale_id: 'contradictory-local-sale',
    requestPayload: { sale: { id: orderId } },
    responsePayload: { sale: { id: 'cloud-sale-a', local_sale_id: orderId } }
  })).toEqual([orderId, 'contradictory-local-sale', orderId, orderId]);
});

const verifiedAbort = async overrides => {
  const requestPayload = { sale: { local_sale_id: orderId }, items: [], payments: [] };
  const proof = await financialRequestHashV1({ operationType: 'sale.cashier', request: requestPayload,
    actorKey: actorHandle.actorKey });
  return {
    ...proof, id: 'verified-abort', operationType: 'sale.cashier',
    idempotencyKey: `sales.cloud_commit:${orderId}:device-a`,
    ledgerVersion: 1, requestContractVersion: 1, status: 'ABORTED', projectionStatus: 'NOT_REQUIRED',
    originActorKey: actorHandle.actorKey, originActorId: 'a', originActorType: 'admin',
    originActorGeneration: actorHandle.generation, originActorSessionId: 'session-a',
    originDeviceRef: actorHandle.deviceRef, originTenantOpaqueId: actorHandle.tenant.opaqueId,
    originTenantDatabaseName: actorHandle.tenant.databaseName,
    requestPayload, responsePayload: null, completedAt: null, dispatchAttemptCount: 0,
    firstDispatchAt: null, lastDispatchAt: null,
    lastRecoveryCode: 'FINANCIAL_CHECKOUT_RELEASED_UNSENT',
    lastProtocolCode: 'CHECKOUT_ABORTED_BEFORE_DISPATCH', lastReceiptStatus: 'NOT_DISPATCHED',
    ...overrides
  };
};

it('D08.2 excludes a cryptographically valid historical abort', async () => {
  const abort = await verifiedAbort({ saleId: orderId });
  expect(await verifyCheckoutAbort(abort, orderId, actorHandle)).toBe(true);
  await intents.add(abort);
  expect(await checkoutIntentsForOrder(intents, orderId, await sales.get(orderId), actorHandle)).toEqual([]);
});

it('D08.2 retains an abort whose root reference contradicts the hashed order', async () => {
  const abort = await verifiedAbort({ orderId: 'other-order' });
  expect(await verifyCheckoutAbort(abort, orderId, actorHandle)).toBe(false);
  await intents.add(abort);
  expect(await checkoutIntentsForOrder(intents, orderId, await sales.get(orderId), actorHandle)).toEqual([abort]);
});

it('S1 rolls back a release if the actor changes while writing', async () => {
  let revoked = false;
  sales.hook('updating', () => { revoked = true; });
  await expect(release({ ...actorHandle, assertCurrent() { if (revoked) throw new Error('revoked'); } }))
    .rejects.toThrow('revoked');
  expect((await sales.get(orderId)).checkoutAttemptId).toBe(attemptId);
});

it('R3 includes incomplete FIN01 rows related by aliases, bindings, keys and attempt identity', async () => {
  await intents.bulkPut([
    { id: 'related-alias', operationType: undefined, status: 'PENDING_RECEIPT',
      requestPayload: { sale: { localSaleId: orderId } } },
    { id: 'related-binding', status: 'PENDING_RECEIPT', checkoutBinding: { orderId } },
    { id: 'related-attempt', status: 'PENDING_RECEIPT', checkoutAttemptId: attemptId },
    { id: 'related-key', status: 'PENDING_RECEIPT', idempotencyKey: `sales.cloud_commit:${orderId}:device-a` },
    { id: 'other-order', status: 'PENDING_RECEIPT', requestPayload: { sale: { local_sale_id: 'other-order' } } }
  ]);

  const related = await checkoutIntentsForOrder(intents, orderId, await sales.get(orderId));
  expect(related.map(row => row.id).sort()).toEqual([
    'related-alias', 'related-attempt', 'related-binding', 'related-key'
  ]);
});
