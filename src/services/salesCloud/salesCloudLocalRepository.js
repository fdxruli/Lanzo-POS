import { bindActorTransaction } from '../auth/bindActorTransaction';
import { db, STORES } from '../db/dexie';
import { classifyCheckoutLease } from '../financial/checkoutAttemptRecovery';
import { canonicalJsonV1 } from '../financial/financialCanonicalV1';
import { getCommittedStock, normalizeStock } from '../db/utils';
import { cloudSaleToLocalSyncPatch, cloudSaleCreditBalancePatch } from './salesCloudMapper';
import { projectCloudPharmacyCostAuthority } from '../inventory/pharmacyCostAuthority';
import { getTableReservationProductQuantities } from '../sales/inventoryFlow';
import { isRestaurantCloudTableShadow } from '../restaurant/restaurantCloudTableGuards';
import { cloudSalePaymentSnapshot, normalizeCloudSalePaymentRows } from './salesCloudPaymentSnapshot';
import { resolveCancellationEffectStatus } from './salesCloudCancellationMapper';

import { OUTBOX_STATUS, POS_SYNC_STORES, SYNC_OPERATIONS } from '../sync/syncConstants';

const CLOUD_SALE_CACHE_PREFIX = 'cloud_sale:';
const nowIso = () => new Date().toISOString();
const recoveryLeaseError = code => Object.assign(new Error(code), { code });

const assertProjectionLease = async (transaction, lease, actorHandle = null) => {
  if (!lease) return;
  actorHandle?.assertCurrent?.('pos');
  const intent = await transaction.table(STORES.FINANCIAL_INTENTS).get(lease.intentId);
  const leaseState = intent && classifyCheckoutLease(intent);
  if (!intent || intent.status !== 'COMPLETED' || intent.requestHash !== lease.requestHash
    || intent.idempotencyKey !== lease.idempotencyKey || intent.operationType !== lease.operationType
    || canonicalJsonV1(intent.responsePayload) !== lease.response
    || intent.recoveryLeaseId !== lease.leaseId || leaseState !== 'ACTIVE') {
    throw recoveryLeaseError(leaseState === 'EXPIRED'
      ? 'FINANCIAL_RECOVERY_LEASE_EXPIRED' : 'FINANCIAL_RECOVERY_LEASE_LOST');
  }
  lease.assertIntentCurrent?.(intent);
  const sale = await transaction.table(STORES.SALES).get(lease.orderId);
  const verifyOrder = lease.assertOrderCurrent || lease.verifyOrder;
  if (typeof verifyOrder !== 'function' || !verifyOrder(sale, intent)) {
    throw recoveryLeaseError('FINANCIAL_RECOVERY_LEASE_LOST');
  }
  actorHandle?.assertCurrent?.('pos');
};

const ensureOpen = async () => {
  if (!db.isOpen()) await db.open();
};

const stringifyError = (error) => (
  error?.message || error?.code || String(error || 'Error desconocido')
);

const isTableReservation = (item = {}) => item?.inventoryReservation?.source === 'table';

/**
 * A table order reserves stock locally before its cloud split is committed.
 * The cloud transaction becomes the inventory authority, so the local parent
 * must release only its reservation. This is intentionally idempotent and
 * never changes physical stock; catalog sync remains responsible for the
 * authoritative cloud quantities.
 */
