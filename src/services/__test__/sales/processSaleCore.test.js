import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { processSaleCore } from '../../sales/processSaleCore';
import { salesCloudCashierService } from '../../salesCloud/salesCloudCashierService';

const makeParams = (overrides = {}) => ({
    order: [{ id: 'prod-1', name: 'Producto 1', quantity: 1, price: 10 }],
    paymentData: {
        customerId: 'cust-1',
        paymentMethod: 'efectivo',
        amountPaid: 10,
        saldoPendiente: 0,
        sendReceipt: true
    },
    total: 10,
    allProducts: [{ id: 'prod-1', name: 'Producto 1', trackStock: true, stock: 100, cost: 4, price: 10 }],
    features: { hasRecipes: false, hasKDS: false, hasLabFields: false },
    companyName: 'Mi Negocio',
    tempPrescriptionData: null,
    ignoreStock: false,
    ...overrides
});

beforeEach(() => {
    vi.spyOn(salesCloudCashierService, 'captureCashierAuthoritySnapshot').mockReturnValue({
        dataAuthority: 'local',
        scope: { licenseKey: 'test-local-license', planCode: 'free', capabilities: {} }
    });
});

afterEach(() => vi.restoreAllMocks());

const makeDeps = (overrides = {}) => {
    const updateStatsForNewSale = vi.fn();
    const deps = {
        loadData: vi.fn(async (store, id) => {
            if (store === 'menu') {
                return {
                    id,
                    name: 'Producto 1',
                    price: 10,
                    cost: 4,
                    stock: 100,
                    trackStock: true,
                    batchManagement: { enabled: false }
                };
            }

            if (store === 'customers' && id === 'cust-1') {
                return { id: 'cust-1', debt: 20 };
            }

            return null;
        }),
        saveData: vi.fn(async () => true),
        STORES: {
            MENU: 'menu',
            PRODUCT_BATCHES: 'product_batches',
            CUSTOMERS: 'customers',
            SALES: 'sales'
        },
        queryBatchesByProductIdAndActive: vi.fn(async () => []),
        queryByIndex: vi.fn(async () => []),
        executeSaleTransactionSafe: vi.fn(async () => ({ success: true })),
        useStatsStore: { getState: () => ({ updateStatsForNewSale }) },
        roundCurrency: (value) => Math.round(value * 100) / 100,
        sendReceiptWhatsApp: vi.fn(async () => true),
        calculatePricingDetails: vi.fn((_product, quantity) => ({
            unitPrice: 10,
            exactTotal: 10 * quantity
        })),
        Logger: {
            time: vi.fn(),
            timeEnd: vi.fn(),
            warn: vi.fn(),
            error: vi.fn()
        },
        ...overrides
    };

    deps.__updateStatsForNewSale = updateStatsForNewSale;
    return deps;
};

