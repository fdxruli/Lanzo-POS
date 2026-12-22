// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  buildPosSyncAuthContext: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn()
}));

vi.mock('../../supabase', () => ({
  supabaseClient: { rpc: mocks.rpc }
}));

vi.mock('../../sync/posSyncClient', () => ({
  buildPosSyncAuthContext: mocks.buildPosSyncAuthContext
}));

vi.mock('../../Logger', () => ({
  default: { error: mocks.loggerError, warn: mocks.loggerWarn }
}));

import {
  acceptEcommerceOrder,
  claimEcommerceOrderPosDraft,
  confirmEcommerceOrderPosDraft,
  getEcommerceCloudAuthority,
  getEcommerceCloudPreparationState,
  getEcommerceOrder,
  getEcommerceOrderErrorMessage,
  ecommerceOrderServiceInternals,
  listEcommerceOrders,
  markEcommerceOrderSeen,
  prepareEcommerceCloudAuthority,
  rejectEcommerceOrder,
  releaseEcommerceOrderPosDraft
} from '../ecommerceOrderService';

const licenseDetails = { license_key: 'license-fixture' };

const orderDetail = {
  id: '11111111-1111-4111-8111-111111111111',
  code: 'EC-00000011',
  status: 'new',
  customer: {
    name: 'Cliente',
    phone: '9610000000',
    address: 'Dirección',
    notes: 'Notas'
  },
  totals: { subtotal: '20', total: '20', currency: 'MXN' },
  payment: { method: 'on_delivery', status: 'pending' },
  timestamps: { createdAt: '2026-07-10T12:00:00Z' },
  items: [{ id: 'item', sourceProductId: 'local-product', publishedProductId: 'published-product', productName: 'Producto', unitPrice: '20', quantity: '1', lineTotal: '20' }],
  events: [{ eventType: 'order_created', actorType: 'public_customer', actorLabel: 'Cliente', message: 'Pedido creado', payload: {} }],
  contact: { whatsappUrl: 'https://wa.me/529610000000' }
};

beforeEach(() => {
  vi.clearAllMocks();
  ecommerceOrderServiceInternals.setReadRpcRetryWaitForTests(() => Promise.resolve());
  mocks.buildPosSyncAuthContext.mockResolvedValue({
    licenseKey: 'license-fixture',
    deviceFingerprint: 'device-fixture',
    securityToken: 'security-fixture',
    staffSessionToken: null
  });
});