const reconcileLocalTableReservations = async ({ items = [], settledAt }) => {
  const tableItems = (Array.isArray(items) ? items : []).filter(isTableReservation);
  if (tableItems.length === 0) return { status: 'completed', warnings: [] };

  const batchIds = new Set();
  for (const item of tableItems) {
    const committedBatches = Array.isArray(item.inventoryReservation?.committedBatches)
      ? item.inventoryReservation.committedBatches
      : [];
    committedBatches.forEach((usage) => {
      if (usage?.batchId) batchIds.add(usage.batchId);
    });
  }

  const warnings = [];
  const updatedBatches = new Map();
  const updatedProducts = new Map();
  const batchProductIds = new Set();
  const batchMap = new Map();

  if (batchIds.size > 0) {
    const loadedBatches = await db.table(STORES.PRODUCT_BATCHES).bulkGet(Array.from(batchIds));
    loadedBatches.filter(Boolean).forEach((batch) => batchMap.set(batch.id, batch));
  }

  for (const item of tableItems) {
    const reservation = item.inventoryReservation || {};
    const committedBatches = Array.isArray(reservation.committedBatches)
      ? reservation.committedBatches
      : [];

    if (committedBatches.length > 0) {
      for (const usage of committedBatches) {
        const quantity = normalizeStock(usage?.quantity || 0);
        if (quantity <= 0) continue;

        const batch = batchMap.get(usage?.batchId);
        if (!batch) {
          warnings.push('batch:' + (usage?.batchId || 'unknown') + ':not_found');
          continue;
        }

        const committedStock = getCommittedStock(batch);
        if (committedStock < quantity) {
          warnings.push('batch:' + batch.id + ':underflow:' + committedStock + ':' + quantity);
        }
        batch.committedStock = normalizeStock(Math.max(0, committedStock - quantity));
        batch.updatedAt = settledAt;
        updatedBatches.set(batch.id, batch);
        const productId = batch.productId || usage?.ingredientId;
        if (productId) batchProductIds.add(productId);
      }
    }

    const orderProduct = await db.table(STORES.MENU).get(item.parentId || item.id);
    for (const usage of getTableReservationProductQuantities(item, orderProduct)) {
      const quantity = normalizeStock(usage.quantity);
      const productId = usage.productId;
      const product = updatedProducts.get(productId) || await db.table(STORES.MENU).get(productId);
      if (!product) {
        warnings.push('product:' + productId + ':not_found');
        continue;
      }
      const committedStock = getCommittedStock(product);
      if (committedStock < quantity) {
        warnings.push('product:' + productId + ':underflow:' + committedStock + ':' + quantity);
      }
      updatedProducts.set(productId, {
        ...product,
        committedStock: normalizeStock(Math.max(0, committedStock - quantity)),
        updatedAt: settledAt
      });
    }
  }

  if (updatedBatches.size > 0) {
    await db.table(STORES.PRODUCT_BATCHES).bulkPut(Array.from(updatedBatches.values()));
  }

  // Batch parent products derive committedStock from their batches. Recompute
  // after the batch updates so local availability cannot retain a phantom hold.
  for (const productId of batchProductIds) {
    const product = await db.table(STORES.MENU).get(productId);
    if (!product) {
      warnings.push('product:' + productId + ':batch_parent_not_found');
      continue;
    }
    const batches = await db.table(STORES.PRODUCT_BATCHES)
      .where('productId')
      .equals(productId)
      .toArray();
    updatedProducts.set(productId, {
      ...product,
      committedStock: normalizeStock(
        batches.reduce((sum, batch) => sum + getCommittedStock(batch), 0)
      ),
      updatedAt: settledAt
    });
  }

  if (updatedProducts.size > 0) {
    await db.table(STORES.MENU).bulkPut(Array.from(updatedProducts.values()));
  }

  return {
    status: warnings.length > 0 ? 'completed_with_warnings' : 'completed',
    warnings
  };
};

const getLocalSaleId = (cloudSale = {}) => cloudSale.local_sale_id || cloudSale.localSaleId || cloudSale.id || null;
const isCloudCommitted = (sale = {}) => (sale.source_mode || sale.sourceMode) === 'cloud_committed';
const isTerminalLocalSale = (sale) => sale && !isCloudCommitted(sale)
  && ['closed', 'cancelled'].includes(sale.status);

const isCreditApplied = (sale = {}) => (sale.credit_effect_status || sale.creditEffectStatus) === 'applied';

const isCancelledCloudSale = (sale = {}) => (
  sale?.status === 'cancelled' ||
  Boolean(sale?.cancelled_at || sale?.cancelledAt || sale?.cancellation_id || sale?.cancellationId)
);

const cloudCancellationToLocalPatch = (cloudSale = {}, response = {}) => ({
  status: cloudSale.status || 'cancelled',
  fulfillmentStatus: cloudSale.fulfillment_status || 'cancelled',
  cancelledAt: cloudSale.cancelled_at || cloudSale.cancelledAt || response.cancellation?.created_at || new Date().toISOString(),
  cancelReason: cloudSale.cancel_reason || cloudSale.cancelReason || response.cancellation?.reason || 'cancelacion_cloud',
  cancellationId: cloudSale.cancellation_id || cloudSale.cancellationId || response.cancellation?.id || null,
  cancellationStatus: cloudSale.cancellation_status || cloudSale.cancellationStatus || response.cancellation?.status || 'completed',
  reversalStatus: cloudSale.reversal_status || cloudSale.reversalStatus || 'applied',
  cashReversalStatus: resolveCancellationEffectStatus(cloudSale.cash_reversal_status, cloudSale.cashReversalStatus,
    response.cancellation?.cash_reversal_status, response.cancellation?.cashReversalStatus),
  inventoryReversalStatus: resolveCancellationEffectStatus(cloudSale.inventory_reversal_status, cloudSale.inventoryReversalStatus,
    response.cancellation?.inventory_reversal_status, response.cancellation?.inventoryReversalStatus),
  creditReversalStatus: resolveCancellationEffectStatus(cloudSale.credit_reversal_status, cloudSale.creditReversalStatus,
    response.cancellation?.credit_reversal_status, response.cancellation?.creditReversalStatus),
  cloudSalesSyncStatus: 'synced',
  cloudSalesLastSyncAt: new Date().toISOString(),
  cloudSalesSyncError: null,
  cloudServerVersion: Number(cloudSale.server_version || response.server_version || 0) || null,
  sourceMode: cloudSale.source_mode || 'cloud_committed',
  syncStatus: 'SYNCED'
});