describe('processSaleCore', () => {
    it.each([
        ['unknown authority', { useCloud: false, authority: 'unavailable', blocked: true }, 'CHECKOUT_AUTHORITY_UNAVAILABLE'],
        ['disabled Cloud path', { useCloud: false, authority: 'cloud', blocked: true }, 'CHECKOUT_CLOUD_AUTHORITY_REQUIRED']
    ])('does not route %s to a Local sale', async (_label, decision, code) => {
        const decisionSpy = vi.spyOn(salesCloudCashierService, 'shouldUseCloudCashierSale')
            .mockResolvedValue(decision);
        const cloudSaleSpy = vi.spyOn(salesCloudCashierService, 'processCloudCashierSale');
        const deps = makeDeps();

        try {
            const result = await processSaleCore(makeParams(), deps);
            expect(result).toMatchObject({ success: false, code });
            expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
            expect(cloudSaleSpy).not.toHaveBeenCalled();
        } finally {
            decisionSpy.mockRestore();
            cloudSaleSpy.mockRestore();
        }
    });

    it('keeps an ecommerce sale completed and outside the kitchen even with stale kitchen fields', async () => {
        const historic = { id: 'ecom', timestamp: '2026-10-01T10:00:00.000Z', status: 'open', origin: 'ecommerce',
            orderType: 'table', fulfillmentStatus: 'pending', kitchenOrigin: 'local' };
        const deps = makeDeps();
        const originalLoad = deps.loadData;
        deps.loadData = vi.fn(async (store, id) => store === 'sales' ? historic : originalLoad(store, id));
        const result = await processSaleCore(makeParams({
            activeOrderId: 'ecom', saleTimestamp: historic.timestamp,
            order: [{ id: 'prod-1', lineId: 'line-1', quantity: 1, price: 10 }],
            features: { hasKDS: true }, paymentData: { paymentMethod: 'tarjeta', amountPaid: 10,
                __ecommerceCheckout: { origin: 'ecommerce', ecommerceOrderId: 'ecom-id', snapshot: {
                    expectedSubtotal: 10, expectedDeliveryFee: 0, expectedDiscountTotal: 0, expectedTaxTotal: 0, expectedTotal: 10,
                    lines: [{ lineId: 'line-1', productId: 'prod-1', quantity: 1, unitPriceSnapshot: 10, lineTotalSnapshot: 10 }]
                } }
            }
        }), deps);
        expect(result).toMatchObject({ success: true });
        const saved = deps.executeSaleTransactionSafe.mock.calls[0][0];
        expect(saved).toMatchObject({ salesChannel: 'ecommerce', fulfillmentStatus: 'completed' });
        expect(saved.kitchenOrigin).toBeUndefined();
        expect(saved.orderType).toBeUndefined();
    });
    it.each([{}, { kitchenOrigin: 'local' }, { kitchenDispatch: { authority: 'cloud', state: 'intent' } }])('preserves historical kitchen provenance during settlement (%j)', async (evidence) => {
        const historic = { id: 'historic', timestamp: '2026-10-01T10:00:00.000Z', status: 'open', orderType: 'table', fulfillmentStatus: 'ready',
            ...evidence };
        const deps = makeDeps();
        const originalLoad = deps.loadData;
        deps.loadData = vi.fn(async (store, id) => store === 'sales' ? historic : originalLoad(store, id));
        const result = await processSaleCore(makeParams({ activeOrderId: 'historic', saleTimestamp: '2026-10-01T10:00:00.000Z', features: { hasKDS: true } }), deps);
        expect(result).toMatchObject({ success: true });
        const saved = deps.executeSaleTransactionSafe.mock.calls[0][0];
        expect(saved.kitchenOrigin).toBe(evidence.kitchenOrigin);
        expect(saved.kitchenDispatch).toEqual(evidence.kitchenDispatch);
        expect(saved.fulfillmentStatus).toBe('ready');
        expect(saved.orderType).toBe('table');
    });
    it.each([
        ['projection', true, false],
        ['actor authority', false, true]
    ])('surfaces pending %s as protected uncertainty', async (pendingKind, projectionDeferred, actorAuthorityPending) => {
        const authoritySpy = vi.spyOn(salesCloudCashierService, 'shouldUseCloudCashierSale')
            .mockResolvedValue({ useCloud: true, mode: 'cloud_cashier_inventory' });
        const cloudSaleSpy = vi.spyOn(salesCloudCashierService, 'processCloudCashierSale')
            .mockResolvedValue({
                success: true,
                projectionDeferred,
                financialIntentId: 'intent-1',
                idempotencyKey: 'financial-key-1',
                response: { sale: { id: 'cloud-sale-1' } }
            });
        const deps = makeDeps();
        let authorityChecks = 0;
        const actorContext = pendingKind === 'actor authority' ? {
            actorKey: 'admin:actor-a',
            sessionId: 'session-a',
            deviceRef: 'device-a',
            tenant: { opaqueId: 'tenant-a', databaseName: 'LanzoDB_tenant_a' },
            assertCurrent: vi.fn(() => {
                authorityChecks += 1;
                if (authorityChecks === 6) throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
            })
        } : null;

        try {
            const result = await processSaleCore(makeParams({ actorContext }), deps);

            expect(result).toMatchObject({
                success: false,
                code: 'CLOUD_COMMIT_UNCERTAIN',
                retryable: false,
                cloudCommitted: true,
                projectionPending: projectionDeferred,
                actorAuthorityPending,
                financialIntentId: 'intent-1',
                financialIdempotencyKey: 'financial-key-1',
                financialResult: { status: 'unknown', sourceMode: 'cloud_uncertain', cloudCommitted: true }
            });
            expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
            expect(deps.saveData).not.toHaveBeenCalled();
            expect(deps.__updateStatsForNewSale).not.toHaveBeenCalled();
            expect(deps.sendReceiptWhatsApp).not.toHaveBeenCalled();
        } finally {
            authoritySpy.mockRestore();
            cloudSaleSpy.mockRestore();
        }
    });

    it('passes the confirmed Cloud loyalty result to the receipt without a second finance operation', async () => {
        const loyalty = {
            status: 'processed', unit_code: 'MXN', earned_amount: '2.00', redeemed_amount: '5.00'
        };
        const authoritySpy = vi.spyOn(salesCloudCashierService, 'shouldUseCloudCashierSale')
            .mockResolvedValue({ useCloud: true, mode: 'cloud_cashier_inventory' });
        const cloudSaleSpy = vi.spyOn(salesCloudCashierService, 'processCloudCashierSale')
            .mockResolvedValue({
                success: true,
                response: { sale: { id: 'cloud-sale-loyalty' }, loyalty }
            });
        const deps = makeDeps();

        try {
            const result = await processSaleCore(makeParams(), deps);

            expect(result).toMatchObject({ success: true, financialResult: { loyalty } });
            expect(deps.sendReceiptWhatsApp).toHaveBeenCalledWith(expect.objectContaining({ loyaltyResult: loyalty }));
            expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
            expect(cloudSaleSpy).toHaveBeenCalledOnce();
        } finally {
            authoritySpy.mockRestore();
            cloudSaleSpy.mockRestore();
        }
    });

    it('keeps explicit remote-paid evidence authoritative for a stale local-origin table', async () => {
        const deps = makeDeps({ loadData: vi.fn(async () => ({ id: 'origin-table', status: 'open', restaurantCloudTerminalState: 'terminal', restaurantCloudTerminalPaymentStatus: 'paid' })) });
        const result = await processSaleCore(makeParams({ activeOrderId: 'origin-table' }), deps);
        expect(result).toMatchObject({ success: false, code: 'RESTAURANT_ORDER_ALREADY_PAID', message: expect.stringContaining('ya fue cobrada') });
        expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
        expect(deps.calculatePricingDetails).not.toHaveBeenCalled();
        expect(deps.saveData).not.toHaveBeenCalled();
        expect(deps.__updateStatsForNewSale).not.toHaveBeenCalled();
    });

    it.each([{ restaurantCloudHydrated: true }, { reservationAuthority: 'cloud' }])('fails closed when cloud settlement is unavailable for a remote table (%j)', async (marker) => {
        const deps = makeDeps({ loadData: vi.fn(async () => ({ id: 'remote-table', status: 'open', ...marker })) });
        const result = await processSaleCore(makeParams({ activeOrderId: 'remote-table' }), deps);
        expect(result).toMatchObject({ success: false, code: 'RESTAURANT_CLOUD_SETTLEMENT_REQUIRED' });
        expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
        expect(deps.calculatePricingDetails).not.toHaveBeenCalled();
        expect(deps.saveData).not.toHaveBeenCalled();
        expect(deps.queryBatchesByProductIdAndActive).not.toHaveBeenCalled();
        expect(deps.__updateStatsForNewSale).not.toHaveBeenCalled();
    });

    it('retorna éxito y ejecuta transacción + recibo', async () => {
        const deps = makeDeps();
        const result = await processSaleCore(makeParams(), deps);
        expect(result.success).toBe(true);
        expect(typeof result.saleId).toBe('string');
        expect(deps.executeSaleTransactionSafe).toHaveBeenCalledOnce();
        expect(deps.executeSaleTransactionSafe).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'closed' }),
            expect.any(Array)
        );
        expect(deps.executeSaleTransactionSafe.mock.calls[0][0].payments).toEqual([
            expect.objectContaining({ method: 'cash', amount: '10' })
        ]);
        expect(deps.__updateStatsForNewSale).toHaveBeenCalledOnce();
        expect(deps.sendReceiptWhatsApp).toHaveBeenCalledOnce();
        expect(result.financialResult).toMatchObject({ status: 'success', saleId: result.saleId });
        expect(result.notificationResult).toMatchObject({ status: 'opened' });
    });

    it('rechaza un total de checkout que difiere un centavo del importe autoritativo', async () => {
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({ total: 10.01 }), deps);

        expect(result.success).toBe(false);
        expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
    });

    it('rechaza abono y saldo que no cuadran exactamente con el total', async () => {
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({
            paymentData: {
                customerId: 'cust-1', paymentMethod: 'efectivo',
                amountPaid: '9.99', saldoPendiente: '0', sendReceipt: false
            }
        }), deps);

        expect(result.success).toBe(false);
        expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
    });

    it('conserva lo recibido y el cambio separados del importe aplicado', async () => {
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({
            paymentData: {
                customerId: 'cust-1', paymentMethod: 'efectivo', amountPaid: '15',
                receivedAmount: '15', changeAmount: '5', saldoPendiente: '0', sendReceipt: false
            }
        }), deps);

        expect(result.success).toBe(true);
        expect(deps.executeSaleTransactionSafe.mock.calls[0][0]).toMatchObject({
            total: '10', abono: '10', receivedAmount: '15', changeAmount: '5',
            payments: [{ method: 'cash', amount: '10', received_amount: '15', change_amount: '5' }]
        });
    });

    it.each([
        {
            label: 'cash',
            total: 50,
            quantity: 5,
            paymentData: { paymentMethod: 'efectivo', amountPaid: 50, saldoPendiente: 0 },
            expected: { paymentStatus: 'paid', payments: [{ method: 'cash', amount: '50' }] }
        },
        {
            label: 'card',
            total: 50,
            quantity: 5,
            paymentData: { paymentMethod: 'tarjeta', amountPaid: 50, saldoPendiente: 0 },
            expected: { paymentMethod: 'tarjeta', paymentStatus: 'paid', payments: [{ method: 'card', amount: '50' }], saldoPendiente: '0', creditStatus: null }
        },
        {
            label: 'transfer',
            total: 50,
            quantity: 5,
            paymentData: { paymentMethod: 'transferencia', amountPaid: 50, saldoPendiente: 0 },
            expected: { paymentMethod: 'transferencia', paymentStatus: 'paid', payments: [{ method: 'transfer', amount: '50' }], saldoPendiente: '0', creditStatus: null }
        },
        {
            label: 'credit',
            total: 120,
            quantity: 12,
            paymentData: { customerId: 'cust-1', paymentMethod: 'fiado', amountPaid: 0, saldoPendiente: 120 },
            expected: { paymentStatus: 'credit_pending', payments: [], saldoPendiente: '120', creditStatus: 'VIGENTE' }
        },
        {
            label: 'partially paid credit',
            total: 120,
            quantity: 12,
            paymentData: {
                customerId: 'cust-1', paymentMethod: 'fiado', initialPaymentMethod: 'efectivo',
                amountPaid: 50, saldoPendiente: 70
            },
            expected: { paymentStatus: 'partial', payments: [{ method: 'cash', amount: '50' }], saldoPendiente: '70' }
        }
    ])('persists confirmed local payment evidence for $label sales', async ({ total, quantity, paymentData, expected }) => {
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({
            activeOrderId: `local-${expected.paymentStatus}`,
            saleTimestamp: '2026-11-18T09:30:00.000Z',
            order: [{ id: 'prod-1', name: 'Producto 1', quantity, price: 10 }],
            total,
            paymentData: { ...paymentData, sendReceipt: false }
        }), deps);

        expect(result.success).toBe(true);
        expect(deps.executeSaleTransactionSafe.mock.calls[0][0]).toMatchObject({
            status: 'closed', timestamp: '2026-11-18T09:30:00.000Z', ...expected
        });
    });

    it('guarda el medio real del abono inicial de una venta fiada para conciliaciones futuras', async () => {
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({
            paymentData: {
                customerId: 'cust-1',
                paymentMethod: 'fiado',
                initialPaymentMethod: 'tarjeta',
                amountPaid: '5',
                saldoPendiente: '5',
                sendReceipt: false
            }
        }), deps);

        expect(result.success).toBe(true);
        expect(deps.executeSaleTransactionSafe.mock.calls[0][0]).toMatchObject({
            paymentMethod: 'fiado',
            initialPaymentMethod: 'tarjeta',
            payments: [{ method: 'card', amount: '5' }]
        });
    });

    it('keeps a committed sale successful when the customer phone is missing', async () => {
        const deps = makeDeps({
            sendReceiptWhatsApp: vi.fn(async () => ({
                status: 'missing_phone',
                code: 'CUSTOMER_PHONE_MISSING'
            }))
        });

        const result = await processSaleCore(makeParams(), deps);

        expect(result.success).toBe(true);
        expect(result.financialResult).toMatchObject({ status: 'success' });
        expect(result.notificationResult).toMatchObject({
            status: 'missing_phone',
            code: 'CUSTOMER_PHONE_MISSING'
        });
        expect(deps.executeSaleTransactionSafe).toHaveBeenCalledOnce();
    });

    it('keeps a committed sale successful when WhatsApp throws', async () => {
        const deps = makeDeps({
            sendReceiptWhatsApp: vi.fn(async () => {
                throw new Error('popup blocked');
            })
        });

        const result = await processSaleCore(makeParams(), deps);

        expect(result.success).toBe(true);
        expect(result.financialResult).toMatchObject({ status: 'success' });
        expect(result.notificationResult).toMatchObject({ status: 'failed' });
        expect(deps.executeSaleTransactionSafe).toHaveBeenCalledOnce();
    });

    it('mapea error de concurrencia a RACE_CONDITION', async () => {
        const deps = makeDeps({
            executeSaleTransactionSafe: vi.fn(async () => ({
                success: false,
                isConcurrencyError: true
            }))
        });

        const result = await processSaleCore(makeParams(), deps);

        expect(result).toMatchObject({
            success: false,
            errorType: 'RACE_CONDITION',
            message: 'El stock cambió mientras cobrabas. Intenta de nuevo.',
            financialResult: {
                status: 'failed',
                code: 'RACE_CONDITION'
            },
            notificationResult: { status: 'not_requested', code: null }
        });
        expect(deps.__updateStatsForNewSale).not.toHaveBeenCalled();
        expect(deps.sendReceiptWhatsApp).not.toHaveBeenCalled();
    });

    it('en fiado delega la deuda a la transaccion de venta', async () => {
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({
            order: [{ id: 'prod-1', name: 'Producto 1', quantity: 6, price: 10 }],
            paymentData: {
                customerId: 'cust-1',
                paymentMethod: 'fiado',
                amountPaid: 10,
                saldoPendiente: 50,
                sendReceipt: false
            },
            total: 60
        }), deps);

        expect(result.success).toBe(true);
        expect(deps.executeSaleTransactionSafe).toHaveBeenCalledWith(
            expect.objectContaining({
                paymentMethod: 'fiado',
                saldoPendiente: '50',
                status: 'closed'
            }),
            expect.any(Array)
        );
        expect(deps.saveData).not.toHaveBeenCalled();
        expect(deps.__updateStatsForNewSale).toHaveBeenCalledOnce();
    });

    it('allows a fully paid sale without the credit-sales grant', async () => {
        const actorContext = {
            actorType: 'staff',
            actorKey: 'staff:staff-1',
            sessionId: 'session-1',
            deviceRef: 'device-1',
            tenant: { opaqueId: 'tenant-1', databaseName: 'tenant_db', generation: 1 },
            assertCurrent: vi.fn((permission) => {
                if (permission === 'pos_credit_sales') {
                    throw Object.assign(new Error('ACTOR_PERMISSION_DENIED'), { code: 'ACTOR_PERMISSION_DENIED' });
                }
                return true;
            })
        };
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({
            activeOrderId: 'sale-paid',
            actorContext,
            paymentData: {
                customerId: 'cust-1',
                paymentMethod: 'efectivo',
                amountPaid: 10,
                saldoPendiente: 0,
                sendReceipt: false
            },
            saleTimestamp: '2026-10-01T12:00:00.000Z'
        }), deps);

        expect(result).toMatchObject({ success: true });
        expect(actorContext.assertCurrent).not.toHaveBeenCalledWith('pos_credit_sales');
        expect(deps.executeSaleTransactionSafe).toHaveBeenCalledOnce();
    });

    it('denies a partial credit sale before the local financial transaction', async () => {
        const actorContext = {
            actorType: 'staff',
            actorKey: 'staff:staff-1',
            sessionId: 'session-1',
            deviceRef: 'device-1',
            tenant: { opaqueId: 'tenant-1', databaseName: 'tenant_db', generation: 1 },
            assertCurrent: vi.fn((permission) => {
                if (permission === 'pos_credit_sales') {
                    throw Object.assign(new Error('ACTOR_PERMISSION_DENIED'), { code: 'ACTOR_PERMISSION_DENIED' });
                }
                return true;
            })
        };
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({
            activeOrderId: 'sale-credit-denied',
            actorContext,
            paymentData: {
                customerId: 'cust-1',
                paymentMethod: 'credit',
                amountPaid: 10,
                saldoPendiente: 10,
                sendReceipt: false
            },
            total: 20,
            order: [{ id: 'prod-1', name: 'Producto 1', quantity: 2, price: 10 }]
        }), deps);

        expect(result).toMatchObject({
            success: false,
            code: 'POS_PERMISSION_DENIED:pos_credit_sales',
            message: expect.stringContaining('no tiene autorización')
        });
        expect(actorContext.assertCurrent).toHaveBeenCalledWith('pos_credit_sales');
        expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
        expect(deps.saveData).not.toHaveBeenCalled();
        expect(deps.__updateStatsForNewSale).not.toHaveBeenCalled();
    });

    it('does not fall back to a local commit for a Staff sale that creates debt', async () => {
        const actorContext = {
            actorType: 'staff',
            actorKey: 'staff:staff-1',
            sessionId: 'session-1',
            deviceRef: 'device-1',
            tenant: { opaqueId: 'tenant-1', databaseName: 'tenant_db', generation: 1 },
            assertCurrent: vi.fn(() => true)
        };
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({
            activeOrderId: 'sale-revoked',
            actorContext,
            paymentData: {
                customerId: 'cust-1',
                paymentMethod: 'credit',
                amountPaid: 0,
                saldoPendiente: 10,
                sendReceipt: false
            }
        }), deps);

        expect(result).toMatchObject({ success: false, code: 'CREDIT_SALE_CLOUD_REQUIRED' });
        expect(actorContext.assertCurrent).toHaveBeenCalledWith('pos_credit_sales');
        expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
        expect(deps.__updateStatsForNewSale).not.toHaveBeenCalled();
    });

    it.each([
        ['fiado', 'VIGENTE'],
        ['credit', null],
        ['mixed_credit', null],
        ['customer_credit', null]
    ])('preserves %s financial metadata without rewriting the original method', async (paymentMethod, creditStatus) => {
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({
            paymentData: {
                customerId: 'cust-1',
                paymentMethod,
                amountPaid: 10,
                saldoPendiente: 0,
                sendReceipt: false
            }
        }), deps);

        expect(result.success).toBe(true);
        expect(deps.executeSaleTransactionSafe).toHaveBeenCalledWith(
            expect.objectContaining({ paymentMethod, creditStatus }),
            expect.any(Array)
        );
    });

    it('uses the payment confirmation instant instead of the durable draft creation timestamp', async () => {
        const deps = makeDeps({
            loadData: vi.fn(async (store, id) => {
                if (store === 'sales' && id === 'active-order-1') {
                    return { id, status: 'open', timestamp: '2026-08-29T12:34:56.000Z' };
                }
                if (store === 'menu') {
                    return {
                        id,
                        name: 'Producto 1',
                        price: 10,
                        cost: 4,
                        stock: 100,
                        trackStock: true,
                        batchManagement: { enabled: false }
                    };
                }
                return null;
            })
        });

        const result = await processSaleCore(makeParams({
            activeOrderId: 'active-order-1',
            saleTimestamp: '2026-08-30T10:00:00.000Z',
            activeOrderCreatedAt: '2026-08-29T12:34:56.000Z'
        }), deps);

        expect(result.success).toBe(true);
        expect(deps.executeSaleTransactionSafe).toHaveBeenCalledWith(
            expect.objectContaining({ timestamp: '2026-08-30T10:00:00.000Z' }),
            expect.any(Array)
        );
    });

    it('reuses the persisted payment confirmation instant during an uncertain checkout retry', async () => {
        const deps = makeDeps({
            loadData: vi.fn(async (store, id) => {
                if (store === 'sales' && id === 'active-order-1') {
                    return {
                        id,
                        status: 'open',
                        timestamp: '2026-08-29T12:34:56.000Z',
                        checkoutSaleTimestamp: '2026-08-30T10:00:00.000Z'
                    };
                }
                if (store === 'menu') {
                    return {
                        id,
                        name: 'Producto 1',
                        price: 10,
                        cost: 4,
                        stock: 100,
                        trackStock: true,
                        batchManagement: { enabled: false }
                    };
                }
                return null;
            })
        });

        const result = await processSaleCore(makeParams({
            activeOrderId: 'active-order-1',
            saleTimestamp: '2026-08-30T10:10:00.000Z',
            activeOrderCreatedAt: '2026-08-30T10:10:00.000Z'
        }), deps);

        expect(result.success).toBe(true);
        expect(deps.executeSaleTransactionSafe).toHaveBeenCalledWith(
            expect.objectContaining({ timestamp: '2026-08-30T10:00:00.000Z' }),
            expect.any(Array)
        );
    });

    it('fails closed when an active order has no stable timestamp', async () => {
        const deps = makeDeps();
        const result = await processSaleCore(makeParams({ activeOrderId: 'active-order-without-timestamp' }), deps);

        expect(result).toMatchObject({ success: false, code: 'SALE_TIMESTAMP_REQUIRED' });
        expect(deps.executeSaleTransactionSafe).not.toHaveBeenCalled();
    });

    it('carries one payment confirmation timestamp when SALES has no row', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-08-30T10:00:00.000Z'));
            const deps = makeDeps();
            const stableCreatedAt = '2026-08-29T12:34:56.000Z';
            const first = await processSaleCore(makeParams({
                activeOrderId: 'active-order-without-sales-row',
                activeOrderCreatedAt: stableCreatedAt,
                saleTimestamp: '2026-08-30T10:00:00.000Z'
            }), deps);

            vi.setSystemTime(new Date('2026-08-30T10:10:00.000Z'));
            const second = await processSaleCore(makeParams({
                activeOrderId: 'active-order-without-sales-row',
                activeOrderCreatedAt: stableCreatedAt,
                saleTimestamp: '2026-08-30T10:00:00.000Z'
            }), deps);

            expect(first.success).toBe(true);
            expect(second.success).toBe(true);
            expect(deps.loadData.mock.calls.filter(([store]) => store === 'sales')).toHaveLength(2);
            const [firstSale, secondSale] = deps.executeSaleTransactionSafe.mock.calls.map(([sale]) => sale);
            expect(secondSale.id).toBe(firstSale.id);
            expect(secondSale.timestamp).toBe(firstSale.timestamp);
            expect(firstSale.id).toBe('active-order-without-sales-row');
            expect(firstSale.timestamp).toBe('2026-08-30T10:00:00.000Z');
        } finally {
            vi.useRealTimers();
        }
    });
});