describe('ecommerceOrderService', () => {
  it('normalizes the financial inbox contract without exposing credentials or proof material', () => {
    const result = ecommerceOrderServiceInternals.normalizeFinancialStatus({
      claimState: 'expired', reservationState: 'expired',
      financialState: 'sale_confirmed_pending_reconciliation',
      reconciliationAuthorized: true, operationState: 'completed', operationResolved: true,
      saleId: 'ecom-order-1', saleFolio: 'V-000066', salePaymentStatus: 'paid',
      saleTotal: '25.00', evidenceAt: '2026-12-11T12:00:00.000Z',
      financialKey: 'private-financial-key', requestHash: 'private-request-hash',
      claimToken: 'private-claim-token', securityToken: 'private-device-token',
      review: {
        state: 'review_protected', financialMode: 'unknown', generation: 'review-generation-1',
        orderId: '11111111-1111-4111-8111-111111111111',
        ecommerceOrderId: '11111111-1111-4111-8111-111111111111',
        protectedAt: '2026-12-11T12:00:00.000Z',
        financialKey: 'private-financial-key', requestHash: 'private-request-hash',
        terminalResolution: { proof: 'private-proof' }
      }
    });

    expect(result).toMatchObject({
      claimState: 'expired', reservationState: 'expired',
      financialState: 'sale_confirmed_pending_reconciliation',
      reconciliationAuthorized: true, operationState: 'completed', operationResolved: true,
      saleId: 'ecom-order-1', saleFolio: 'V-000066', salePaymentStatus: 'paid', saleTotal: 25
    });
    expect(JSON.stringify(result)).not.toMatch(/private-financial-key|private-request-hash|private-claim-token|private-device-token|private-proof/);
    expect(result.review).not.toHaveProperty('financialKey');
    expect(result.review).not.toHaveProperty('requestHash');
    expect(result.review.terminalResolution).toBeNull();
  });

  it('retries a temporary list network failure once and recovers without a final error log', async () => {
    mocks.rpc
      .mockResolvedValueOnce({ data: null, error: { message: 'TypeError: Failed to fetch', code: null } })
      .mockResolvedValueOnce({
        data: { success: true, orders: [], counts: { total: 1 }, pagination: { limit: 50, offset: 0 } },
        error: null
      });

    const result = await listEcommerceOrders({ licenseDetails });

    expect(result).toMatchObject({ success: true, counts: { total: 1 } });
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      '[ecommerceOrderService] Read RPC network failure',
      { rpcName: 'ecommerce_admin_list_orders', code: 'ECOMMERCE_ORDERS_NETWORK_UNAVAILABLE', attempt: 1 }
    );
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('returns a safe network code after the only list retry also fails without logging credentials', async () => {
    mocks.buildPosSyncAuthContext.mockResolvedValue({
      licenseKey: 'license-fixture',
      deviceFingerprint: 'device-fixture',
      securityToken: 'security-fixture',
      staffSessionToken: 'staff-token-fixture'
    });
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'ERR_CONNECTION_CLOSED', code: null } });

    const result = await listEcommerceOrders({ licenseDetails });

    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_ORDERS_NETWORK_UNAVAILABLE' });
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.loggerWarn).toHaveBeenCalledTimes(1);
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([...mocks.loggerWarn.mock.calls, ...mocks.loggerError.mock.calls])).not.toMatch(
      /license-fixture|device-fixture|security-fixture|staff-token-fixture|p_license_key|p_security_token|p_staff_session_token/
    );
  });

  it('does not retry functional errors with a PostgREST code', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied' } });

    const result = await listEcommerceOrders({ licenseDetails });

    expect(result.code).toBe('ECOMMERCE_ORDERS_RPC_ACCESS_DENIED');
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.loggerWarn).not.toHaveBeenCalled();
  });

  it('retries detail reads once but never retries mark-seen, accept, or reject mutations', async () => {
    mocks.rpc
      .mockResolvedValueOnce({ data: null, error: { message: 'Network request failed', code: null } })
      .mockResolvedValueOnce({ data: { success: true, order: orderDetail }, error: null })
      .mockResolvedValueOnce({ data: null, error: { message: 'Load failed', code: null } })
      .mockResolvedValueOnce({ data: null, error: { message: 'Load failed', code: null } })
      .mockResolvedValueOnce({ data: null, error: { message: 'Load failed', code: null } });

    const detail = await getEcommerceOrder({ licenseDetails, orderId: orderDetail.id });
    const seen = await markEcommerceOrderSeen({ licenseDetails, orderId: orderDetail.id });
    const accepted = await acceptEcommerceOrder({ licenseDetails, orderId: orderDetail.id });
    const rejected = await rejectEcommerceOrder({ licenseDetails, orderId: orderDetail.id, reason: 'Sin existencia' });

    expect(detail.success).toBe(true);
    expect(seen.code).toBe('ECOMMERCE_ORDERS_NETWORK_UNAVAILABLE');
    expect(accepted.code).toBe('ECOMMERCE_ORDERS_NETWORK_UNAVAILABLE');
    expect(rejected.code).toBe('ECOMMERCE_ORDERS_NETWORK_UNAVAILABLE');
    expect(mocks.rpc).toHaveBeenCalledTimes(5);
    expect(mocks.rpc.mock.calls.map(([rpcName]) => rpcName)).toEqual([
      'ecommerce_admin_get_order',
      'ecommerce_admin_get_order',
      'ecommerce_admin_mark_order_seen',
      'ecommerce_admin_accept_order',
      'ecommerce_admin_reject_order'
    ]);
  });

  it('normalizes a successful RPC made through the public Supabase client', async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        success: true,
        orders: [{
          id: orderDetail.id,
          code: orderDetail.code,
          status: 'new',
          customerName: 'Cliente',
          itemCount: '2',
          total: '20.50',
          currency: 'MXN',
          fulfillmentStatus: 'completed',
          paymentStatus: 'pending',
          paymentRegistered: false,
          posConversionStatus: 'idle',
          posVisibilityStatus: 'archived'
        }],
        counts: { new: '1', total: '1' },
        pagination: { limit: '50', offset: '0', hasMore: false }
      },
      error: null
    });

    const result = await listEcommerceOrders({ licenseDetails });

    expect(result).toMatchObject({
      success: true,
      orders: [{
        id: orderDetail.id,
        code: orderDetail.code,
        itemCount: 2,
        total: 20.5
      }],
      counts: { new: 1, total: 1 }
    });
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('sends the exact admin auth context with a null staff token', async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        success: true,
        orders: [],
        counts: {},
        pagination: { limit: 50, offset: 0, hasMore: false }
      },
      error: null
    });

    await listEcommerceOrders({ licenseDetails, status: 'pending', limit: 500, offset: -10 });

    expect(mocks.rpc).toHaveBeenCalledWith('ecommerce_admin_list_orders', {
      p_license_key: 'license-fixture',
      p_device_fingerprint: 'device-fixture',
      p_security_token: 'security-fixture',
      p_staff_session_token: null,
      p_status: 'pending',
      p_limit: 100,
      p_offset: 0
    });
  });

  it('passes the current staff session token to every mutation', async () => {
    mocks.buildPosSyncAuthContext.mockResolvedValue({
      licenseKey: 'license-fixture',
      deviceFingerprint: 'device-fixture',
      securityToken: 'security-fixture',
      staffSessionToken: 'staff-token-fixture'
    });
    mocks.rpc.mockResolvedValue({ data: { success: true, changed: true, order: orderDetail }, error: null });

    await markEcommerceOrderSeen({ licenseDetails, orderId: orderDetail.id });
    await acceptEcommerceOrder({ licenseDetails, orderId: orderDetail.id });
    await rejectEcommerceOrder({ licenseDetails, orderId: orderDetail.id, reason: 'Sin existencia' });

    expect(mocks.rpc).toHaveBeenNthCalledWith(1, 'ecommerce_admin_mark_order_seen', expect.objectContaining({
      p_staff_session_token: 'staff-token-fixture',
      p_order_id: orderDetail.id
    }));
    expect(mocks.rpc).toHaveBeenNthCalledWith(2, 'ecommerce_admin_accept_order', expect.objectContaining({
      p_staff_session_token: 'staff-token-fixture',
      p_order_id: orderDetail.id
    }));
    expect(mocks.rpc).toHaveBeenNthCalledWith(3, 'ecommerce_admin_reject_order', expect.objectContaining({
      p_staff_session_token: 'staff-token-fixture',
      p_order_id: orderDetail.id,
      p_reason: 'Sin existencia'
    }));
  });

  it('normalizes list and detail values without leaking unknown fields', async () => {
    mocks.rpc
      .mockResolvedValueOnce({
        data: {
          success: true,
          orders: [{
            id: orderDetail.id,
            code: orderDetail.code,
            status: 'new',
            customerName: 'Cliente',
            itemCount: '2',
            total: '20.50',
            currency: 'MXN',
            fulfillmentStatus: 'completed',
            paymentStatus: 'pending',
            paymentRegistered: false,
            posConversionStatus: 'idle',
            posVisibilityStatus: 'archived',
            secret: 'not-allowed'
          }],
          counts: { new: '1', total: '1' },
          pagination: { limit: '50', offset: '0', hasMore: false }
        },
        error: null
      })
      .mockResolvedValueOnce({ data: { success: true, order: { ...orderDetail, secret: 'not-allowed' } }, error: null });

    const listResult = await listEcommerceOrders({ licenseDetails });
    const detailResult = await getEcommerceOrder({ licenseDetails, orderId: orderDetail.id });

    expect(listResult.orders[0]).toEqual(expect.objectContaining({
      id: orderDetail.id,
      itemCount: 2,
      total: 20.5,
      fulfillmentStatus: 'completed',
      paymentStatus: 'pending',
      posConversionStatus: 'idle',
      posVisibilityStatus: 'archived'
    }));
    expect(listResult.orders[0]).not.toHaveProperty('secret');
    expect(detailResult.order).not.toHaveProperty('secret');
    expect(detailResult.order.items[0]).toEqual(expect.objectContaining({
      sourceProductId: 'local-product',
      publishedProductId: 'published-product',
      quantity: 1,
      unitPrice: 20,
      lineTotal: 20
    }));
    expect(detailResult.order.contact.whatsappUrl).toBe('https://wa.me/529610000000');
  });

  it('normalizes structured delivery data in the admin detail contract', () => {
    const normalized = ecommerceOrderServiceInternals.normalizeDetail({
      ...orderDetail,
      fulfillmentMethod: 'delivery',
      customer: {
        ...orderDetail.customer,
        deliveryAddress: {
          street: ' Calle Central ',
          exteriorNumber: '24',
          interiorNumber: 'B',
          neighborhood: 'Centro',
          municipality: 'Tuxtla',
          state: 'Chiapas',
          postalCode: '29000',
          reference: 'Frente al parque',
          secret: 'not-allowed'
        }
      }
    });

    expect(normalized.customer.deliveryAddress).toEqual({
      street: 'Calle Central',
      exteriorNumber: '24',
      interiorNumber: 'B',
      neighborhood: 'Centro',
      municipality: 'Tuxtla',
      state: 'Chiapas',
      postalCode: '29000',
      reference: 'Frente al parque'
    });
    expect(JSON.stringify(normalized.customer)).not.toContain('secret');
    expect(ecommerceOrderServiceInternals.normalizeDetail({
      ...orderDetail,
      fulfillmentMethod: 'pickup',
      customer: {
        ...orderDetail.customer,
        deliveryAddress: { municipality: 'No debe mostrarse' }
      }
    }).customer).not.toHaveProperty('deliveryAddress');
  });

  it('keeps administrative reservation timing while excluding internal stock details', () => {
    const normalized = ecommerceOrderServiceInternals.normalizeDetail({
      ...orderDetail,
      stockReservation: {
        status: 'reserved',
        phase: 'fulfillment',
        fulfillmentHoldExpiresAt: '2026-09-10T12:00:00.000Z',
        fulfillmentHoldMinutes: 120,
        committedStock: 999,
        batchId: 'internal-batch'
      }
    });

    expect(normalized.stockReservation).toEqual({
      status: 'reserved',
      phase: 'fulfillment',
      checkoutExpiresAt: null,
      fulfillmentHoldExpiresAt: '2026-09-10T12:00:00.000Z',
      fulfillmentHoldMinutes: 120
    });
    expect(normalized.stockReservation).not.toHaveProperty('committedStock');
    expect(normalized.stockReservation).not.toHaveProperty('batchId');
  });

  it('normalizes POS conversion evidence without exposing conversion secrets', () => {
    const normalized = ecommerceOrderServiceInternals.normalizeDetail({
      ...orderDetail,
      posConversion: {
        status: 'completed',
        convertedSaleId: 'sale-125',
        convertedAt: '2026-07-10T12:05:00Z',
        conversionKey: 'must-not-be-forwarded'
      }
    });

    expect(normalized.posConversion).toEqual({
      status: 'completed',
      convertedSaleId: 'sale-125',
      convertedAt: '2026-07-10T12:05:00Z'
    });
    expect(JSON.stringify(normalized)).not.toContain('must-not-be-forwarded');
  });

  it('uses exact auth-only RPC contracts for claim, confirm and release', async () => {
    mocks.rpc.mockResolvedValue({
      data: { success: true, changed: true, order: { ...orderDetail, posDraft: { status: 'claimed', claimToken: 'claim-token' } } },
      error: null
    });

    await claimEcommerceOrderPosDraft({ licenseDetails, orderId: orderDetail.id, requestKey: 'request-1' });
    await confirmEcommerceOrderPosDraft({ licenseDetails, orderId: orderDetail.id, claimToken: 'claim-token', draftId: `ecom-${orderDetail.id}` });
    await releaseEcommerceOrderPosDraft({ licenseDetails, orderId: orderDetail.id, claimToken: 'claim-token', reason: 'abandoned' });

    expect(mocks.rpc).toHaveBeenNthCalledWith(1, 'ecommerce_admin_claim_pos_draft', expect.objectContaining({
      p_order_id: orderDetail.id,
      p_request_key: 'request-1'
    }));
    expect(mocks.rpc).toHaveBeenNthCalledWith(2, 'ecommerce_admin_confirm_pos_draft', expect.objectContaining({
      p_order_id: orderDetail.id,
      p_claim_token: 'claim-token',
      p_draft_id: `ecom-${orderDetail.id}`
    }));
    expect(mocks.rpc).toHaveBeenNthCalledWith(3, 'ecommerce_admin_release_pos_draft', expect.objectContaining({
      p_order_id: orderDetail.id,
      p_claim_token: 'claim-token',
      p_reason: 'abandoned'
    }));
    expect(JSON.stringify(mocks.loggerError.mock.calls)).not.toContain('claim-token');
  });

  it('maps conversion review to a safe message without exposing reservation internals', async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        success: false,
        code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED',
        message: 'attemptId=internal conversionKey=internal claimToken=internal'
      },
      error: null
    });

    const result = await releaseEcommerceOrderPosDraft({
      licenseDetails,
      orderId: orderDetail.id,
      claimToken: 'claim-token',
      reason: 'admin_release'
    });

    expect(result).toEqual({
      success: false,
      code: 'ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED',
      message: 'Este pedido tiene un cobro en revisión y no puede liberarse todavía. Verifica la venta antes de continuar.'
    });
    expect(getEcommerceOrderErrorMessage({ code: result.code })).toBe(result.message);
    expect(JSON.stringify(result)).not.toContain('attemptId');
    expect(JSON.stringify(result)).not.toContain('conversionKey');
    expect(JSON.stringify(result)).not.toContain('claimToken');
  });

  it('accepts only https://wa.me links in normalized detail', async () => {
    mocks.rpc
      .mockResolvedValueOnce({
        data: { success: true, order: { ...orderDetail, contact: { whatsappUrl: 'http://wa.me/529610000000' } } },
        error: null
      })
      .mockResolvedValueOnce({
        data: { success: true, order: { ...orderDetail, contact: { whatsappUrl: 'https://example.com/529610000000' } } },
        error: null
      });

    const insecure = await getEcommerceOrder({ licenseDetails, orderId: orderDetail.id });
    const foreignHost = await getEcommerceOrder({ licenseDetails, orderId: orderDetail.id });

    expect(insecure.order.contact.whatsappUrl).toBeNull();
    expect(foreignHost.order.contact.whatsappUrl).toBeNull();
  });

  it('maps PostgREST 42501 to a safe access error and logs no auth arguments', async () => {
    mocks.buildPosSyncAuthContext.mockResolvedValue({
      licenseKey: 'license-fixture',
      deviceFingerprint: 'device-fixture',
      securityToken: 'security-fixture',
      staffSessionToken: 'staff-token-fixture'
    });
    mocks.rpc.mockResolvedValue({
      data: null,
      error: {
        code: '42501',
        message: 'permission denied for function ecommerce_admin_list_orders',
        details: 'role anon cannot execute function',
        hint: 'grant execute'
      }
    });

    const result = await listEcommerceOrders({ licenseDetails });

    expect(result).toEqual({
      success: false,
      code: 'ECOMMERCE_ORDERS_RPC_ACCESS_DENIED',
      message: 'No se pudo autorizar el acceso a los pedidos online. Actualiza la aplicación e intenta nuevamente.'
    });
    expect(mocks.loggerError).toHaveBeenCalledWith(
      '[ecommerceOrderService] RPC failed',
      {
        rpcName: 'ecommerce_admin_list_orders',
        code: '42501',
        message: 'permission denied for function ecommerce_admin_list_orders',
        details: 'role anon cannot execute function'
      }
    );

    const serializedLogs = JSON.stringify(mocks.loggerError.mock.calls);
    expect(serializedLogs).not.toContain('license-fixture');
    expect(serializedLogs).not.toContain('device-fixture');
    expect(serializedLogs).not.toContain('security-fixture');
    expect(serializedLogs).not.toContain('staff-token-fixture');
    expect(serializedLogs).not.toContain('p_license_key');
    expect(serializedLogs).not.toContain('p_security_token');
    expect(serializedLogs).not.toContain('p_staff_session_token');
  });

  it('maps safe server codes and never exposes raw PostgREST messages', async () => {
    mocks.rpc
      .mockResolvedValueOnce({
        data: {
          success: false,
          code: 'ECOMMERCE_STAFF_PERMISSION_DENIED',
          message: 'internal SQL details'
        },
        error: null
      })
      .mockResolvedValueOnce({
        data: null,
        error: {
          code: 'XX000',
          message: 'relation private.secret_table does not exist',
          details: 'internal failure'
        }
      });

    const denied = await listEcommerceOrders({ licenseDetails });
    const failed = await getEcommerceOrder({ licenseDetails, orderId: orderDetail.id });

    expect(denied).toMatchObject({
      success: false,
      code: 'ECOMMERCE_STAFF_PERMISSION_DENIED',
      message: 'Tu usuario no tiene permiso para administrar pedidos online.'
    });
    expect(JSON.stringify(denied)).not.toContain('internal SQL');
    expect(failed).toMatchObject({
      success: false,
      code: 'ECOMMERCE_ORDER_ACTION_FAILED',
      message: 'No se pudo completar la acción sobre el pedido.'
    });
    expect(JSON.stringify(failed)).not.toContain('secret_table');
  });

  it('accepts an unbound terminal predecessor only with matching generation proof', async () => {
    const predecessorGeneration = '22222222-2222-4222-8222-222222222222';
    const predecessorAttemptId = '33333333-3333-4333-8333-333333333333';
    mocks.rpc.mockResolvedValue({ data: {
      success: true, state: 'cloud_preparing', orderId: orderDetail.id,
      draftId: `ecom-${orderDetail.id}`, generation: '44444444-4444-4444-8444-444444444444',
      attemptId: '55555555-5555-4555-8555-555555555555',
      claimToken: '66666666-6666-4666-8666-666666666666', actorKey: 'admin:1',
      deviceRef: '77777777-7777-4777-8777-777777777777',
      predecessorGeneration, predecessorAttemptId,
      predecessorFinancialKey: null, predecessorRequestHash: null, predecessorRequestDigest: null,
      predecessorTerminalResolution: { kind: 'cloud_closed_before_binding',
        generation: predecessorGeneration, attemptId: predecessorAttemptId,
        closedAt: '2026-12-11T10:00:00.000Z' }
    }, error: null });

    const result = await prepareEcommerceCloudAuthority({
      licenseDetails, orderId: orderDetail.id, mode: 'successor', expectedGeneration: predecessorGeneration
    });

    expect(result).toMatchObject({ success: true, authorityDeviceRef: '77777777-7777-4777-8777-777777777777',
      predecessorGeneration, predecessorAttemptId,
      predecessorTerminalResolution: { kind: 'cloud_closed_before_binding' } });
    expect(mocks.rpc).toHaveBeenCalledWith('ecommerce_prepare_pos_cloud_authority_v2', expect.objectContaining({
      p_order_id: orderDetail.id, p_license_key: 'license-fixture', p_mode: 'successor',
      p_expected_generation: predecessorGeneration
    }));
  });

  it('reads the exact current Cloud preparation identity without a generation or token argument', async () => {
    const generation = '44444444-4444-4444-8444-444444444444';
    const attemptId = '55555555-5555-4555-8555-555555555555';
    const claimToken = '66666666-6666-4666-8666-666666666666';
    const authorityDeviceRef = '77777777-7777-4777-8777-777777777777';
    mocks.rpc.mockResolvedValue({ data: {
      success: true, contractVersion: 3, decision: 'recover_same_attempt',
      orderId: orderDetail.id, state: 'cloud_preparing', generation, attemptId, claimToken,
      actorKey: 'admin:1', deviceRef: authorityDeviceRef, draftId: `ecom-${orderDetail.id}`,
      orderStatus: 'accepted', draftStatus: 'prepared', conversionStatus: 'reserved',
      reservedSaleId: `ecom-${orderDetail.id}`, conversionKey: `ecommerce:${orderDetail.id}`,
      preparationEligible: true
    }, error: null });

    const result = await getEcommerceCloudPreparationState({ licenseDetails, orderId: orderDetail.id });

    expect(result).toMatchObject({
      success: true, decision: 'recover_same_attempt', generation, attemptId, claimToken,
      authorityDeviceRef
    });
    expect(mocks.rpc).toHaveBeenCalledWith('ecommerce_get_pos_cloud_preparation_v2', expect.objectContaining({
      p_order_id: orderDetail.id, p_license_key: 'license-fixture'
    }));
    expect(mocks.rpc.mock.calls[0][1]).not.toHaveProperty('p_generation');
    expect(mocks.rpc.mock.calls[0][1]).not.toHaveProperty('p_claim_token');
  });

  it('does not return a claim token for a terminal successor decision', async () => {
    const generation = '44444444-4444-4444-8444-444444444444';
    mocks.rpc.mockResolvedValue({ data: {
      success: true, contractVersion: 3, decision: 'successor',
      orderId: orderDetail.id, state: 'cloud_closed_before_binding', generation,
      attemptId: '55555555-5555-4555-8555-555555555555', actorKey: 'admin:1',
      deviceRef: '77777777-7777-4777-8777-777777777777', successorEligible: true
    }, error: null });

    const result = await getEcommerceCloudPreparationState({ licenseDetails, orderId: orderDetail.id });

    expect(result).toMatchObject({ success: true, decision: 'successor', generation, successorEligible: true });
    expect(result.claimToken).toBeNull();
  });

  it('reads Cloud authority only with the known generation and claim token', async () => {
    const generation = '44444444-4444-4444-8444-444444444444';
    const claimToken = '66666666-6666-4666-8666-666666666666';
    mocks.rpc.mockResolvedValue({ data: {
      success: true, contractVersion: 2, orderId: orderDetail.id, generation,
      state: 'cloud_preparing', actorKey: 'admin:1',
      deviceRef: '77777777-7777-4777-8777-777777777777',
      orderStatus: 'accepted', draftStatus: 'prepared', draftId: `ecom-${orderDetail.id}`,
      conversionStatus: 'reserved', attemptId: '55555555-5555-4555-8555-555555555555',
      reservedSaleId: `ecom-${orderDetail.id}`, conversionKey: `ecommerce:${orderDetail.id}`,
      preparationEligible: true
    }, error: null });

    const result = await getEcommerceCloudAuthority({
      licenseDetails, orderId: orderDetail.id, generation, claimToken
    });

    expect(result).toMatchObject({ success: true, state: 'cloud_preparing', generation, preparationEligible: true });
    expect(mocks.rpc).toHaveBeenCalledWith('ecommerce_get_pos_cloud_authority_v1', expect.objectContaining({
      p_order_id: orderDetail.id, p_generation: generation, p_claim_token: claimToken,
      p_license_key: 'license-fixture'
    }));
  });

  it.each([
    ['Local claim', (isRequestCurrent) => claimEcommerceOrderPosDraft({
      licenseDetails, orderId: orderDetail.id, requestKey: 'request-1', isRequestCurrent
    })],
    ['Local confirmation', (isRequestCurrent) => confirmEcommerceOrderPosDraft({
      licenseDetails, orderId: orderDetail.id, claimToken: 'claim-token',
      draftId: `ecom-${orderDetail.id}`, isRequestCurrent
    })],
    ['Cloud preparation', (isRequestCurrent) => prepareEcommerceCloudAuthority({
      licenseDetails, orderId: orderDetail.id, isRequestCurrent
    })]
  ])('%s does not call supabaseClient.rpc when its action goes stale during credential resolution', async (_label, invoke) => {
    let finishAuth;
    let actionCurrent = true;
    mocks.buildPosSyncAuthContext.mockReturnValueOnce(new Promise((resolve) => { finishAuth = resolve; }));

    const pending = invoke(() => actionCurrent);
    await vi.waitFor(() => expect(mocks.buildPosSyncAuthContext).toHaveBeenCalledTimes(1));
    actionCurrent = false;
    finishAuth({
      licenseKey: 'license-fixture',
      deviceFingerprint: 'device-fixture',
      securityToken: 'security-fixture',
      staffSessionToken: 'staff-session-fixture'
    });

    const result = await pending;
    expect(result).toMatchObject({ success: false, code: 'ECOMMERCE_ORDERS_STALE_RESPONSE' });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['Local claim', (isRequestCurrent) => claimEcommerceOrderPosDraft({
      licenseDetails, orderId: orderDetail.id, requestKey: 'request-1', isRequestCurrent
    })],
    ['Local confirmation', (isRequestCurrent) => confirmEcommerceOrderPosDraft({
      licenseDetails, orderId: orderDetail.id, claimToken: 'claim-token',
      draftId: `ecom-${orderDetail.id}`, isRequestCurrent
    })],
    ['Cloud preparation', (isRequestCurrent) => prepareEcommerceCloudAuthority({
      licenseDetails, orderId: orderDetail.id, isRequestCurrent
    })]
  ])('%s sends one RPC for its still-current original folio', async (_label, invoke) => {
    mocks.rpc.mockResolvedValue({ data: { success: true, changed: true }, error: null });

    await invoke(() => true);

    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({ p_order_id: orderDetail.id });
  });

  it('rejects a Cloud authority read that returns a different generation', async () => {
    mocks.rpc.mockResolvedValue({ data: {
      success: true, contractVersion: 2, orderId: orderDetail.id,
      generation: '44444444-4444-4444-8444-444444444444', state: 'cloud_preparing',
      actorKey: 'admin:1', deviceRef: '77777777-7777-4777-8777-777777777777'
    }, error: null });

    const result = await getEcommerceCloudAuthority({
      licenseDetails, orderId: orderDetail.id,
      generation: '88888888-8888-4888-8888-888888888888',
      claimToken: '66666666-6666-4666-8666-666666666666'
    });

    expect(result).toMatchObject({ success: false, code: 'INVALID_RPC_RESPONSE' });
  });

  it('rejects a bound predecessor whose terminal proof does not preserve its K/H and digest', async () => {
    const predecessorGeneration = '22222222-2222-4222-8222-222222222222';
    const predecessorAttemptId = '33333333-3333-4333-8333-333333333333';
    mocks.rpc.mockResolvedValue({ data: {
      success: true, state: 'cloud_preparing', orderId: orderDetail.id,
      draftId: `ecom-${orderDetail.id}`, generation: '44444444-4444-4444-8444-444444444444',
      attemptId: '55555555-5555-4555-8555-555555555555',
      claimToken: '66666666-6666-4666-8666-666666666666', actorKey: 'admin:1',
      deviceRef: '77777777-7777-4777-8777-777777777777',
      predecessorGeneration, predecessorAttemptId,
      predecessorFinancialKey: `ecommerce:${orderDetail.id}:${predecessorGeneration}`,
      predecessorRequestHash: `sha256:${'a'.repeat(64)}`, predecessorRequestDigest: 'bad-digest',
      predecessorTerminalResolution: { kind: 'cloud_closed_without_dispatch',
        generation: predecessorGeneration, attemptId: predecessorAttemptId,
        saleId: `ecom-${orderDetail.id}`,
        financialKey: `ecommerce:${orderDetail.id}:${predecessorGeneration}`,
        requestHash: `sha256:${'a'.repeat(64)}`, closedAt: '2026-12-11T10:00:00.000Z' }
    }, error: null });

    await expect(prepareEcommerceCloudAuthority({ licenseDetails, orderId: orderDetail.id }))
      .resolves.toMatchObject({ success: false, code: 'INVALID_RPC_RESPONSE' });
  });
});