const cloudLineId = (line) => line.metadata?.lineId || line.id;
const mergeCachedSaleItems = (items, previous = []) => {
  if (items.length === 0) return previous;
  if (items.length >= previous.length) return items;
  const updates = new Map(items.map(item => [cloudLineId(item), item]));
  return previous.map(item => {
    const update = updates.get(cloudLineId(item));
    return update ? { ...item, ...update } : item;
  });
};

const upsertCloudSaleCache = async ({ sale, items = [], payments = [], actorHandle = null, database = db }) => {
  if (!sale?.id) return null;
  actorHandle?.assertCurrent?.();
  const key = `${CLOUD_SALE_CACHE_PREFIX}${sale.id}`;
  const existing = await database.table(STORES.SYNC_CACHE).get(key);

  const previous = existing?.value?.sale;
  if (previous && ((previous.source_mode && sale.source_mode && previous.source_mode !== sale.source_mode)
    || Number(previous.server_version || 0) > Number(sale.server_version || 0)
    || (isCancelledCloudSale(previous) && !isCancelledCloudSale(sale)))) return null;
  const row = {
    key,
    value: {
      sale: previous?.server_version === sale.server_version ? { ...previous, ...sale } : sale,
      items: mergeCachedSaleItems(items, existing?.value?.items),
      payments: payments.length > 0 ? payments : normalizeCloudSalePaymentRows(existing?.value?.payments || []),
      cachedAt: nowIso(),
      phase: isCancelledCloudSale(sale)
        ? 'fase6e_cloud_sale_cancellations'
        : isCreditApplied(sale)
          ? 'fase6d_cloud_sales_credit_ledger'
          : (isCloudCommitted(sale) ? 'fase6b_cloud_cashier_sales' : 'fase6a_sales_cloud_base')
    },
    updatedAt: nowIso()
  };

  actorHandle?.assertCurrent?.();
  await database.table(STORES.SYNC_CACHE).put(row);
  actorHandle?.assertCurrent?.();
  return row;
};

const projectFields = (row, fields) => Object.fromEntries(
  Object.entries(fields).filter(([key]) => Object.hasOwn(row, key)).map(([key, target]) => [target, row[key]])
);

const localLineId = (line) => line.lineId || line.cartLineId || line.id;
const projectCommittedItems = (items, localItems = [], existing = null) => {
  const confirmedLines = existing?.sourceMode === 'cloud_committed' ? (existing.items || []) : [];
  if (items.length === 0) return confirmedLines;
  const originalLines = confirmedLines.length ? confirmedLines : localItems;
  const confirmedIds = new Set(items.map(cloudLineId));
  if (confirmedIds.has(undefined) || confirmedIds.has(null) || confirmedIds.size !== items.length) {
    throw new Error('CLOUD_SALE_PROJECTION_LINE_IDENTITY_CONFLICT');
  }
  if (items.length < originalLines.length) {
    // A sparse response can patch an earlier confirmed snapshot. An open
    // draft supplies presentation fields but cannot certify missing lines.
    if (confirmedLines.length === 0
      || !items.every(item => originalLines.some(line => localLineId(line) === cloudLineId(item)))) {
      throw new Error('CLOUD_SALE_PROJECTION_PARTIAL_ITEMS');
    }
    const updates = new Map(items.map(item => [cloudLineId(item), item]));
    return originalLines.map(line => {
      const update = updates.get(localLineId(line));
      return update ? projectCommittedItem(update, line) : line;
    });
  }
  return items.map(item => {
    const matches = line => localLineId(line) === cloudLineId(item);
    const confirmedLine = confirmedLines.find(matches);
    return projectCommittedItem(item, confirmedLine || localItems.find(matches), Boolean(confirmedLine));
  });
};

