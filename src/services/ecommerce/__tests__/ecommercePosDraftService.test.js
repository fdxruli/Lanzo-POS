import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appState: null,
  productState: { items: [] },
  catalogProducts: new Map(),
  queryProductById: vi.fn(),
  tenantReadiness: vi.fn(),
  activeState: null,
  getOrder: vi.fn(),
  claim: vi.fn(),
  prepareCloud: vi.fn(),
  cloudHandle: null,
  persistCloud: vi.fn(),
  confirm: vi.fn(),
  release: vi.fn(),
  verifyCash: vi.fn(),
  upsert: vi.fn(),
  switchOrder: vi.fn(),
  updateStatus: vi.fn(),
  updateOrder: vi.fn(),
  removeLocal: vi.fn()
}));

vi.mock('../../../store/useAppStore', () => ({
  useAppStore: { getState: () => mocks.appState }
}));

vi.mock('../../../store/usePosCatalogStore', () => ({
  usePosCatalogStore: { getState: () => mocks.productState }
}));

vi.mock('../../products/productCatalogQueryService', () => ({
  queryPosCatalogProductById: mocks.queryProductById
}));

vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: { capture: () => mocks.cloudHandle }
}));

vi.mock('../../db/tenantRuntimeRouter', () => ({
  getTenantRuntimeReadiness: mocks.tenantReadiness
}));

vi.mock('../../db/dexie', () => ({
  db: { table: vi.fn() },
  STORES: { SALES: 'sales', FINANCIAL_INTENTS: 'financial_intents' }
}));

vi.mock('../../../hooks/pos/useActiveOrders', () => ({
  useActiveOrders: { getState: () => mocks.activeState }
}));

vi.mock('../ecommerceOrderService', () => ({
  getEcommerceOrder: mocks.getOrder,
  claimEcommerceOrderPosDraft: mocks.claim,
  prepareEcommerceCloudAuthority: mocks.prepareCloud,
  confirmEcommerceOrderPosDraft: mocks.confirm,
  releaseEcommerceOrderPosDraft: mocks.release
}));

vi.mock('../ecommercePosCashGate', () => ({
  ECOMMERCE_POS_CASH_REQUIRED: 'ECOMMERCE_POS_CASH_REQUIRED',
  verifyEcommercePosPreparationCash: (...args) => mocks.verifyCash(...args)
}));

import {
  getEcommercePosContextIdentity,
  mapEcommerceOrderToPosDraft,
  prepareEcommerceOrderPosDraft,
  retryReleaseEcommerceDraft
} from '../ecommercePosDraftService';

const orderId = '97910ac6-3f21-4d7c-97d8-e829d0a141a7';
const draftId = `ecom-${orderId}`;

const baseOrder = (posDraft = {}) => ({
  id: orderId,
  code: 'EC-00000012',
  status: 'accepted',
  fulfillmentMethod: 'delivery',
  customer: { name: 'PII', phone: '9610000000', address: 'Privada', notes: 'Privadas' },
  totals: { subtotal: 50, deliveryFee: 10, discountTotal: 0, taxTotal: 0, total: 60, currency: 'MXN' },
  items: [{
    id: 'order-item-1',
    sourceProductId: 'product-1',
    publishedProductId: 'published-1',
    productName: 'Nombre aceptado',
    unitPrice: 25,
    quantity: 2,
    options: { salsa: 'BBQ' }
  }],
  posDraft: {
    status: 'none',
    draftId: null,
    claimToken: null,
    isClaimedByCurrentActor: false,
    ...posDraft
  }
});

const localProduct = () => ({
  id: 'product-1',
  name: 'Nombre POS actual',
  price: 30,
  isActive: true,
  saleType: 'unit',
  batchManagement: { enabled: true }
});

