import { ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED } from '../ecommerce/ecommercePosErrorCodes';
import { Money } from '../../utils/moneyMath';
import { normalizeCustomerDebtCents } from '../db/customerDebtIndex';
import { registrarMovimientoCajaEnTransaccion } from '../cajaService';
import {
  allocateSaleRefunds,
  getRefundableAmountsByMethod,
  normalizeSaleRefunds
} from './saleRefunds';
import {
  OUTBOX_STATUS,
  POS_SYNC_STORES,
  SYNC_ENTITY_TYPES,
  SYNC_OPERATIONS
} from '../sync/syncConstants';

import { buildShadowCollectionEvidence } from '../salesCloud/shadowCollectionEvidence';
import { buildShadowCancellationRecord, hasConfirmedShadowSale } from '../salesCloud/salesShadowEvents';

export const CANCELLATION_ACTIONS = Object.freeze({
  RESTOCK: 'restock',
  NO_RETURN: 'no_return',
  WASTE: 'waste'
});

class CancellationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CancellationError';
    this.code = code;
  }
}

const toFiniteNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const getLineId = (item, index) =>
  item?.lineId || item?.cartItemId || item?.orderItemId || `${item?.id || 'item'}:${index}`;

const getProductId = (item) => item?.parentId || item?.id || null;

const getQuantity = (item) =>
  toFiniteNumber(item?.stockDeducted ?? item?.quantity, 0);

const isProvablyUnsentShadowOperation = (operation, sale, licenseKey) => {
  const originActorKey = sale?.cashOriginActorKey || sale?.originActorKey || null;
  const payloadSale = operation?.payload?.sale;
  return Boolean(
    licenseKey
    && [1, 2].includes(sale?.cloudShadowMessageContractVersion)
    && sale?.cloudSalesSyncStatus === OUTBOX_STATUS.PENDING
    && sale?.cloudShadowIdempotencyKey
    && sale?.cloudShadowIdempotencyKey === operation?.id
    && sale?.cloudShadowIdempotencyKey === operation?.idempotencyKey
    && sale?.cloudShadowOriginDeviceRef
    && originActorKey
    && operation?.licenseKey === licenseKey
    && operation?.entityType === SYNC_ENTITY_TYPES.SALE
    && operation?.operation === SYNC_OPERATIONS.UPSERT_SHADOW
    && operation?.entityId === sale?.id
    && operation?.status === OUTBOX_STATUS.PENDING
    && Number(operation?.attempts) === 0
    && operation?.createdAt
    && operation?.updatedAt === operation?.createdAt
    && !operation?.claimedAt
    && !operation?.claimToken
    && !operation?.lastError
    && !operation?.nextRetryAt
    && !operation?.result
    && operation?.actorOwnershipStatus === 'bound'
    && operation?.originActorKey === originActorKey
    && operation?.metadata?.phase === 'fase6a_sales_cloud_base'
    && operation?.metadata?.sourceMode === 'shadow'
    && ['initial_dispatch', 'offline', 'local_commit_recovery', 'local_commit'].includes(operation?.metadata?.reason)
    && payloadSale?.id === sale?.id
    && payloadSale?.status === sale?.status
    && payloadSale?.origin_actor_key === originActorKey
    && payloadSale?.metadata?.originDeviceRef === sale?.cloudShadowOriginDeviceRef
    && operation?.payload?.idempotencyKey === operation?.idempotencyKey
    && Array.isArray(operation?.payload?.items)
    && Array.isArray(operation?.payload?.payments)
  );
};