const projectCommittedItem = (item, localLine, confirmedLine = true) => {
  const lineId = cloudLineId(item);
  return {
    ...localLine,
    ...item,
    ...(!confirmedLine && !Object.hasOwn(item, 'unit_cost') ? { cost: null, costCapturedAtSale: false } : {}),
    ...projectFields(item, {
      product_id: 'productId', product_name: 'name', unit_price: 'price', unit_cost: 'cost',
      line_total: 'lineTotal', discount_amount: 'discountAmount', tax_amount: 'taxAmount',
      batch_id: 'batchId', batch_sku: 'batchSku', batch_expiry_date: 'batchExpiryDate',
      laboratory_id_snapshot: 'laboratoryIdSnapshot',
      laboratory_name_snapshot: 'laboratoryNameSnapshot',
      laboratory_snapshot_source: 'laboratorySnapshotSource'
    }),
    ...projectCloudPharmacyCostAuthority(item, localLine, confirmedLine),
    ...(lineId ? { lineId } : {})
  };
};

const buildLocalCloudCommittedSale = ({ localSale = {}, existing = null, cloudSale = {}, items = [], response = {} }) => ({
  ...localSale,
  ...projectFields(cloudSale, {
    customer_id: 'customerId', customer_name: 'customerName', customer_phone: 'customerPhone',
    subtotal: 'subtotal', discount_total: 'discountTotal', tax_total: 'taxTotal'
  }),
  ...(Object.hasOwn(cloudSale, 'customer_id') && cloudSale.customer_id !== localSale.customerId
    ? {
        customerName: cloudSale.customer_name ?? null,
        customerPhone: cloudSale.customer_phone ?? null
      } : {}),
  id: localSale.id || cloudSale.local_sale_id || cloudSale.id,
  timestamp: cloudSale.sold_at || cloudSale.soldAt || localSale.timestamp || nowIso(),
  soldAt: cloudSale.sold_at || cloudSale.soldAt || localSale.soldAt || null,
  items: projectCommittedItems(items, localSale.items ?? [], existing),
  total: String(cloudSale.total ?? localSale.total ?? 0),
  payments: cloudSalePaymentSnapshot({ response, cloudSale, localSale }),
  paymentMethod: cloudSale.payment_method || localSale.paymentMethod,
  paymentStatus: cloudSale.payment_status || localSale.paymentStatus || null,
  abono: String(cloudSale.amount_paid ?? localSale.abono ?? cloudSale.total ?? 0),
  ...cloudSaleCreditBalancePatch(cloudSale),
  status: cloudSale.status || localSale.status || 'closed',
  // Cloud's confirmed terminal receipt, not the earlier local checkout draft,
  // owns the final checkout lock. Never unlock an unconfirmed or open result.
  ...(cloudSale.status === 'closed' && cloudSale.source_mode === 'cloud_committed'
    ? { isLockedForCheckout: false, lockedAt: null } : {}),
  folio: cloudSale.cloud_folio || cloudSale.folio || localSale.folio,
  posFolio: cloudSale.pos_folio || cloudSale.posFolio || localSale.posFolio || localSale.pos_folio || null,
  cloudFolio: cloudSale.cloud_folio || null,
  salesChannel: cloudSale.sales_channel || cloudSale.salesChannel || localSale.salesChannel
    || (cloudSale.ecommerce_order_id || cloudSale.ecommerce_order_code ? 'ecommerce' : 'local'),
  ecommerceOrderId: cloudSale.ecommerce_order_id || cloudSale.ecommerceOrderId
    || cloudSale.metadata?.ecommerceOrderId || cloudSale.metadata?.ecommerce_order_id
    || localSale.ecommerceOrderId || localSale.metadata?.ecommerceOrderId || null,
  ecommerceOrderCode: cloudSale.ecommerce_order_code || cloudSale.ecommerceOrderCode
    || cloudSale.metadata?.ecommerceOrderCode || cloudSale.metadata?.ecommerce_order_code
    || localSale.ecommerceOrderCode || localSale.metadata?.ecommerceOrderCode || null,
  cloudSaleId: cloudSale.id || response.sale?.id || null,
  cloudSalesSyncStatus: 'synced',
  cloudSalesLastSyncAt: nowIso(),
  cloudSalesSyncError: null,
  cloudServerVersion: Number(cloudSale.server_version || response.server_version || 0) || null,
  sourceMode: cloudSale.source_mode || 'cloud_committed',
  effectsStatus: cloudSale.effects_status || 'payment_recorded',
  cashSessionId: cloudSale.cash_session_id || response.cash_session?.id || null,
  cash_session_id: cloudSale.cash_session_id || response.cash_session?.id || localSale.cash_session_id || null,
  cashMovementId: cloudSale.cash_movement_id || response.cash_movement?.id || null,
  cashEffectStatus: cloudSale.cash_effect_status || null,
  inventoryEffectStatus: cloudSale.inventory_effect_status || 'not_applied',
  creditEffectStatus: cloudSale.credit_effect_status || 'not_applied',
  customerLedgerId: cloudSale.customer_ledger_id || response.ledger_charge?.id || localSale.customerLedgerId || null,
  creditLedgerChargeId: cloudSale.credit_ledger_charge_id || response.ledger_charge?.id || localSale.creditLedgerChargeId || null,
  creditLedgerPaymentId: cloudSale.credit_ledger_payment_id || response.ledger_payment?.id || localSale.creditLedgerPaymentId || null,
  creditCustomerDebtBefore: cloudSale.credit_customer_debt_before ?? response.sale?.credit_customer_debt_before ?? localSale.creditCustomerDebtBefore ?? null,
  creditCustomerDebtAfter: cloudSale.credit_customer_debt_after ?? response.sale?.credit_customer_debt_after ?? localSale.creditCustomerDebtAfter ?? null,
  committedAt: cloudSale.committed_at || null,
  postEffectsCompleted: false,
  syncStatus: 'SYNCED',
  cancelledAt: cloudSale.cancelled_at || localSale.cancelledAt || null,
  cancelReason: cloudSale.cancel_reason || localSale.cancelReason || null,
  cancellationId: cloudSale.cancellation_id || localSale.cancellationId || null,
  cancellationStatus: cloudSale.cancellation_status || localSale.cancellationStatus || null,
  reversalStatus: cloudSale.reversal_status || localSale.reversalStatus || null,
  cashReversalStatus: resolveCancellationEffectStatus(cloudSale.cash_reversal_status, cloudSale.cashReversalStatus,
    localSale.cashReversalStatus, localSale.cash_reversal_status),
  inventoryReversalStatus: resolveCancellationEffectStatus(cloudSale.inventory_reversal_status, cloudSale.inventoryReversalStatus,
    localSale.inventoryReversalStatus, localSale.inventory_reversal_status),
  creditReversalStatus: resolveCancellationEffectStatus(cloudSale.credit_reversal_status, cloudSale.creditReversalStatus,
    localSale.creditReversalStatus, localSale.credit_reversal_status),
});