const localDraft = ({ token = 'opaque-claim', status = 'prepared', id = draftId } = {}) => ({
  id,
  items: [{ id: 'product-1', name: 'Nombre POS actual', quantity: 2, price: 25 }],
  origin: 'ecommerce',
  ecommerceOrderId: orderId,
  ecommerceOrderCode: 'EC-00000012',
  ecommerceLicenseIdentity: getEcommercePosContextIdentity(mocks.appState),
  ecommerceClaimToken: token,
  ecommerceDraftStatus: status
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.verifyCash.mockResolvedValue({ status: 'open', success: true, context: { fixture: 'open-cash' } });
  mocks.appState = {
    licenseDetails: { license_key: 'license-secret' },
    currentDeviceRole: 'staff',
    currentStaffUser: { id: 'staff-1', permissions: { ecommerce: true, pos: true } }
  };
  mocks.productState = { items: [localProduct()] };
  mocks.catalogProducts = new Map([['product-1', localProduct()]]);
  mocks.queryProductById.mockImplementation(async (productId) => {
    const product = mocks.catalogProducts.get(productId) || null;
    return product && product.isActive !== false && product.is_active !== false
      && !product.deletedAt && !product.deleted_at && !product.deletedTimestamp
      ? product
      : null;
  });
  mocks.tenantReadiness.mockReturnValue({ ready: true, runtime: null });
  mocks.activeState = {
    activeOrders: new Map(),
    upsertEcommerceDraft: mocks.upsert,
    persistEcommerceCloudPreparation: mocks.persistCloud,
    switchOrder: mocks.switchOrder,
    updateEcommerceDraftStatus: mocks.updateStatus,
    updateOrder: mocks.updateOrder,
    removeEcommerceDraftLocal: mocks.removeLocal
  };
  mocks.removeLocal.mockImplementation((id) => {
    mocks.activeState.activeOrders.delete(id);
    return { success: true };
  });
  mocks.updateOrder.mockImplementation((id, updates) => {
    const current = mocks.activeState.activeOrders.get(id);
    if (current) mocks.activeState.activeOrders.set(id, { ...current, ...updates });
  });
  mocks.updateStatus.mockImplementation((id, status) => {
    const current = mocks.activeState.activeOrders.get(id);
    if (current) mocks.activeState.activeOrders.set(id, { ...current, ecommerceDraftStatus: status });
    return true;
  });
  mocks.upsert.mockImplementation((draft) => {
    const created = !mocks.activeState.activeOrders.has(draft.id);
    mocks.activeState.activeOrders.set(draft.id, draft);
    return { success: true, created, order: draft };
  });
  mocks.getOrder.mockResolvedValue({ success: true, order: baseOrder() });
  mocks.claim.mockImplementation(async () => ({
    success: true,
    changed: true,
    order: baseOrder({ status: 'claimed', claimToken: 'opaque-claim', isClaimedByCurrentActor: true })
  }));
  mocks.confirm.mockResolvedValue({
    success: true,
    changed: true,
    order: { fulfillment: { internalStatus: 'preparing', status: 'preparing', version: 2 } }
  });
  mocks.release.mockResolvedValue({ success: true, changed: true });
  mocks.cloudHandle = { actorKey: 'staff:staff-1', deviceRef: 'local-device', assertCurrent: vi.fn() };
  mocks.prepareCloud.mockResolvedValue({ success: true, generation: 'generation-cloud',
    attemptId: 'attempt-cloud', claimToken: 'token-cloud', actorKey: 'staff:staff-1', deviceRef: 'device-cloud' });
  mocks.persistCloud.mockImplementation(async draft => {
    mocks.activeState.activeOrders.set(draft.id, draft);
    return { success: true, created: true, order: draft };
  });
});