const normalizeDispositionPlan = ({
  items = [],
  dispositionPlan,
  restoreStock,
  allowWaste
}) => {
  const requestedByLineId = new Map(
    (Array.isArray(dispositionPlan) ? dispositionPlan : [])
      .filter(Boolean)
      .map((entry) => [entry.lineId, entry])
  );

  return items.map((item, index) => {
    const lineId = getLineId(item, index);
    const requested = requestedByLineId.get(lineId);
    const action = requested?.action
      || (restoreStock ? CANCELLATION_ACTIONS.RESTOCK : CANCELLATION_ACTIONS.NO_RETURN);

    if (!Object.values(CANCELLATION_ACTIONS).includes(action)) {
      throw new CancellationError(
        'INVALID_CANCELLATION',
        `Accion desconocida para ${item?.name || lineId}.`
      );
    }

    if (action === CANCELLATION_ACTIONS.WASTE && !allowWaste) {
      throw new CancellationError(
        'WASTE_NOT_ALLOWED',
        'El rubro activo no permite registrar mermas.'
      );
    }

    return {
      lineId,
      itemIndex: index,
      itemId: item?.id || null,
      productId: getProductId(item),
      name: item?.name || 'Producto',
      quantity: getQuantity(item),
      action,
      reason: requested?.reason || '',
      notes: requested?.notes || ''
    };
  });
};

const groupRestorationEvents = (restored = []) => {
  const byProduct = new Map();

  restored.forEach((entry) => {
    if (entry?.type !== 'batch' && entry?.type !== 'product') return;

    const productId = entry.productId || entry.id;
    if (!productId) return;

    const current = byProduct.get(productId) || {
      productId,
      delta: 0,
      sourceBatchIds: []
    };

    current.delta += toFiniteNumber(entry.restoredQuantity, 0);
    if (entry.type === 'batch' && entry.id) current.sourceBatchIds.push(entry.id);
    byProduct.set(productId, current);
  });

  return Array.from(byProduct.values()).filter((entry) => entry.delta !== 0);
};

