import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appState: null,
  productState: { items: [] },
  catalogProducts: new Map(),
  queryProductById: vi.fn(),
  tenantReadiness: vi.fn(),
  activeState: null,
  getOrder: vi.fn(),
  getPreparationState: vi.fn(),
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
  getEcommerceCloudPreparationState: mocks.getPreparationState,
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
// POS credentials use a durable browser fingerprint; Supabase resolves it to
// a different UUID through validate_pos_sync_context.
const localDeviceRef = 'fingerprint:local-pos-device-qa';
const cloudAuthorityDeviceRef = '00000000-0000-0000-0000-00000000000a';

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

const cloudOrderSnapshot = ({ status = 'prepared', reservation = { status: 'reserved', phase: 'fulfillment' } } = {}) => ({
  ...baseOrder({ status, draftId, isClaimedByCurrentActor: false }),
  cloudPreparationRequired: true,
  posConversion: { status: 'reserved', convertedSaleId: null },
  stockReservation: reservation,
  financialStatus: { financialState: 'not_started', reviewProtected: false },
  fulfillment: { internalStatus: 'preparing', status: 'preparing' }
});

const cloudRead = ({ state = 'cloud_preparing', generation = 'generation-cloud', attemptId = 'attempt-cloud', eligible = true,
  successorEligible = false } = {}) => ({
  success: true,
  contractVersion: 3,
  decision: state === 'cloud_preparing' ? 'recover_same_attempt' : successorEligible ? 'successor' : 'blocked',
  orderId,
  generation,
  state,
  claimToken: state === 'cloud_preparing' ? 'token-cloud' : null,
  actorKey: 'staff:staff-1',
  authorityDeviceRef: cloudAuthorityDeviceRef,
  orderStatus: 'accepted',
  draftStatus: 'prepared',
  draftId,
  conversionStatus: 'reserved',
  attemptId,
  reservedSaleId: draftId,
  conversionKey: `ecommerce:${orderId}`,
  preparationEligible: eligible,
  successorEligible
});