export const salesCloudLocalRepository = {
  async completeShadowClaim(operation, response, { actorHandle, permission }) {
    await ensureOpen();
    const outbox = db.table(POS_SYNC_STORES.OUTBOX);
    const sales = db.table(STORES.SALES);
    return db.transaction('rw', [outbox, sales, db.table(STORES.SYNC_CACHE)], async () => {
      actorHandle.assertCurrent(permission);
      const row = await outbox.get(operation.id);
      if (row?.status !== OUTBOX_STATUS.PROCESSING || !operation.claimToken
        || row.claimToken !== operation.claimToken || row.licenseKey !== operation.licenseKey) return false;
      const sale = await sales.get(operation.entityId);
      const compensation = operation.operation === SYNC_OPERATIONS.CANCEL_SHADOW;
      if (!sale || sale.sourceMode === 'cloud_committed'
        || (compensation ? sale.cloudShadowCancellationEventKey !== operation.id : sale.status !== row.payload?.sale?.status)) {
        throw Object.assign(new Error('SHADOW_REQUIRES_RECONCILIATION'), { retryable: false });
      }
      await upsertCloudSaleCache({
        sale: response.sale, items: response.items || [],
        payments: normalizeCloudSalePaymentRows(response.payments || [], { saleId: sale.id }), actorHandle
      });
      const acknowledgedAt = nowIso();
      await sales.update(sale.id, {
        cloudSaleId: response.sale.id,
        cloudServerVersion: Math.max(Number(sale.cloudServerVersion || 0), Number(response.sale.server_version || 0)),
        cloudSalesSyncStatus: OUTBOX_STATUS.SYNCED,
        cloudSalesLastSyncAt: acknowledgedAt,
        cloudSalesSyncError: null,
        ...(compensation ? { cloudShadowCancellationStatus: OUTBOX_STATUS.SYNCED } : {})
      });
      await outbox.update(operation.id, {
        status: OUTBOX_STATUS.SYNCED, result: response, claimToken: null,
        lastError: null, updatedAt: acknowledgedAt, syncedAt: acknowledgedAt
      });
      actorHandle.assertCurrent(permission);
      return true;
    });
  },

  async markShadowPending(saleId, { reason = 'pending_shadow_sync' } = {}) {
    if (!saleId) return null;
    await ensureOpen();
    return db.transaction('rw', db.table(STORES.SALES), async () => {
      const table = db.table(STORES.SALES);
      const existing = await table.get(saleId);
      if (!existing || existing.sourceMode === 'cloud_committed' || existing.status === 'cancelled'
        || existing.cloudSalesSyncStatus === OUTBOX_STATUS.SYNCED) return null;

      const patch = {
        cloudSalesSyncStatus: 'pending',
        cloudSalesLastSyncAt: existing.cloudSalesLastSyncAt || null,
        cloudSalesSyncError: reason,
        sourceMode: existing.sourceMode || 'shadow',
        effectsStatus: existing.effectsStatus || 'local_applied'
      };

      await table.update(saleId, patch);
      return { ...existing, ...patch };
    });
  },

  async markShadowFailed(saleId, error) {
    if (!saleId) return null;
    await ensureOpen();
    const existing = await db.table(STORES.SALES).get(saleId);
    if (!existing || existing.sourceMode === 'cloud_committed' || existing.status === 'cancelled'
      || existing.cloudSalesSyncStatus === OUTBOX_STATUS.SYNCED) return null;

    const patch = {
      cloudSalesSyncStatus: 'failed',
      cloudSalesLastSyncAt: nowIso(),
      cloudSalesSyncError: stringifyError(error),
      sourceMode: existing.sourceMode || 'shadow',
      effectsStatus: existing.effectsStatus || 'local_applied'
    };

    await db.table(STORES.SALES).update(saleId, patch);
    return { ...existing, ...patch };
  },

  async saveCloudCommittedSaleSnapshot({ localSale = {}, response = {}, actorHandle = null, recoveryRead = false, projectionLease = null } = {}) {
    actorHandle?.assertCurrent();
    await ensureOpen();
    actorHandle?.assertCurrent();
    const cloudSale = response.sale || {};
    const saleId = localSale.id || cloudSale.local_sale_id || cloudSale.id;

    if (!saleId || !cloudSale.id) return null;

    const items = Array.isArray(response.items) ? response.items : [];
    let localSnapshot;

    const now = nowIso();
    const deterministicLogId = `txn_cloud_sale_${saleId}`;

    await db.transaction(
      'rw',
      [db.table(STORES.SALES), db.table(STORES.TRANSACTION_LOG), ...(projectionLease ? [db.table(STORES.FINANCIAL_INTENTS)] : [])],
      async (transaction) => {
        bindActorTransaction(transaction, actorHandle);
        await assertProjectionLease(transaction, projectionLease, actorHandle);
        const existing = await transaction.table(STORES.SALES).get(saleId);
        actorHandle?.assertCurrent();
        if (isTerminalLocalSale(existing) || existing?.sourceMode === 'shadow' || existing?.cloudShadowIdempotencyKey) {
          throw new Error('CLOUD_SALE_LOCAL_AUTHORITY_CONFLICT');
        }
        {
          const alreadyMapped = await transaction.table(STORES.SALES).where('cloudSaleId').equals(cloudSale.id).toArray();
          actorHandle?.assertCurrent();
          const existingKey = existing?.metadata?.ecommerceConversionKey || existing?.metadata?.idempotencyKey;
          const incomingKey = localSale.metadata?.ecommerceConversionKey || localSale.metadata?.idempotencyKey;
          if ((cloudSale.local_sale_id && cloudSale.local_sale_id !== saleId)
            || alreadyMapped.some(row => row.id !== saleId)
            || (existing?.cloudSaleId && existing.cloudSaleId !== cloudSale.id)
            || (existingKey && incomingKey && existingKey !== incomingKey)) throw new Error('CLOUD_SALE_RECOVERY_IDENTITY_CONFLICT');
        }
        if (existing?.sourceMode === 'cloud_committed'
            && ((isCancelledCloudSale(existing) && !isCancelledCloudSale(cloudSale))
              || Number(existing.cloudServerVersion || 0) > Number(cloudSale.server_version || response.server_version || 0))) {
          if (recoveryRead) throw new Error('CLOUD_SALE_RECOVERY_LOCAL_VERSION_NEWER');
          localSnapshot = existing;
          return;
        }
        localSnapshot = buildLocalCloudCommittedSale({
          localSale: { ...existing, ...localSale }, existing, cloudSale, items, response
        });
        actorHandle?.assertCurrent();
        await transaction.table(STORES.SALES).put(localSnapshot);

        const existingLog = await transaction.table(STORES.TRANSACTION_LOG)
          .filter((log) => (
            log?.type === 'CLOUD_SALE' &&
            (
              log?.saleId === saleId ||
              log?.cloudSaleId === cloudSale.id ||
              log?.id === deterministicLogId
            )
          ))
          .first();

        actorHandle?.assertCurrent();
        await transaction.table(STORES.TRANSACTION_LOG).put({
          id: existingLog?.id || deterministicLogId,
          type: 'CLOUD_SALE',
          status: 'COMPLETED',
          timestamp: existingLog?.timestamp || now,
          updatedAt: now,
          amount: localSnapshot.total,
          saleId,
          cloudSaleId: cloudSale.id,
          folio: localSnapshot.folio,
          sourceMode: 'cloud_committed',
          creditEffectStatus: localSnapshot.creditEffectStatus,
          creditLedgerChargeId: localSnapshot.creditLedgerChargeId || null,
          creditLedgerPaymentId: localSnapshot.creditLedgerPaymentId || null
        });
        await assertProjectionLease(transaction, projectionLease, actorHandle);
        actorHandle?.assertCurrent();
      }
    );

    actorHandle?.assertCurrent();
    return localSnapshot;
  },

  async markLocalSplitParentSettled({ parentOrderId, splitGroupId = null, childSaleIds = [], actorHandle = null } = {}) {
    if (!parentOrderId) throw new Error('SPLIT_PARENT_ID_REQUIRED');
    actorHandle?.assertCurrent();
    await ensureOpen();
    actorHandle?.assertCurrent();

    return db.transaction(
      'rw',
      [db.table(STORES.SALES), db.table(STORES.MENU), db.table(STORES.PRODUCT_BATCHES)],
      async (transaction) => {
        bindActorTransaction(transaction, actorHandle);
        const existing = await transaction.table(STORES.SALES).get(parentOrderId);
        if (!existing) throw new Error('SPLIT_PARENT_LOCAL_NOT_FOUND');

        if (existing.splitSettlementSource === 'cloud_committed' && existing.splitReservationReconciledAt) {
          return existing;
        }

        const settledAt = nowIso();
        const reconciliation = isRestaurantCloudTableShadow(existing)
          ? { status: 'not_owned', warnings: [] }
          : existing.splitReservationReconciledAt
          ? {
            status: existing.splitReservationReconcileStatus || 'completed',
            warnings: Array.isArray(existing.splitReservationReconcileWarnings)
              ? existing.splitReservationReconcileWarnings
              : []
          }
          : await reconcileLocalTableReservations({
            items: existing.items,
            settledAt
          });

        const patch = {
          status: 'cancelled',
          fulfillmentStatus: 'completed',
          splitGroupId: splitGroupId || existing.splitGroupId || null,
          splitChildIds: Array.isArray(childSaleIds) ? childSaleIds : [],
          splitSettledAt: existing.splitSettledAt || settledAt,
          splitSettlementSource: 'cloud_committed',
          splitReservationReconciledAt: existing.splitReservationReconciledAt || settledAt,
          splitReservationReconcileStatus: reconciliation.status,
          splitReservationReconcileWarnings: reconciliation.warnings,
          cloudSalesSyncStatus: 'synced',
          cloudSalesLastSyncAt: settledAt,
          cloudSalesSyncError: null,
          syncStatus: 'SYNCED'
        };

        actorHandle?.assertCurrent();
        await transaction.table(STORES.SALES).update(parentOrderId, patch);
        actorHandle?.assertCurrent();
        return { ...existing, ...patch };
      }
    );
  },

  async getSaleById(saleId) {
    if (!saleId) return null;
    await ensureOpen();
    return db.table(STORES.SALES).get(saleId);
  },

  async getPendingShadowSales({ limit = 25 } = {}) {
    await ensureOpen();

    try {
      const pending = await db.table(STORES.SALES)
        .where('cloudSalesSyncStatus')
        .anyOf(['pending', 'failed'])
        .filter((sale) => sale?.status !== 'open' && sale?.sourceMode !== 'cloud_committed')
        .limit(limit)
        .toArray();

      return pending;
    } catch {
      return db.table(STORES.SALES)
        .filter((sale) => ['pending', 'failed'].includes(sale?.cloudSalesSyncStatus) && sale?.status !== 'open' && sale?.sourceMode !== 'cloud_committed')
        .limit(limit)
        .toArray();
    }
  },

  async applyCloudSalesPayload(response = {}, { actorHandle = null, projectionLease = null } = {}) {
    actorHandle?.assertCurrent();
    await ensureOpen();
    const sales = Array.isArray(response.sales) ? response.sales : (response.sale ? [response.sale] : []);
    const items = Array.isArray(response.items) ? response.items : [];
    const payments = Array.isArray(response.payments) ? response.payments : [];
    actorHandle?.assertCurrent?.();
    return db.transaction('rw', [STORES.SYNC_CACHE, STORES.SALES, ...(projectionLease ? [STORES.FINANCIAL_INTENTS] : [])], async (transaction) => {
      bindActorTransaction(transaction, actorHandle);
      await assertProjectionLease(transaction, projectionLease, actorHandle);
      let cached = 0;
      let patchedLocal = 0;
      actorHandle?.assertCurrent?.();

      for (const sale of sales) {
      actorHandle?.assertCurrent?.();
      const saleItems = items.filter((item) => item.sale_id === sale.id || item.saleId === sale.id);
      const salePayments = normalizeCloudSalePaymentRows(payments.filter((payment) => (
        payment?.sale_id === sale.id || payment?.saleId === sale.id
        || (!(payment?.sale_id || payment?.saleId) && sales.length === 1 && response.sale?.id === sale.id)
      )), { saleId: sale.id });
      if (await upsertCloudSaleCache({ sale, items: saleItems, payments: salePayments, actorHandle, database: transaction })) cached += 1;

      const localSaleId = getLocalSaleId(sale);
      if (!localSaleId) continue;

      const localSale = await transaction.table(STORES.SALES).get(localSaleId);
      if (!localSale) continue;
      // Shadow cache is a projection. A pull (including an older snapshot)
      // never amends the Local sale, its tender, or its compensation receipt.
      if (sale.source_mode === 'shadow' || localSale.sourceMode === 'shadow'
        || localSale.cloudShadowIdempotencyKey || isTerminalLocalSale(localSale)) continue;
      if (localSale.status === 'cancelled' && !isCancelledCloudSale(sale)) continue;

      if (Number(localSale.cloudServerVersion || 0) > Number(sale.server_version || 0)) continue;
      if (localSale.sourceMode !== 'cloud_committed'
        && (['pending', 'failed'].includes(String(localSale.cloudSalesSyncStatus || '').toLowerCase())
          || ['pending', 'failed'].includes(String(localSale.syncStatus || '').toLowerCase()))) {
        continue;
      }
      const saleIsCancelled = isCancelledCloudSale(sale);

      // Preserve committed commercial/inventory fields. A permission-limited
      // receipt may initially omit costs; an authorized pull can supply the
      // server's exact authority without replacing unrelated line fields.
      if (localSale.sourceMode === 'cloud_committed' && isCloudCommitted(sale) && !saleIsCancelled) {
        const authorityRows = new Map(saleItems
          .filter(item => Object.hasOwn(item.metadata || {}, 'farCostLineAuthorityV1'))
          .map(item => [cloudLineId(item), item]));
        let costProjectionChanged = false;
        const authoritativeItems = (localSale.items || []).map(line => {
          const row = authorityRows.get(localLineId(line));
          if (!row || (line.productId && row.product_id !== line.productId)
            || Number(row.quantity) !== Number(line.quantity)) return line;
          costProjectionChanged = true;
          return {
            ...line,
            ...projectCloudPharmacyCostAuthority(row, line, true),
            metadata: { ...(line.metadata || {}), farCostLineAuthorityV1: row.metadata.farCostLineAuthorityV1 }
          };
        });
        if (salePayments.length > 0 || Object.hasOwn(sale, 'current_balance_due') || costProjectionChanged) {
          actorHandle?.assertCurrent?.();
          await transaction.table(STORES.SALES).update(localSaleId, {
            ...(Object.hasOwn(sale, 'current_balance_due') ? cloudSaleCreditBalancePatch(sale) : {}),
            cloudServerVersion: Number(sale.server_version || 0),
            ...(salePayments.length > 0 ? { payments: salePayments } : {}),
            ...(costProjectionChanged ? { items: authoritativeItems } : {}),
            cash_session_id: sale.cash_session_id || localSale.cash_session_id || localSale.cashSessionId || null
          });
          actorHandle?.assertCurrent?.();
          patchedLocal += 1;
        }
        continue;
      }

      const patch = saleIsCancelled
        ? cloudCancellationToLocalPatch(sale, response)
        : cloudSaleToLocalSyncPatch(sale, response);
      if (salePayments.length > 0) patch.payments = salePayments;

      actorHandle?.assertCurrent?.();
      await transaction.table(STORES.SALES).update(localSaleId, patch);
      actorHandle?.assertCurrent?.();
      patchedLocal += 1;
      }

      await assertProjectionLease(transaction, projectionLease, actorHandle);
      actorHandle?.assertCurrent?.();
      return { cached, patchedLocal };
    });
  }
};

export default salesCloudLocalRepository;