export const cancelSaleCore = async (
  {
    saleId = null,
    saleTimestamp,
    restoreStock = false,
    currentSales = [],
    dispositionPlan = null,
    reason = '',
    cancelledBy = 'local-user',
    allowWaste = false,
    refunds = [],
    cashSession = null,
    cashActorContext = null,
    licenseKey = null,
    shadowDependency = null,
    cancellationActor = null
  },
  deps
) => {
  const {
    db,
    STORES,
    restoreStockFromCancellation,
    generateId,
    assertActorCurrent,
    now = () => new Date().toISOString(),
    Logger = console
  } = deps;

  const normalizedRestoreStock = Boolean(restoreStock);
  let transactionResult = null;

  try {
    if (typeof assertActorCurrent !== 'function') {
      throw new CancellationError(
        'ACTOR_SESSION_REQUIRED',
        'Se requiere una sesion vigente con permiso de devoluciones.'
      );
    }

    const stores = [
      STORES.SALES,
      STORES.PRODUCT_BATCHES,
      STORES.MENU,
      STORES.INVENTORY_EVENTS,
      STORES.TRANSACTION_LOG,
      STORES.WASTE,
      STORES.CUSTOMERS,
      STORES.CUSTOMER_LEDGER,
      STORES.CAJAS,
      STORES.MOVIMIENTOS_CAJA,
      POS_SYNC_STORES.OUTBOX
    ].filter(Boolean);

    await db.transaction('rw', stores, async (tx) => {
      assertActorCurrent();
      const cachedSale = currentSales.find((sale) => (
        (saleId && sale?.id === saleId) ||
        (saleTimestamp && sale?.timestamp === saleTimestamp)
      ));
      let saleFound = saleId
        ? await db.table(STORES.SALES).get(saleId)
        : null;

      if (!saleFound && cachedSale?.id) {
        saleFound = await db.table(STORES.SALES).get(cachedSale.id);
      }

      if (!saleFound && saleTimestamp) {
        const sales = await db.table(STORES.SALES)
          .where('timestamp')
          .equals(saleTimestamp)
          .toArray();
        saleFound = sales[0];
      }

      if (!saleFound && cachedSale) {
        saleFound = cachedSale;
      }

      if (!saleFound) {
        throw new CancellationError(
          'NOT_FOUND',
          `Venta ${saleId || saleTimestamp || ''} no encontrada.`
        );
      }

      if (saleFound.ecommerceFinancialReviewGeneration
        || saleFound.ecommerceFinancialReview?.state === 'review_protected'
        || saleFound.ecommerceFinancialReviewFence
        || saleFound.ecommerceFinancialReviewPersistencePending === true) {
        throw new CancellationError(
          ECOMMERCE_POS_CONVERSION_REVIEW_REQUIRED,
          'El pedido ecommerce conserva una revisión financiera incierta y no puede cancelarse localmente.'
        );
      }

      if (saleFound.status === 'cancelled') {
        if (saleFound.cancellationFinancials?.version === 1) {
          transactionResult = {
            success: true,
            code: 'ALREADY_CANCELLED',
            alreadyCancelled: true,
            saleId: saleFound.id,
            sale: saleFound,
            refunds: saleFound.cancellationFinancials.refunds || [],
            cashRefundMovementId: saleFound.cancellationFinancials.cashRefundMovementId || null,
            restoreStock: false,
            restoredInventoryValue: 0,
            warnings: [],
            inventoryReversalEventIds: [],
            wasteRecordIds: []
          };
          return;
        }
        throw new CancellationError('ALREADY_CANCELLED', 'La venta ya fue cancelada.');
      }

      const sourceMode = String(saleFound.sourceMode || saleFound.source_mode || '').toLowerCase();
      const cloudSalesSyncStatus = String(saleFound.cloudSalesSyncStatus || '').toLowerCase();
      if (sourceMode === 'cloud_committed') {
        throw new CancellationError(
          'CLOUD_CANCELLATION_REQUIRES_AUTHORITY',
          'Esta venta debe cancelarse mediante la autoridad Cloud.'
        );
      }

      let shadowOutboxOperation = null;
      let replicateCancellation = false;
      let shadowOriginal = null;
      if (sourceMode === 'shadow' || saleFound.cloudShadowIdempotencyKey
          || ['pending', 'synced', 'failed', 'conflict'].includes(cloudSalesSyncStatus)) {
        const shadowMessageId = saleFound.cloudShadowIdempotencyKey;
        const saleOutboxRows = licenseKey
          ? await db.table(POS_SYNC_STORES.OUTBOX)
            .where('entityType')
            .equals(SYNC_ENTITY_TYPES.SALE)
            .toArray()
          : [];
        const relatedShadowMessages = saleOutboxRows.filter((row) => (
          row?.licenseKey === licenseKey
          && row?.entityId === saleFound.id
          && row?.operation === SYNC_OPERATIONS.UPSERT_SHADOW
        ));
        const candidate = relatedShadowMessages.length === 1
          && relatedShadowMessages[0]?.id === shadowMessageId
          ? relatedShadowMessages[0]
          : null;
        if (isProvablyUnsentShadowOperation(candidate, saleFound, licenseKey)) {
          shadowOutboxOperation = candidate;
        } else if (hasConfirmedShadowSale(candidate, saleFound, licenseKey)
          && shadowDependency?.sale_id === saleFound.id
          && shadowDependency.original_key === candidate.id
          && /^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(shadowDependency.original_hash)
          && cancellationActor?.actorKey && cancellationActor?.deviceRef) {
          replicateCancellation = true;
          shadowOriginal = candidate;
        } else {
          throw new CancellationError(
            'SHADOW_CANCELLATION_REQUIRES_RECONCILIATION',
            'La réplica Shadow pudo haberse enviado o no conserva prueba suficiente de que sigue sin enviarse. La cancelación local no se aplicó; concilia la referencia antes de continuar.'
          );
        }
      }

      const cancelledAt = now();
      const cancellationId = `cancel:${saleFound.id || saleFound.timestamp}`;
      let normalizedRefunds;
      try {
        normalizedRefunds = normalizeSaleRefunds(refunds);
      } catch (error) {
        throw new CancellationError(error.code || 'INVALID_REFUND', error.message);
      }
      const refundableAmounts = getRefundableAmountsByMethod(saleFound);
      for (const refund of normalizedRefunds) {
        if (Money.init(refund.amount).gt(refundableAmounts[refund.method] || 0)) {
          throw new CancellationError(
            'REFUND_EXCEEDS_PAID_AMOUNT',
            `La devolución en ${refund.method} supera el importe cobrado y trazable en ese medio.`
          );
        }
      }
      const refundsWithSources = allocateSaleRefunds(saleFound, normalizedRefunds);
      const collectionEvidence = replicateCancellation ? await buildShadowCollectionEvidence({
        sale: saleFound,
        refunds: refundsWithSources,
        original: shadowOriginal,
        dependency: shadowDependency,
        ledger: tx.table(STORES.CUSTOMER_LEDGER),
        cashMovements: tx.table(STORES.MOVIMIENTOS_CAJA)
      }) : [];
      const cashRefund = refundsWithSources.find((refund) => refund.method === 'cash') || null;
      if (cashRefund && !cashSession?.id) {
        throw new CancellationError(
          'CASH_SESSION_REQUIRED',
          'Para registrar una devolución en efectivo se requiere una caja local abierta en esta estación.'
        );
      }

      let creditChargeReversal = null;
      if (Money.init(saleFound.saldoPendiente || 0).gt(0)) {
        if (!saleFound.customerId) {
          throw new CancellationError(
            'CUSTOMER_CREDIT_UNAVAILABLE',
            'No se puede revertir el saldo fiado de esta venta porque no tiene un cliente asociado.'
          );
        }
        if (!STORES.CUSTOMERS || !STORES.CUSTOMER_LEDGER) {
          throw new CancellationError('CUSTOMER_CREDIT_UNAVAILABLE', 'No se pueden ajustar los saldos de fiado de esta venta.');
        }
        const customer = await db.table(STORES.CUSTOMERS).get(saleFound.customerId);
        const outstanding = Money.init(saleFound.saldoPendiente);
        if (!customer || Money.init(customer.debt || 0).lt(outstanding)) {
          throw new CancellationError(
            'CUSTOMER_DEBT_MISMATCH',
            'El saldo del cliente no cuadra con el adeudo de la venta. Concílialo antes de cancelar.'
          );
        }
        creditChargeReversal = { customer, outstanding };
      }

      const normalizedPlan = normalizeDispositionPlan({
        items: saleFound.items || [],
        dispositionPlan,
        restoreStock: normalizedRestoreStock,
        allowWaste
      });
      const restockItems = normalizedPlan
        .filter((entry) => entry.action === CANCELLATION_ACTIONS.RESTOCK)
        .map((entry) => saleFound.items[entry.itemIndex]);
      const warnings = [];
      let restoredInventoryValue = 0;
      let restored = [];

      if (restockItems.length > 0) {
        if (typeof restoreStockFromCancellation !== 'function') {
          throw new CancellationError(
            'RESTORE_FAILED',
            'No se configuro el restaurador de inventario.'
          );
        }

        const restoration = await restoreStockFromCancellation(restockItems);
        restored = restoration?.restored || [];
        warnings.push(...(restoration?.warnings || []));
        restoredInventoryValue = toFiniteNumber(restoration?.restoredInventoryValue, 0);

        if (warnings.length > 0 || restored.length === 0) {
          throw new CancellationError(
            'RESTORE_FAILED',
            warnings[0]?.message || 'No se pudo restaurar completamente el inventario.'
          );
        }
      }

      const reversalEvents = groupRestorationEvents(restored).map((entry) => ({
        id: `inventory-reversal:${saleFound.id}:${entry.productId}`,
        operationId: cancellationId,
        type: 'INVENTORY_REVERSAL',
        productId: entry.productId,
        delta: entry.delta,
        saleId: saleFound.id,
        reversesType: 'INVENTORY_DEDUCTION',
        sourceBatchIds: entry.sourceBatchIds,
        restoredTargets: restored.filter((target) => target.productId === entry.productId)
          .map((target) => ({
            type: target.type,
            id: target.id,
            productId: target.productId || null,
            restoredQuantity: target.restoredQuantity
          })),
        timestamp: cancelledAt,
        synced: false
      }));

      if (reversalEvents.length > 0) {
        await db.table(STORES.INVENTORY_EVENTS).bulkAdd(reversalEvents);
      }

      const wasteRecords = normalizedPlan
        .filter((entry) => entry.action === CANCELLATION_ACTIONS.WASTE)
        .map((entry) => {
          const item = saleFound.items[entry.itemIndex] || {};
          const costAtTime = toFiniteNumber(item.cost, 0);
          return {
            id: `sale-waste:${saleFound.id}:${entry.itemIndex}`,
            productId: entry.productId,
            productName: entry.name,
            quantity: entry.quantity,
            unit: item?.unit || item?.bulkData?.purchase?.unit || 'u',
            costAtTime,
            lossAmount: Number((costAtTime * entry.quantity).toFixed(2)),
            reason: entry.reason || 'venta_cancelada',
            notes: entry.notes,
            timestamp: cancelledAt,
            source: 'sale_cancellation',
            saleId: saleFound.id,
            cancellationId,
            affectsInventory: false,
            status: 'active'
          };
        });

      if (wasteRecords.length > 0) {
        await db.table(STORES.WASTE).bulkAdd(wasteRecords);
      }

      let cashRefundMovement = null;
      if (cashRefund) {
        const movementResult = await registrarMovimientoCajaEnTransaccion(
          tx,
          cashSession.id,
          'salida',
          cashRefund.amount,
          `Devolución en efectivo por cancelación ${saleFound.id}`,
          {
            cashMovementId: `cash-refund:${cancellationId}`,
            idempotencyKey: `sale-cancellation-refund:${cancellationId}:cash`,
            actorKey: cashSession.actorKey,
            cashStationId: cashSession.cashStationId || null,
            localStationKey: cashSession.localStationKey || null,
            actorContext: cashActorContext,
            createdAt: cancelledAt,
            metadata: {
              source: 'sale_cancellation',
              referenceType: 'sale',
              referenceId: saleFound.id,
              saleId: saleFound.id,
              cancellationId,
              refundMethod: 'cash',
              refundAmount: cashRefund.amount,
              sourcePayments: cashRefund.sourcePayments
            }
          }
        );
        cashRefundMovement = movementResult?.movimiento || null;
      }

      if (creditChargeReversal) {
        const newDebt = Money.subtract(creditChargeReversal.customer.debt || 0, creditChargeReversal.outstanding);
        await db.table(STORES.CUSTOMER_LEDGER).add({
          id: `cancel-credit:${cancellationId}`,
          customerId: saleFound.customerId,
          type: 'CANCEL_CHARGE',
          amount: Money.toExactString(Money.multiply(creditChargeReversal.outstanding, -1)),
          paymentMethod: 'fiado',
          reference: saleFound.id,
          cancellationId,
          note: `Cancelación de venta ${saleFound.id}; se revirtió el saldo pendiente.`,
          timestamp: cancelledAt
        });
        await db.table(STORES.CUSTOMERS).put({
          ...creditChargeReversal.customer,
          debt: Money.toExactString(newDebt),
          debtCents: normalizeCustomerDebtCents(newDebt),
          financialSource: 'local',
          updatedAt: cancelledAt
        });
      }

      const refundTotal = normalizedRefunds.reduce(
        (total, refund) => Money.add(total, refund.amount),
        Money.init(0)
      );
      const cashRefundTotal = cashRefund ? Money.init(cashRefund.amount) : Money.init(0);
      const recordedRefunds = refundsWithSources.map((refund) => ({
        ...refund,
        refundId: `refund:${cancellationId}:${refund.method}`,
        returnedAt: cancelledAt,
        cashSessionId: refund.method === 'cash' ? cashSession.id : null,
        cashMovementId: refund.method === 'cash' ? cashRefundMovement?.id || null : null
      }));
      const inventoryDispositionExecution = {
        version: 1,
        cancellationId,
        appliedAt: cancelledAt,
        originalItems: normalizedPlan.map((entry) => {
          const item = saleFound.items?.[entry.itemIndex] || {};
          return {
            lineId: entry.lineId,
            itemId: item.id || null,
            productId: entry.productId || null,
            quantity: entry.quantity,
            saleQuantity: item.quantity ?? null
          };
        }),
        eventIds: reversalEvents.map((event) => event.id),
        events: reversalEvents.map((event) => ({
          id: event.id,
          type: event.type,
          productId: event.productId,
          saleId: event.saleId,
          operationId: event.operationId,
          delta: event.delta,
          restoredTargets: event.restoredTargets
        }))
      };

      const cancelledSale = {
        ...saleFound,
        status: 'cancelled',
        fulfillmentStatus: 'cancelled',
        cancelledAt,
        cancelledBy,
        cancelReason: String(reason || '').trim() || 'manual_cancellation',
        cancellationId,
        ...(creditChargeReversal ? { saldoPendiente: 0, creditStatus: 'CANCELLED' } : {}),
        cancellationFinancials: {
          version: 1,
          cancellationId,
          cancelledAt,
          refunds: recordedRefunds,
          refundTotal: Money.toExactString(refundTotal),
          cashRefundTotal: Money.toExactString(cashRefundTotal),
          cashRefundSessionId: cashRefund ? cashSession.id : null,
          cashRefundMovementId: cashRefundMovement?.id || null
        },
        ...(shadowOutboxOperation
          ? { cloudSalesSyncStatus: OUTBOX_STATUS.CANCELLED_BEFORE_DISPATCH }
          : {}),
        cancellationDisposition: normalizedPlan,
        inventoryRestored: restockItems.length > 0,
        inventoryReversalEventIds: reversalEvents.map((event) => event.id),
        inventoryDispositionExecution,
        cancellationWasteRecordIds: wasteRecords.map((record) => record.id),
        updatedAt: cancelledAt
      };

      if (shadowOutboxOperation) {
        const updated = await db.table(POS_SYNC_STORES.OUTBOX).update(shadowOutboxOperation.id, {
          status: OUTBOX_STATUS.CANCELLED_BEFORE_DISPATCH,
          cancelledAt,
          cancellationId,
          lastError: 'SALE_CANCELLED_BEFORE_SHADOW_DISPATCH',
          updatedAt: cancelledAt,
          metadata: {
            ...shadowOutboxOperation.metadata,
            disposition: OUTBOX_STATUS.CANCELLED_BEFORE_DISPATCH,
            cancellationId
          }
        });
        if (updated !== 1) {
          throw new CancellationError(
            'SHADOW_CANCELLATION_REQUIRES_RECONCILIATION',
            'El mensaje Shadow cambió durante la cancelación. La transacción local no se aplicó.'
          );
        }
      }

      if (replicateCancellation) {
        const event = buildShadowCancellationRecord(cancelledSale, {
          dependency: shadowDependency, licenseKey, actor: cancellationActor, collectionEvidence
        });
        await db.table(POS_SYNC_STORES.OUTBOX).add(event);
        cancelledSale.cloudShadowCancellationEventKey = event.id;
        cancelledSale.cloudShadowCancellationStatus = OUTBOX_STATUS.PENDING;
      }

      await db.table(STORES.SALES).put(cancelledSale);
      await db.table(STORES.TRANSACTION_LOG).add({
        id: generateId('txn'),
        type: 'SALE_CANCELLED',
        status: 'completed',
        saleId: saleFound.id,
        cancellationId,
        timestamp: cancelledAt,
        disposition: normalizedPlan,
        refunds: recordedRefunds,
        cashRefundMovementId: cashRefundMovement?.id || null
      });
      assertActorCurrent();

      transactionResult = {
        success: true,
        code: 'CANCELLED',
        saleId: saleFound.id,
        sale: cancelledSale,
        restoreStock: restockItems.length > 0,
        restoredInventoryValue,
        warnings,
        refunds: recordedRefunds,
        cashRefundMovementId: cashRefundMovement?.id || null,
        inventoryReversalEventIds: reversalEvents.map((event) => event.id),
        wasteRecordIds: wasteRecords.map((record) => record.id)
      };
    });

    return transactionResult;
  } catch (error) {
    Logger.error?.('Error al cancelar venta:', error);
    return {
      success: false,
      code: error?.code || 'TRANSACTION_FAILED',
      restoreStock: normalizedRestoreStock,
      restoredInventoryValue: 0,
      warnings: [],
      inventoryReversalEventIds: [],
      wasteRecordIds: [],
      message: error?.message || 'No se pudo cancelar la venta.'
    };
  }
};