describe('ecommercePosDraftService', () => {
  it('maps the server-resolved sourceProductId while excluding customer PII from the draft', () => {
    const result = mapEcommerceOrderToPosDraft({
      order: baseOrder(),
      products: [localProduct()],
      licenseIdentity: 'context-1',
      claimToken: 'opaque-claim'
    });

    expect(result.success).toBe(true);
    expect(result.draft.id).toBe(draftId);
    expect(result.draft.items[0]).toMatchObject({
      id: 'product-1',
      name: 'Nombre POS actual — Salsa: BBQ',
      ecommerceBasePosName: 'Nombre POS actual',
      ecommerceConfigurationSummary: 'Salsa: BBQ',
      price: 25,
      currentPosPrice: 30,
      ecommerceSnapshotName: 'Nombre aceptado',
      ecommerceOptions: { salsa: 'BBQ' },
      priceSource: 'ecommerce_snapshot',
      needsInventoryResolution: true
    });
    expect(baseOrder().items[0].publishedProductId).toBe('published-1');
    const persisted = JSON.stringify(result.draft);
    expect(persisted).not.toContain('9610000000');
    expect(persisted).not.toContain('Privada');
    expect(persisted).not.toContain('Privadas');
    expect(persisted).not.toContain('PII');
  });

  it('fails atomically and reports every missing or inactive product', () => {
    const order = baseOrder();
    order.items.push({ ...order.items[0], id: 'order-item-2', sourceProductId: 'product-2', productName: 'Faltante' });
    const result = mapEcommerceOrderToPosDraft({
      order,
      products: [{ ...localProduct(), isActive: false }],
      licenseIdentity: 'context-1',
      claimToken: 'opaque-claim'
    });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_POS_DRAFT_PRODUCT_MISSING' });
    expect(result.missingProducts.map((item) => item.productName)).toEqual(['Nombre aceptado', 'Faltante']);
    expect(result).not.toHaveProperty('draft');
  });

  it('reads remote state once and creates one deterministic draft for a double click', async () => {
    let resolveRemote;
    mocks.getOrder.mockReturnValue(new Promise((resolve) => { resolveRemote = resolve; }));

    const first = prepareEcommerceOrderPosDraft({ order: baseOrder() });
    const second = prepareEcommerceOrderPosDraft({ order: baseOrder() });
    expect(mocks.getOrder).toHaveBeenCalledTimes(1);

    resolveRemote({ success: true, order: baseOrder() });
    await Promise.all([first, second]);

    expect(mocks.claim).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      claimToken: 'opaque-claim',
      draftId
    }));
    expect(mocks.activeState.activeOrders.get(draftId)).toMatchObject({
      ecommerceDraftStatus: 'prepared',
      ecommerceOperationalStatus: 'preparing'
    });
  });

  it('resolves the order product by canonical ID when it is absent from the current POS page', async () => {
    mocks.productState.items = [{ ...localProduct(), id: 'different-filtered-page-product' }];

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: true, draftId });
    expect(mocks.queryProductById).toHaveBeenCalledTimes(1);
    expect(mocks.queryProductById).toHaveBeenCalledWith('product-1');
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      items: [expect.objectContaining({ id: 'product-1', currentPosPrice: 30, price: 25 })]
    }));
  });

  it('prepares an accepted order before the POS catalog page has been visited', async () => {
    mocks.productState.items = [];

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: true, draftId });
    expect(mocks.queryProductById).toHaveBeenCalledWith('product-1');
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      items: [expect.objectContaining({ id: 'product-1', price: 25 })]
    }));
  });

  it('blocks a new preparation before claim, local draft, reservation or Cloud preparation when Caja is closed', async () => {
    const cashContext = { licenseKey: 'business-1', actorKey: 'staff:staff-1', localStationKey: 'local:device:one' };
    mocks.verifyCash.mockResolvedValueOnce({
      status: 'closed',
      success: false,
      code: 'ECOMMERCE_POS_CASH_REQUIRED',
      message: 'Abre Caja para pasar pedidos en línea al Punto de Venta.',
      context: cashContext
    });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({
      success: false,
      code: 'ECOMMERCE_POS_CASH_REQUIRED',
      cashContext
    });
    expect(mocks.getOrder).toHaveBeenCalledTimes(1);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.activeState.activeOrders.size).toBe(0);
  });

  it('keeps the active-order limit message before the Caja preflight', async () => {
    mocks.appState.enableMultipleOrders = false;
    mocks.activeState.activeOrders.set('cashier-cart', {
      id: 'cashier-cart', checkoutDraft: true, status: 'open', items: [{ id: 'local-item' }], total: 25
    });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({
      success: false,
      message: 'Termina la orden activa antes de preparar un pedido ecommerce.'
    });
    expect(mocks.verifyCash).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('queries each unique source product ID once and never searches by name or price', async () => {
    mocks.catalogProducts.set('product-2', { ...localProduct(), id: 'product-2', price: 45 });
    const order = baseOrder();
    order.items.push({ ...order.items[0], id: 'order-item-1-repeat' });
    order.items.push({ ...order.items[0], id: 'order-item-2', sourceProductId: 'product-2' });
    mocks.getOrder.mockResolvedValue({ success: true, order });
    mocks.claim.mockResolvedValue({
      success: true,
      changed: true,
      order: {
        ...order,
        posDraft: { status: 'claimed', claimToken: 'opaque-claim', isClaimedByCurrentActor: true }
      }
    });

    const result = await prepareEcommerceOrderPosDraft({ order });

    expect(result.success).toBe(true);
    expect(mocks.queryProductById.mock.calls.map(([id]) => id)).toEqual(['product-1', 'product-2']);
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      items: expect.arrayContaining([
        expect.objectContaining({ id: 'product-1', price: 25 }),
        expect.objectContaining({ id: 'product-1', price: 25 }),
        expect.objectContaining({ id: 'product-2', price: 25 })
      ])
    }));
  });

  it('distinguishes a catalog runtime that is not ready from a missing product', async () => {
    mocks.tenantReadiness.mockReturnValue({ ready: false, runtime: null });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_POS_DRAFT_CATALOG_NOT_READY' });
    expect(result.code).not.toBe('ECOMMERCE_POS_DRAFT_PRODUCT_MISSING');
    expect(mocks.queryProductById).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      claimToken: 'opaque-claim',
      reason: 'catalog_not_ready'
    }));
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('treats a tenant runtime generation change during lookup as stale context', async () => {
    const runtime1 = { ready: true, runtime: { opaqueId: 'tenant-a', databaseName: 'tenant-a-db', generation: 4 } };
    const runtime2 = { ready: true, runtime: { opaqueId: 'tenant-a', databaseName: 'tenant-a-db', generation: 5 } };
    mocks.tenantReadiness
      .mockReturnValueOnce(runtime1)
      .mockReturnValueOnce(runtime1)
      .mockReturnValueOnce(runtime2);

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: false, stale: true, code: 'ECOMMERCE_ORDERS_STALE_RESPONSE' });
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      claimToken: 'opaque-claim',
      reason: 'stale_context'
    }));
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('releases the claim when the actor changes during a canonical product read', async () => {
    let resolveProduct;
    mocks.queryProductById.mockReturnValue(new Promise((resolve) => { resolveProduct = resolve; }));
    const pending = prepareEcommerceOrderPosDraft({ order: baseOrder() });
    await vi.waitFor(() => expect(mocks.queryProductById).toHaveBeenCalledWith('product-1'));
    mocks.appState = {
      licenseDetails: null,
      currentDeviceRole: null,
      currentStaffUser: null
    };
    resolveProduct(localProduct());

    const result = await pending;

    expect(result).toMatchObject({ success: false, stale: true, code: 'ECOMMERCE_ORDERS_STALE_RESPONSE' });
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      claimToken: 'opaque-claim',
      reason: 'stale_context'
    }));
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('opens an existing local draft only when remote prepared identity matches completely', async () => {
    const existing = localDraft();
    mocks.activeState.activeOrders.set(draftId, existing);
    mocks.getOrder.mockResolvedValue({
      success: true,
      order: baseOrder({
        status: 'prepared',
        draftId,
        claimToken: 'opaque-claim',
        isClaimedByCurrentActor: true
      })
    });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: true, created: false, draftId });
    expect(mocks.switchOrder).toHaveBeenCalledWith(draftId);
    expect(mocks.verifyCash).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('invalidates a released local copy, claims again and confirms with a new token', async () => {
    mocks.activeState.activeOrders.set(draftId, localDraft({ token: 'old-token' }));
    mocks.getOrder.mockResolvedValue({ success: true, order: baseOrder({ status: 'released' }) });
    mocks.claim.mockResolvedValue({
      success: true,
      order: baseOrder({ status: 'claimed', claimToken: 'new-token', isClaimedByCurrentActor: true })
    });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result.success).toBe(true);
    expect(mocks.removeLocal).toHaveBeenCalledWith(draftId);
    expect(mocks.claim).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ claimToken: 'new-token', draftId }));
  });

  it.each([
    ['claimed', 'ECOMMERCE_POS_DRAFT_IN_PROGRESS'],
    ['prepared', 'ECOMMERCE_POS_DRAFT_ALREADY_PREPARED']
  ])('does not open or claim a local copy when remote is %s by another device', async (status, code) => {
    mocks.activeState.activeOrders.set(draftId, localDraft({ token: 'old-token' }));
    mocks.getOrder.mockResolvedValue({
      success: true,
      order: baseOrder({ status, draftId: status === 'prepared' ? draftId : null, isClaimedByCurrentActor: false, claimToken: null })
    });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: false, code });
    expect(mocks.removeLocal).toHaveBeenCalledWith(draftId);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.switchOrder).not.toHaveBeenCalled();
  });

  it('does not reuse a local draft when the remote token changed', async () => {
    mocks.activeState.activeOrders.set(draftId, localDraft({ token: 'old-token' }));
    mocks.getOrder.mockResolvedValue({
      success: true,
      order: baseOrder({ status: 'prepared', draftId, claimToken: 'new-token', isClaimedByCurrentActor: true })
    });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result.success).toBe(true);
    expect(mocks.removeLocal).toHaveBeenCalledWith(draftId);
    expect(mocks.switchOrder).not.toHaveBeenCalled();
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({ ecommerceClaimToken: 'new-token' }));
  });

  it('fails closed when the remote prepared draftId differs from the deterministic local id', async () => {
    mocks.activeState.activeOrders.set(draftId, localDraft());
    mocks.getOrder.mockResolvedValue({
      success: true,
      order: baseOrder({ status: 'prepared', draftId: 'another-draft', claimToken: 'opaque-claim', isClaimedByCurrentActor: true })
    });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT' });
    expect(mocks.removeLocal).toHaveBeenCalledWith(draftId);
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('removes the local copy when the order is no longer accepted', async () => {
    mocks.activeState.activeOrders.set(draftId, localDraft());
    mocks.getOrder.mockResolvedValue({ success: true, order: { ...baseOrder(), status: 'rejected' } });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_ORDER_INVALID_TRANSITION' });
    expect(mocks.removeLocal).toHaveBeenCalledWith(draftId);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('releases the claim and never writes a partial draft when a product is missing', async () => {
    mocks.productState.items = [];
    mocks.catalogProducts.clear();
    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result.code).toBe('ECOMMERCE_POS_DRAFT_PRODUCT_MISSING');
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({
      orderId,
      claimToken: 'opaque-claim',
      reason: 'product_missing'
    }));
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('treats an inactive catalog product as unavailable and cleans up the claim', async () => {
    mocks.catalogProducts.set('product-1', { ...localProduct(), isActive: false });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_POS_DRAFT_PRODUCT_MISSING' });
    expect(result.missingProducts).toEqual([expect.objectContaining({ sourceProductId: 'product-1' })]);
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({ reason: 'product_missing' }));
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('keeps confirm plus release failure recoverable and fail-closed', async () => {
    mocks.confirm.mockResolvedValue({ success: false, code: 'CONFIRM_FAILED' });
    mocks.release.mockResolvedValueOnce({ success: false, code: 'RELEASE_FAILED' });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });
    const stored = mocks.activeState.activeOrders.get(draftId);

    expect(result).toMatchObject({ success: false, code: 'CONFIRM_FAILED', releaseRecoveryRequired: true });
    expect(stored).toMatchObject({
      origin: 'ecommerce',
      ecommerceDraftStatus: 'error_releasing',
      ecommerceClaimToken: 'opaque-claim',
      ecommerceReleaseRecoveryRequired: true
    });
    expect(mocks.removeLocal).not.toHaveBeenCalled();

    mocks.release.mockResolvedValueOnce({ success: true });
    const retried = await retryReleaseEcommerceDraft({ orderId, draftId });
    expect(retried.success).toBe(true);
    expect(mocks.release).toHaveBeenLastCalledWith(expect.objectContaining({
      orderId,
      claimToken: 'opaque-claim',
      reason: 'retry_release'
    }));
    expect(mocks.removeLocal).toHaveBeenCalledWith(draftId);
  });

  it('does not create a draft when the remote detail arrives after logout', async () => {
    let resolveRemote;
    mocks.getOrder.mockReturnValue(new Promise((resolve) => { resolveRemote = resolve; }));
    const pending = prepareEcommerceOrderPosDraft({ order: baseOrder() });
    mocks.appState = { licenseDetails: null, currentDeviceRole: null, currentStaffUser: null };

    resolveRemote({ success: true, order: baseOrder() });
    const result = await pending;

    expect(result.stale).toBe(true);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('changes context identity when license, staff or POS permission changes', () => {
    const initial = getEcommercePosContextIdentity(mocks.appState);
    expect(initial).toMatch(/^ecomctx-/);
    expect(initial).not.toContain('license-secret');

    const otherStaff = getEcommercePosContextIdentity({
      ...mocks.appState,
      currentStaffUser: { id: 'staff-2', permissions: { ecommerce: true, pos: true } }
    });
    const otherLicense = getEcommercePosContextIdentity({
      ...mocks.appState,
      licenseDetails: { license_key: 'other-license' }
    });
    const revoked = getEcommercePosContextIdentity({
      ...mocks.appState,
      currentStaffUser: { id: 'staff-1', permissions: { ecommerce: true, pos: false } }
    });

    expect(otherStaff).not.toBe(initial);
    expect(otherLicense).not.toBe(initial);
    expect(revoked).toBeNull();
  });
});

describe('protected Cloud preparation consumer', () => {
  it('uses the backend capability, persists the original identity and never invokes legacy claim or confirmation', async () => {
    mocks.getOrder.mockResolvedValue({ success: true, order: { ...baseOrder(), cloudPreparationRequired: true } });
    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });
    expect(result).toMatchObject({ success: true, draftId, cloudPreparationPending: true });
    expect(mocks.prepareCloud).toHaveBeenCalledWith(expect.objectContaining({ orderId }));
    expect(mocks.persistCloud).toHaveBeenCalledWith(expect.objectContaining({
      id: draftId, ecommerceCloudAuthorityGeneration: 'generation-cloud',
      ecommerceConversionAttemptId: 'attempt-cloud', ecommerceClaimToken: 'token-cloud',
      ecommerceConversionActorIdentity: 'staff:staff-1', ecommerceCloudAuthorityDeviceRef: 'device-cloud',
      ecommerceCheckoutGateStatus: 'blocked', ecommerceRemoteConversionStatus: 'reserved'
    }), mocks.cloudHandle, null);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('does not fall back after acquisition response loss', async () => {
    mocks.getOrder.mockResolvedValue({ success: true, order: { ...baseOrder(), cloudPreparationRequired: true } });
    mocks.prepareCloud.mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_ORDERS_NETWORK_UNAVAILABLE' });
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({ success: false });
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({ success: true });
    expect(mocks.prepareCloud).toHaveBeenCalledTimes(2);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('retains the remote generation after local persistence fails and retries the same preparation', async () => {
    mocks.getOrder.mockResolvedValue({ success: true, order: { ...baseOrder(), cloudPreparationRequired: true } });
    mocks.persistCloud.mockRejectedValueOnce(new Error('DB_WRITE_FAILED'));
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({
      success: false, code: 'ECOMMERCE_CHECKOUT_STATE_PERSIST_FAILED', preserveEcommerceReservation: true
    });
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({ success: true });
    expect(mocks.persistCloud.mock.calls[0][0].ecommerceCloudAuthorityGeneration)
      .toBe(mocks.persistCloud.mock.calls[1][0].ecommerceCloudAuthorityGeneration);
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.removeLocal).not.toHaveBeenCalled();
  });

  it('keeps a remotely acquired preparation pending if the captured actor changes before persistence', async () => {
    mocks.getOrder.mockResolvedValue({ success: true, order: { ...baseOrder(), cloudPreparationRequired: true } });
    mocks.prepareCloud.mockImplementationOnce(async () => {
      mocks.cloudHandle.assertCurrent.mockImplementation(() => { throw new Error('ACTOR_CONTEXT_STALE'); });
      return { success: true, generation: 'generation-cloud', attemptId: 'attempt-cloud',
        claimToken: 'token-cloud', actorKey: 'staff:staff-1', deviceRef: 'device-cloud' };
    });
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({
      success: false, stale: true, preserveEcommerceReservation: true
    });
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('does not replace an existing Cloud preparation with a legacy draft', async () => {
    mocks.activeState.activeOrders.set(draftId, { ...localDraft(), ecommerceCloudAuthorityGeneration: 'original' });
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({
      success: false, code: 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT'
    });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.removeLocal).not.toHaveBeenCalled();
  });
});