const localCloudIdentity = (patch = {}) => ({
  ...localDraft({ token: 'token-cloud', status: 'prepared' }),
  ecommerceCloudAuthorityGeneration: 'generation-cloud',
  ecommerceCloudAuthorityState: 'cloud_preparing',
  ecommerceCloudAuthorityDeviceRef: cloudAuthorityDeviceRef,
  ecommerceCloudLocalDeviceRef: localDeviceRef,
  ecommerceConversionAttemptId: 'attempt-cloud',
  ecommerceConversionActorIdentity: 'staff:staff-1',
  ecommerceCloudTenantOpaqueId: 'tenant-cloud',
  ecommerceCloudTenantDatabaseName: 'cloud-db',
  ecommerceConversionStatus: 'cloud_preparing',
  ...patch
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
  mocks.cloudHandle = { actorKey: 'staff:staff-1', deviceRef: localDeviceRef,
    tenant: { opaqueId: 'tenant-cloud', databaseName: 'cloud-db' }, assertCurrent: vi.fn() };
  mocks.prepareCloud.mockResolvedValue({ success: true, generation: 'generation-cloud',
    attemptId: 'attempt-cloud', claimToken: 'token-cloud', actorKey: 'staff:staff-1',
    authorityDeviceRef: cloudAuthorityDeviceRef });
  mocks.getPreparationState.mockResolvedValue({
    success: true, contractVersion: 3, orderId, decision: 'initial', state: 'none', initialEligible: true
  });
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
    await vi.waitFor(() => expect(mocks.getOrder).toHaveBeenCalledTimes(1));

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

  it('shows the closed Caja prompt before reporting a full order limit without creating effects', async () => {
    mocks.appState.enableMultipleOrders = false;
    mocks.activeState.activeOrders.set('cashier-cart', {
      id: 'cashier-cart', checkoutDraft: true, status: 'open', items: [{ id: 'local-item' }], total: 25
    });
    mocks.verifyCash.mockResolvedValueOnce({
      status: 'closed',
      success: false,
      code: 'ECOMMERCE_POS_CASH_REQUIRED',
      message: 'Abre Caja para pasar pedidos en línea al Punto de Venta.',
      context: { fixture: 'closed-cash' }
    });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({
      success: false,
      code: 'ECOMMERCE_POS_CASH_REQUIRED',
      message: 'Abre Caja para pasar pedidos en línea al Punto de Venta.'
    });
    expect(mocks.verifyCash).toHaveBeenCalledTimes(1);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it.each([
    ['Free Local', false],
    ['Pro Cloud', true]
  ])('%s revalidates Caja before the active-order limit after opening', async (_plan, cloudRequired) => {
    mocks.appState.enableMultipleOrders = false;
    mocks.activeState.activeOrders.set('cashier-cart', {
      id: 'cashier-cart', checkoutDraft: true, status: 'open', items: [{ id: 'local-item' }], total: 25
    });
    const remoteOrder = { ...baseOrder(), ...(cloudRequired ? { cloudPreparationRequired: true } : {}) };
    mocks.getOrder.mockResolvedValue({ success: true, order: remoteOrder });
    mocks.verifyCash
      .mockResolvedValueOnce({ status: 'closed', code: 'ECOMMERCE_POS_CASH_REQUIRED', context: { fixture: 'closed' } })
      .mockResolvedValueOnce({ status: 'open', context: { fixture: 'opened-here' } });

    const closed = await prepareEcommerceOrderPosDraft({ order: baseOrder() });
    expect(closed).toMatchObject({ success: false, code: 'ECOMMERCE_POS_CASH_REQUIRED' });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();

    const opened = await prepareEcommerceOrderPosDraft({ order: baseOrder(), expectedCashContext: { fixture: 'closed' } });
    expect(opened).toMatchObject({
      success: false,
      code: 'ECOMMERCE_POS_DRAFT_PREPARE_FAILED',
      message: 'Termina la orden activa antes de preparar un pedido ecommerce.'
    });
    expect(mocks.verifyCash).toHaveBeenCalledTimes(2);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it.each([
    ['Free Local', false],
    ['Pro Cloud', true]
  ])('%s does not dispatch preparation when the folio changes during the Caja read', async (_plan, cloudRequired) => {
    let resolveCash;
    let requestCurrent = true;
    mocks.getOrder.mockResolvedValue({ success: true, order: {
      ...baseOrder(), ...(cloudRequired ? { cloudPreparationRequired: true } : {})
    } });
    mocks.verifyCash.mockReturnValueOnce(new Promise((resolve) => { resolveCash = resolve; }));

    const pending = prepareEcommerceOrderPosDraft({
      order: baseOrder(),
      isRequestCurrent: () => requestCurrent
    });
    await vi.waitFor(() => expect(mocks.verifyCash).toHaveBeenCalledTimes(1));
    requestCurrent = false;
    resolveCash({ status: 'open', context: { fixture: 'opened-here' } });

    const result = await pending;
    expect(result).toMatchObject({ success: false, stale: true, code: 'ECOMMERCE_ORDERS_STALE_RESPONSE' });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.activeState.activeOrders.has(draftId)).toBe(false);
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
    expect(result.preserveEcommerceReservation).toBe(true);
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('preserves the dispatched claim when the actor changes during a canonical product read', async () => {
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
    expect(result).toMatchObject({ preserveEcommerceReservation: true, claimRecoveryRequired: true });
    expect(mocks.release).not.toHaveBeenCalled();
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
    await vi.waitFor(() => expect(mocks.getOrder).toHaveBeenCalledTimes(1));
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
      ecommerceConversionActorIdentity: 'staff:staff-1',
      ecommerceCloudAuthorityDeviceRef: cloudAuthorityDeviceRef,
      ecommerceCheckoutGateStatus: 'blocked', ecommerceRemoteConversionStatus: 'reserved'
    }), mocks.cloudHandle, null);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('recovers the same server attempt after a lost preparation response without creating it twice', async () => {
    mocks.getOrder.mockResolvedValue({ success: true, order: { ...baseOrder(), cloudPreparationRequired: true } });
    mocks.getPreparationState.mockResolvedValueOnce({
      success: true, contractVersion: 3, orderId, decision: 'initial', state: 'none', initialEligible: true
    }).mockResolvedValue(cloudRead());
    mocks.prepareCloud.mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_ORDERS_NETWORK_UNAVAILABLE' });
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({ success: false });
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({ success: true });
    expect(mocks.prepareCloud).toHaveBeenCalledTimes(1);
    expect(mocks.getPreparationState).toHaveBeenCalledTimes(2);
    expect(mocks.persistCloud).toHaveBeenCalledTimes(1);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('retains the remote generation after local persistence fails and retries the same preparation', async () => {
    mocks.getOrder.mockResolvedValue({ success: true, order: { ...baseOrder(), cloudPreparationRequired: true } });
    mocks.getPreparationState.mockResolvedValueOnce({
      success: true, contractVersion: 3, orderId, decision: 'initial', state: 'none', initialEligible: true
    }).mockResolvedValue(cloudRead());
    mocks.persistCloud.mockRejectedValueOnce(new Error('DB_WRITE_FAILED'));
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({
      success: false, code: 'ECOMMERCE_CHECKOUT_STATE_PERSIST_FAILED', preserveEcommerceReservation: true
    });
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({ success: true });
    expect(mocks.prepareCloud).toHaveBeenCalledTimes(1);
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
        claimToken: 'token-cloud', actorKey: 'staff:staff-1', authorityDeviceRef: cloudAuthorityDeviceRef };
    });
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({
      success: false, stale: true, preserveEcommerceReservation: true
    });
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('does not dispatch Cloud preparation when the folio becomes stale during the Caja recheck', async () => {
    let finishCashCheck;
    let actionCurrent = true;
    mocks.getOrder.mockResolvedValue({ success: true, order: { ...baseOrder(), cloudPreparationRequired: true } });
    mocks.verifyCash.mockReturnValueOnce(new Promise(resolve => { finishCashCheck = resolve; }));

    const pending = prepareEcommerceOrderPosDraft({ order: baseOrder(), isRequestCurrent: () => actionCurrent });
    await vi.waitFor(() => expect(mocks.verifyCash).toHaveBeenCalledTimes(1));
    actionCurrent = false;
    finishCashCheck({ status: 'open', context: { fixture: 'opened-cash' } });

    expect(await pending).toMatchObject({ success: false, stale: true });
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('does not replace an existing Cloud preparation with a legacy draft', async () => {
    mocks.activeState.activeOrders.set(draftId, { ...localDraft(), ecommerceCloudAuthorityGeneration: 'original' });
    expect(await prepareEcommerceOrderPosDraft({ order: baseOrder() })).toMatchObject({
      success: false, code: 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT'
    });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.removeLocal).not.toHaveBeenCalled();
  });

  it('recovers the same protected generation with closed Caja only after a read proves exact identity', async () => {
    const local = localCloudIdentity();
    mocks.activeState.activeOrders.set(draftId, local);
    mocks.getOrder.mockResolvedValue({ success: true, order: cloudOrderSnapshot() });
    mocks.getPreparationState.mockResolvedValue(cloudRead({ state: 'cloud_preparing', eligible: true }));
    mocks.verifyCash.mockResolvedValue({ status: 'closed', code: 'ECOMMERCE_POS_CASH_REQUIRED' });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: true, draftId, cloudPreparationPending: true });
    expect(mocks.getPreparationState).toHaveBeenCalledWith(expect.objectContaining({ orderId }));
    expect(mocks.verifyCash).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.switchOrder).toHaveBeenCalledWith(draftId);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('recovers a server-authorized attempt when the local fingerprint differs from the remote device UUID', async () => {
    mocks.getOrder.mockResolvedValue({ success: true, order: cloudOrderSnapshot() });
    mocks.getPreparationState.mockResolvedValue(cloudRead({ state: 'cloud_preparing', eligible: true }));
    mocks.verifyCash.mockResolvedValue({ status: 'closed', code: 'ECOMMERCE_POS_CASH_REQUIRED' });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: true, draftId, cloudPreparationPending: true });
    expect(mocks.verifyCash).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.persistCloud).toHaveBeenCalledWith(expect.objectContaining({
      ecommerceCloudAuthorityDeviceRef: cloudAuthorityDeviceRef,
    }), mocks.cloudHandle, null);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('does not reuse a local recovery row bound to a different remote device UUID', async () => {
    mocks.activeState.activeOrders.set(draftId, localCloudIdentity({
      ecommerceCloudAuthorityDeviceRef: '00000000-0000-0000-0000-00000000000b'
    }));
    mocks.getOrder.mockResolvedValue({ success: true, order: cloudOrderSnapshot() });
    mocks.getPreparationState.mockResolvedValue(cloudRead({ state: 'cloud_preparing', eligible: true }));

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT' });
    expect(mocks.verifyCash).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.switchOrder).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('requires Caja before attempting a Cloud successor and creates it once after a successful opening', async () => {
    const terminalResolution = {
      kind: 'cloud_closed_before_binding',
      generation: 'generation-cloud',
      attemptId: 'attempt-cloud',
      closedAt: '2026-12-01T12:00:00.000Z'
    };
    const local = localCloudIdentity({
      ecommerceCloudAuthorityState: terminalResolution.kind,
      ecommerceCloudTerminalResolution: terminalResolution,
      ecommerceConversionStatus: 'idle'
    });
    mocks.activeState.activeOrders.set(draftId, local);
    mocks.getOrder.mockResolvedValue({ success: true, order: cloudOrderSnapshot() });
    mocks.getPreparationState.mockResolvedValue(cloudRead({
      state: 'cloud_closed_before_binding', eligible: false, successorEligible: true
    }));
    mocks.verifyCash.mockResolvedValueOnce({
      status: 'closed', code: 'ECOMMERCE_POS_CASH_REQUIRED', context: { fixture: 'closed-cash' }
    });

    const closed = await prepareEcommerceOrderPosDraft({ order: baseOrder() });
    expect(closed).toMatchObject({ success: false, code: 'ECOMMERCE_POS_CASH_REQUIRED' });
    expect(mocks.getPreparationState).toHaveBeenCalledTimes(1);
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();

    mocks.verifyCash.mockResolvedValueOnce({ status: 'open', context: { fixture: 'opened-here' } });
    mocks.prepareCloud.mockResolvedValueOnce({
      success: true,
      generation: 'successor-generation',
      attemptId: 'successor-attempt',
      claimToken: 'successor-token',
      actorKey: 'staff:staff-1',
      authorityDeviceRef: cloudAuthorityDeviceRef,
      predecessorGeneration: 'generation-cloud',
      predecessorAttemptId: 'attempt-cloud',
      predecessorTerminalResolution: terminalResolution
    });
    const successor = await prepareEcommerceOrderPosDraft({
      order: baseOrder(), expectedCashContext: { fixture: 'closed-cash' }
    });

    expect(successor).toMatchObject({ success: true, draftId, cloudPreparationPending: true });
    expect(mocks.prepareCloud).toHaveBeenCalledTimes(1);
    expect(mocks.prepareCloud).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'successor', expectedGeneration: 'generation-cloud'
    }));
    expect(mocks.persistCloud).toHaveBeenCalledTimes(1);
    expect(mocks.persistCloud.mock.calls[0][2]).toMatchObject({ generation: 'generation-cloud' });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it.each([
    ['missing successor eligibility proof', { state: 'cloud_closed_before_binding', eligible: false }, { status: 'reserved', phase: 'fulfillment' }],
    ['unknown state', { state: 'cloud_unknown', eligible: false }, { status: 'reserved', phase: 'fulfillment' }],
    ['foreign reservation phase', { state: 'cloud_closed_before_binding', eligible: false }, { status: 'reserved', phase: 'checkout' }],
    ['indeterminate reservation', { state: 'cloud_closed_before_binding', eligible: false }, { status: 'unknown', phase: null }]
  ])('blocks a Cloud successor when the read is indeterminate or the reservation is %s', async (_case, read, reservation) => {
    const terminalResolution = {
      kind: 'cloud_closed_before_binding', generation: 'generation-cloud',
      attemptId: 'attempt-cloud', closedAt: '2026-12-01T12:00:00.000Z'
    };
    mocks.activeState.activeOrders.set(draftId, localCloudIdentity({
      ecommerceCloudAuthorityState: terminalResolution.kind,
      ecommerceCloudTerminalResolution: terminalResolution,
      ecommerceConversionStatus: 'idle'
    }));
    mocks.getOrder.mockResolvedValue({ success: true, order: cloudOrderSnapshot({ reservation }) });
    mocks.getPreparationState.mockResolvedValue(cloudRead(read));

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result.success).toBe(false);
    expect(result.code).toBe('ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT');
    expect(mocks.verifyCash).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('does not start a successor from a predecessor persisted for another remote device UUID', async () => {
    const terminalResolution = {
      kind: 'cloud_closed_before_binding', generation: 'generation-cloud',
      attemptId: 'attempt-cloud', closedAt: '2026-12-01T12:00:00.000Z'
    };
    mocks.activeState.activeOrders.set(draftId, localCloudIdentity({
      ecommerceCloudAuthorityDeviceRef: '00000000-0000-0000-0000-00000000000b',
      ecommerceCloudAuthorityState: terminalResolution.kind,
      ecommerceCloudTerminalResolution: terminalResolution,
      ecommerceConversionStatus: 'idle'
    }));
    mocks.getOrder.mockResolvedValue({ success: true, order: cloudOrderSnapshot() });
    mocks.getPreparationState.mockResolvedValue(cloudRead({
      state: 'cloud_closed_before_binding', eligible: false, successorEligible: true
    }));

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT' });
    expect(mocks.verifyCash).not.toHaveBeenCalled();
    expect(mocks.prepareCloud).not.toHaveBeenCalled();
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('stops and requests administrative review when the server does not return a remote device identity', async () => {
    mocks.getOrder.mockResolvedValue({ success: true, order: cloudOrderSnapshot() });
    mocks.getPreparationState.mockResolvedValue({
      success: true, contractVersion: 3, orderId, decision: 'initial', state: 'none', initialEligible: true
    });
    mocks.prepareCloud.mockResolvedValue({
      success: true, generation: 'generation-cloud', attemptId: 'attempt-cloud',
      claimToken: 'token-cloud', actorKey: 'staff:staff-1'
    });

    const result = await prepareEcommerceOrderPosDraft({ order: baseOrder() });

    expect(result).toMatchObject({
      success: false,
      code: 'ECOMMERCE_POS_DRAFT_REMOTE_CONFLICT',
      message: expect.stringContaining('solicita una revisión administrativa')
    });
    expect(mocks.persistCloud).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
  });
});
