import { Money } from '../utils/moneyMath';
import { isFinanciallyClosedSale } from './sales/financialStats';
import {
  getExplicitSalePaymentRows,
  isRestaurantSplitCashPayment,
  normalizeRestaurantSplitPaymentMethod
} from './sales/paymentMethodContract';
import { STORES } from './db/dexie';
import { buildCashReconciliation } from './layawayFinancialProjection';
import {
  getSaleDisplayReference,
  getSaleIdentityReferences,
  getSaleSecondaryReference,
  normalizeSaleTraceability
} from './sales/saleReference';

const zeroTotals = { ventasContado: '0', abonosFiado: '0' };
const records = (value) => (Array.isArray(value) ? value.filter(Boolean) : []);

const readSaleAmount = (value) => {
  if ((typeof value !== 'string' && typeof value !== 'number') || String(value).trim() === '') return null;
  if (!/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(String(value).trim())) return null;
  try {
    const amount = Money.init(value);
    return amount.gte(0) ? amount : null;
  } catch {
    return null;
  }
};

const unavailableCommercialTicket = () => Object.freeze({
  status: 'unavailable',
  saleCount: null,
  totalAmount: null,
  averageAmount: null
});

export const commercialTicketSummaryFromAggregate = (totalAmount, saleCount) => {
  const total = readSaleAmount(totalAmount);
  const countText = typeof saleCount === 'number' || typeof saleCount === 'string'
    ? String(saleCount).trim()
    : '';
  if (!total || !/^\d+$/.test(countText)) return unavailableCommercialTicket();

  const count = Number(countText);
  if (!Number.isSafeInteger(count)) return unavailableCommercialTicket();
  if (count === 0) {
    if (!total.eq(0)) return unavailableCommercialTicket();
    return Object.freeze({ status: 'no_sales', saleCount: 0, totalAmount: '0', averageAmount: null });
  }

  return Object.freeze({
    status: 'available',
    saleCount: count,
    totalAmount: Money.toExactString(total),
    averageAmount: Money.toExactString(Money.divide(total, count))
  });
};

/**
 * A commercial ticket is one financially closed sale, regardless of tender
 * rows. Cash movements, layaway advances, cancellations and soft deleted
 * sales do not create additional commercial tickets.
 */
export const calculateCommercialTicketSummary = (sales = []) => {
  const closedSales = records(sales).filter((sale) => (
    isFinanciallyClosedSale(sale) && !sale.deletedAt && !sale.deleted_at
  ));
  if (closedSales.length === 0) {
    return Object.freeze({ status: 'no_sales', saleCount: 0, totalAmount: '0', averageAmount: null });
  }

  const uniqueSales = new Map();
  for (const sale of closedSales) {
    const id = String(sale.id ?? sale.sale_id ?? sale.saleId ?? '').trim();
    const amount = readSaleAmount(sale.total ?? sale.net_total ?? sale.net_sales_total);
    if (!id || !amount) return unavailableCommercialTicket();
    const existing = uniqueSales.get(id);
    if (existing && !existing.eq(amount)) return unavailableCommercialTicket();
    uniqueSales.set(id, amount);
  }

  let total = Money.init(0);
  for (const amount of uniqueSales.values()) total = Money.add(total, amount);
  return commercialTicketSummaryFromAggregate(Money.toExactString(total), uniqueSales.size);
};

const hasAmountValue = (value) => value !== null && value !== undefined && value !== '';

const sessionEnd = (cashSession, endOverride) => (
  endOverride || cashSession.fecha_cierre || new Date().toISOString()
);

const loadOptionalTable = async (database, tableName) => {
  try {
    return await database.table(tableName).toArray();
  } catch {
    return [];
  }
};

const loadSessionSales = async (database, cashSession, endOverride) => {
  if (!cashSession?.id) return [];
  const end = sessionEnd(cashSession, endOverride);
  const salesTable = database.table(STORES.SALES);

  const [taggedSales, legacySales, deletedSales] = await Promise.all([
    salesTable
      .where('cash_session_id')
      .equals(cashSession.id)
      .toArray(),
    salesTable
      .where('timestamp')
      .between(cashSession.fecha_apertura, end, true, true)
      .filter((sale) => !sale?.cash_session_id)
      .toArray(),
    loadOptionalTable(database, STORES.DELETED_SALES)
  ]);
  const archivedSales = records(deletedSales).filter((sale) => (
    sale.cash_session_id === cashSession.id
    || (!sale.cash_session_id && Date.parse(sale.timestamp || 0) >= Date.parse(cashSession.fecha_apertura || 0)
      && Date.parse(sale.timestamp || 0) <= Date.parse(end || 0))
  ));
  return Array.from(new Map(
    [...records(taggedSales), ...records(legacySales), ...archivedSales]
      .map((sale) => [sale.id || sale.timestamp, sale])
  ).values());
};

const sumCloudCustomerPaymentMovements = (movements = []) => {
  let total = Money.init(0);

  for (const movement of records(movements)) {
    const type = String(movement.tipo || movement.type || '').toLowerCase();
    const source = String(movement.origen || movement.source || '').toLowerCase();
    const isCustomerPayment = type === 'abono_cliente' || source === 'customer_payment';

    if (isCustomerPayment) {
      total = Money.add(total, movement.monto ?? movement.amount ?? 0);
    }
  }

  return Money.toExactString(total);
};

export const isCloudCashSession = (cashSession = {}, { isCloudCash = false } = {}) => Boolean(
  isCloudCash ||
  cashSession?.cloudCash ||
  hasAmountValue(cashSession?.expected_cash_total) ||
  hasAmountValue(cashSession?.total_teorico_cloud)
);

const parseExpectedCashField = (value) => {
  if (value === null || value === undefined || value === '') return { present: false, amount: null };
  if (typeof value !== 'string' && typeof value !== 'number') return { present: true, amount: null };
  const text = String(value).trim();
  if (!text || !/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
    return { present: true, amount: null };
  }
  try {
    return { present: true, amount: Money.init(text) };
  } catch {
    return { present: true, amount: null };
  }
};

/**
 * expected_cash_total is the Cloud authority. total_teorico_cloud is its
 * local alias; when both are present they must describe the same snapshot.
 */
export const resolveExpectedCashAmount = (cashSession = {}) => {
  const session = cashSession && typeof cashSession === 'object' ? cashSession : {};
  if (session.expectedCashStatus === 'conflicting') {
    return { status: 'conflicting', amount: null, reason: 'snapshots_disagree' };
  }

  const hasExpectedField = Object.prototype.hasOwnProperty.call(session, 'expected_cash_total');
  const expected = parseExpectedCashField(session.expected_cash_total);
  const alias = parseExpectedCashField(session.total_teorico_cloud);

  if (hasExpectedField && !expected.present && alias.present) {
    return { status: 'conflicting', amount: null, reason: 'authoritative_amount_missing' };
  }
  if ((expected.present && !expected.amount) || (alias.present && !alias.amount)) {
    return { status: 'unavailable', amount: null, reason: 'invalid_amount' };
  }
  if (expected.amount && alias.amount && !expected.amount.eq(alias.amount)) {
    return { status: 'conflicting', amount: null, reason: 'fields_disagree' };
  }

  const amount = expected.amount || alias.amount;
  if (!amount) return { status: 'unavailable', amount: null, reason: 'missing_amount' };
  return { status: 'available', amount: Money.toExactString(amount), reason: null };
};

export const buildCashSessionTotals = (cashSession = {}, salesTotals = zeroTotals, cashMovements = [], options = {}) => {
  const isCloud = isCloudCashSession(cashSession, options);
  const hasCloudSales = hasAmountValue(cashSession?.ventas_efectivo);
  const hasCloudCustomerPayments = hasAmountValue(cashSession?.abonos_fiado);

  // En cloud, Supabase es la fuente oficial de totales de caja.
  // Los movimientos se muestran para auditoria; los agregados cloud evitan doble conteo.
  return {
    ventasContado: isCloud && hasCloudSales
      ? String(cashSession.ventas_efectivo)
      : String(salesTotals?.ventasContado || '0'),
    abonosFiado: isCloud && hasCloudCustomerPayments
      ? String(cashSession.abonos_fiado)
      : (isCloud ? sumCloudCustomerPaymentMovements(cashMovements) : String(salesTotals?.abonosFiado || '0'))
  };
};

export const resolveCashSessionAmounts = (cashSession = {}, totals = zeroTotals, options = {}) => {
  const isCloud = isCloudCashSession(cashSession, options);
  const ventasContado = isCloud && hasAmountValue(cashSession?.ventas_efectivo)
    ? String(cashSession.ventas_efectivo)
    : String(totals?.ventasContado || '0');
  const abonosFiado = isCloud && hasAmountValue(cashSession?.abonos_fiado)
    ? String(cashSession.abonos_fiado)
    : String(totals?.abonosFiado || '0');
  const entradasEfectivo = String(cashSession?.entradas_efectivo || '0');
  const salidasEfectivo = String(cashSession?.salidas_efectivo || '0');
  const fondoInicial = String(cashSession?.monto_inicial || '0');

  if (isCloud) {
    const expectedCash = resolveExpectedCashAmount(cashSession);
    return {
      fondoInicial,
      ventasContado,
      abonosFiado,
      entradasEfectivo,
      salidasEfectivo,
      totalTeorico: expectedCash.amount,
      expectedCashStatus: expectedCash.status === 'available' ? 'confirmed' : expectedCash.status,
      source: expectedCash.status === 'available'
        ? 'cloud_aggregate'
        : expectedCash.status === 'conflicting'
          ? 'cloud_conflict'
          : 'cloud_unavailable'
    };
  }

  // Local: la conciliacion usa IDs de pagos de apartado y no vuelve a sumar
  // efectivo al momento de entregar la mercancia.
  if (!isCloud && totals?.reconciliation) {
    return {
      fondoInicial,
      ventasContado,
      abonosFiado,
      entradasEfectivo,
      salidasEfectivo,
      totalTeorico: String(totals.reconciliation.theoreticalCash),
      source: 'local_reconciliation',
      expectedCashStatus: 'projected',
      reconciliation: totals.reconciliation
    };
  }

  const ingresos = Money.add(
    Money.add(Money.init(fondoInicial), Money.init(ventasContado)),
    Money.add(Money.init(abonosFiado), Money.init(entradasEfectivo))
  );

  return {
    fondoInicial,
    ventasContado,
    abonosFiado,
    entradasEfectivo,
    salidasEfectivo,
    totalTeorico: Money.toExactString(Money.subtract(ingresos, Money.init(salidasEfectivo))),
    source: 'local_projection',
    expectedCashStatus: 'projected'
  };
};

export const calculateSessionTotals = (sales = []) => {
  let contado = Money.init(0);
  let abonosFiado = Money.init(0);

  for (const sale of records(sales)) {
    const trackedCancellation = sale?.status === 'cancelled' && sale?.cancellationFinancials?.version === 1;
    if (!isFinanciallyClosedSale(sale) && !trackedCancellation) continue;

    const rawMethod = String(sale.paymentMethod || sale.payment_method || '').trim().toLowerCase();
    const method = normalizeRestaurantSplitPaymentMethod(rawMethod);
    // A delivered layaway is a commercial sale recognition, not another cash
    // receipt. Its advances were already recorded when they were paid.
    if (sale.isLayawayConversion === true || rawMethod === 'layaway_completed') continue;
    const paymentAmount = sale.paymentData?.amount;
    const explicitPayments = getExplicitSalePaymentRows(sale);
    if (explicitPayments !== null) {
      const cashApplied = explicitPayments.reduce((sum, payment) => {
        if (!isRestaurantSplitCashPayment(payment)) return sum;
        return Money.add(sum, payment?.amount ?? payment?.total ?? 0);
      }, Money.init(0));
      const hasCreditPayment = explicitPayments.some((payment) => (
        normalizeRestaurantSplitPaymentMethod(
          payment?.method || payment?.paymentMethod || payment?.payment_method
        ) === 'credit'
      ));
      if (method === 'credit' || hasCreditPayment) {
        abonosFiado = Money.add(abonosFiado, cashApplied);
      } else {
        contado = Money.add(contado, cashApplied);
      }
      continue;
    }
    const isCash = method === 'cash' || (!rawMethod && Number(paymentAmount) > 0);

    if (isCash) {
      contado = Money.add(contado, sale.total || paymentAmount || 0);
    } else if (method === 'credit') {
      abonosFiado = Money.add(abonosFiado, sale.abono || 0);
    }
  }

  return {
    ventasContado: Money.toExactString(contado),
    abonosFiado: Money.toExactString(abonosFiado)
  };
};

const loadCashSessionFinancialData = async (database, cashSession, endOverride) => {
  if (!cashSession?.id) {
    return {
      cashMovements: [],
      sales: [],
      totals: zeroTotals,
      reconciliation: null
    };
  }

  const end = sessionEnd(cashSession, endOverride);
  const [cashMovements, sales, layaways] = await Promise.all([
    database.table(STORES.MOVIMIENTOS_CAJA)
      .where('cash_session_id')
      .equals(cashSession.id)
      .toArray(),
    loadSessionSales(database, cashSession, end),
    loadOptionalTable(database, STORES.LAYAWAYS)
  ]);
  const safeCashMovements = records(cashMovements);
  const safeSales = records(sales);
  const reconciliation = buildCashReconciliation({
    cashSession: { ...cashSession, fecha_cierre: end },
    sales: safeSales,
    layaways: records(layaways),
    cashMovements: safeCashMovements
  });
  const totals = buildCashSessionTotals(
    cashSession,
    calculateSessionTotals(safeSales),
    safeCashMovements
  );
  Object.defineProperty(totals, 'commercialTicket', {
    value: calculateCommercialTicketSummary(safeSales),
    enumerable: false
  });
  // Compatibilidad: los consumidores antiguos comparan exactamente este objeto.
  // La proyección completa viaja como campo propio del resultado.
  Object.defineProperty(totals, 'reconciliation', { value: reconciliation, enumerable: false });

  return {
    cashMovements: safeCashMovements,
    sales: safeSales,
    totals,
    reconciliation
  };
};

export async function loadCashSessionTotals(database, cashSession, endOverride) {
  const { totals } = await loadCashSessionFinancialData(database, cashSession, endOverride);
  return totals;
}

const normalizeIdentity = (value) => String(value ?? '').trim().toLowerCase();

const saleEffectType = (movement = {}) => {
  const type = String(movement.tipo || movement.type || '').toLowerCase();
  // Informational credit rows are presentation-only and must never collapse
  // into the identity of an official cash receipt.
  if (type === 'venta_credito') return null;
  if (['venta', 'venta_efectivo', 'venta_tarjeta'].includes(type)) return 'sale';
  if (['abono', 'abono_cliente'].includes(type)) return 'customer_payment';
  if (['cancelacion', 'reversa'].includes(type)) return type;
  return type || null;
};

const movementSaleReferences = (movement = {}) => {
  const referenceType = normalizeIdentity(
    movement.referenceType || movement.reference_type
  );
  const referenceIdAllowed = !referenceType || referenceType === 'sale';

  return [
    movement.saleId,
    movement.sale_id,
    ...(referenceIdAllowed
      ? [movement.referenceId, movement.reference_id]
      : []),
    movement.metadata?.sale_id,
    movement.metadata?.saleId
  ].map(normalizeIdentity).filter(Boolean);
};

export const buildSaleIdentityIndex = (sales = []) => {
  const index = new Map();
  for (const sale of records(sales)) {
    for (const identity of getSaleIdentityReferences(sale)) {
      index.set(normalizeIdentity(identity), sale);
    }
  }
  return index;
};

const resolveMovementSale = (movement, saleIndex) => {
  for (const identity of movementSaleReferences(movement)) {
    const sale = saleIndex.get(identity);
    if (sale) return sale;
  }
  return null;
};

const saleEffectKey = (sale, movement) => {
  const identity = normalizeIdentity(getSaleIdentityReferences(sale)[0]);
  const effect = saleEffectType(movement);
  const amount = Money.toExactString(Money.init(movement.monto ?? movement.amount ?? 0));
  const tender = String(movement.tipo || movement.type || '').toLowerCase() === 'venta_tarjeta' ? 'noncash' : 'cash';
  return identity && effect ? `${identity}::${effect}::${tender}::${amount}` : null;
};

export const enrichOfficialCashMovements = (cashMovements = [], sales = []) => {
  const saleIndex = buildSaleIdentityIndex(sales);
  const cashMovementSales = new Map();
  for (const sale of records(sales)) {
    const movementIds = [sale.cashMovementId, sale.cash_movement_id,
      ...(getExplicitSalePaymentRows(sale) || []).filter(isRestaurantSplitCashPayment)
        .map((payment) => payment.cash_movement_id || payment.cashMovementId)];
    for (const id of movementIds.filter(Boolean)) cashMovementSales.set(normalizeIdentity(id), sale);
  }

  return records(cashMovements).map((movement) => {
    const sale = resolveMovementSale(movement, saleIndex) || cashMovementSales.get(normalizeIdentity(movement.id));
    if (!sale) return movement;

    const traceability = normalizeSaleTraceability(sale);
    return {
      ...movement,
      sale,
      saleId: movement.saleId || movement.sale_id || sale.id || null,
      sale_id: movement.sale_id || movement.saleId || sale.id || null,
      ...traceability,
      primaryReference: getSaleDisplayReference(sale),
      secondaryReference: getSaleSecondaryReference(sale)
    };
  });
};

const resolveCreditFinancedAmount = ({
  sale,
  explicitPayments,
  cashApplied,
  nonCashApplied,
  creditApplied,
  paymentAmount
}) => {
  if (creditApplied?.gt(0)) return creditApplied;

  const firstPositiveAmount = (values) => {
    for (const value of values) {
      if (!hasAmountValue(value) || !Number.isFinite(Number(value))) continue;
      const amount = Money.init(value);
      if (amount.gt(0)) return amount;
    }
    return null;
  };

  const originalBalance = firstPositiveAmount([
    sale.originalBalanceDue,
    sale.original_balance_due
  ]);
  if (originalBalance) return originalBalance;

  const totalValue = sale.total ?? paymentAmount;
  const hasTotal = hasAmountValue(totalValue) && Number.isFinite(Number(totalValue));
  const paidValues = [sale.abono, sale.amountPaid, sale.amount_paid, sale.paymentData?.amountPaid];
  const initialPaidValue = paidValues.find((value) => (
    hasAmountValue(value) && Number.isFinite(Number(value))
  ));
  const hasInitialPaid = initialPaidValue !== undefined;
  if (hasTotal && (explicitPayments !== null || hasInitialPaid)) {
    const total = Money.init(totalValue);
    const paid = explicitPayments !== null
      ? Money.add(cashApplied, nonCashApplied)
      : Money.init(initialPaidValue);
    const safePaid = paid.gt(0) ? paid : Money.init(0);
    return total.gt(safePaid) ? Money.subtract(total, safePaid) : Money.init(0);
  }

  const currentBalance = firstPositiveAmount([
    sale.saldoPendiente,
    sale.balanceDue,
    sale.balance_due
  ]);
  if (currentBalance) return currentBalance;

  return hasTotal ? Money.init(totalValue) : Money.init(0);
};

export const normalizeSaleMovements = (sales = []) => {
  const movements = [];

  for (const sale of records(sales)) {
    const trackedCancellation = sale?.status === 'cancelled' && sale?.cancellationFinancials?.version === 1;
    if (!isFinanciallyClosedSale(sale) && !trackedCancellation) continue;

    const rawMethod = String(sale.paymentMethod || sale.payment_method || '').trim().toLowerCase();
    const method = normalizeRestaurantSplitPaymentMethod(rawMethod);
    // A delivered layaway is a commercial sale recognition. Its advances were
    // already recorded as cash movements when paid, so do not synthesize a
    // cash, card, or transfer movement for the conversion itself.
    if (sale.isLayawayConversion === true || rawMethod === 'layaway_completed') continue;
    const paymentAmount = sale.paymentData?.amount;
    const explicitPayments = getExplicitSalePaymentRows(sale);
    const isCash = method === 'cash' || (!rawMethod && Number(paymentAmount) > 0);
    const saleLabel = getSaleDisplayReference(sale) || sale.ticketNumber || sale.id;
    const traceability = normalizeSaleTraceability(sale);
    const secondaryReference = getSaleSecondaryReference(sale);

    if (explicitPayments !== null) {
      const cashApplied = explicitPayments.reduce((sum, payment) => (
        isRestaurantSplitCashPayment(payment)
          ? Money.add(sum, payment?.amount ?? payment?.total ?? 0)
          : sum
      ), Money.init(0));
      const nonCashApplied = explicitPayments.reduce((sum, payment) => (
        ['card', 'transfer'].includes(normalizeRestaurantSplitPaymentMethod(
          payment?.method || payment?.paymentMethod || payment?.payment_method
        ))
          ? Money.add(sum, payment?.amount ?? payment?.total ?? 0)
          : sum
      ), Money.init(0));
      const creditApplied = explicitPayments.reduce((sum, payment) => (
        normalizeRestaurantSplitPaymentMethod(
          payment?.method || payment?.paymentMethod || payment?.payment_method
        ) === 'credit'
          ? Money.add(sum, payment?.amount ?? payment?.total ?? 0)
          : sum
      ), Money.init(0));
      const isCredit = method === 'credit' || creditApplied.gt(0);

      if (isCredit && cashApplied.gt(0)) {
        movements.push({
          id: sale.id || `abono-${sale.timestamp}`,
          sale,
          saleId: sale.id || null,
          sale_id: sale.id || null,
          referenceType: 'sale',
          referenceId: sale.id || null,
          tipo: 'abono',
          monto: Money.toExactString(cashApplied),
          concepto: saleLabel,
          secondaryReference: `Abono fiado · ${secondaryReference}`,
          ...traceability,
          fecha: sale.timestamp
        });
      } else if (!isCredit && cashApplied.gt(0)) {
        movements.push({
          id: sale.id || `venta-${sale.timestamp}`,
          sale,
          saleId: sale.id || null,
          sale_id: sale.id || null,
          referenceType: 'sale',
          referenceId: sale.id || null,
          tipo: 'venta',
          monto: Money.toExactString(cashApplied),
          concepto: saleLabel,
          secondaryReference,
          ...traceability,
          fecha: sale.timestamp
        });
      }
      if (nonCashApplied.gt(0)) {
        const nonCashDetails = ['card', 'transfer'].map((paymentMethod) => {
          const applied = explicitPayments.reduce((sum, payment) => (
            normalizeRestaurantSplitPaymentMethod(payment.method || payment.paymentMethod || payment.payment_method) === paymentMethod
              ? Money.add(sum, payment.amount ?? payment.total ?? 0) : sum
          ), Money.init(0));
          return applied.gt(0) ? `${paymentMethod === 'card' ? 'Tarjeta' : 'Transferencia'} $${applied.toFixed(2)}` : null;
        }).filter(Boolean).join(' · ');
        movements.push({
          id: cashApplied.gt(0) ? `${sale.id || sale.timestamp}:noncash` : (sale.id || `venta-${sale.timestamp}`),
          sale,
          saleId: sale.id || null,
          sale_id: sale.id || null,
          referenceType: 'sale',
          referenceId: sale.id || null,
          tipo: 'venta_tarjeta',
          monto: Money.toExactString(nonCashApplied),
          concepto: saleLabel,
          secondaryReference: [secondaryReference, nonCashDetails].filter(Boolean).join(' · '),
          ...traceability,
          fecha: sale.timestamp
        });
      }
      if (isCredit && !trackedCancellation) {
        const financedAmount = resolveCreditFinancedAmount({
          sale,
          explicitPayments,
          cashApplied,
          nonCashApplied,
          creditApplied,
          paymentAmount
        });
        if (financedAmount.gt(0)) {
          movements.push({
            id: `${sale.id || sale.timestamp}:credit-info`,
            sale,
            saleId: sale.id || null,
            sale_id: sale.id || null,
            referenceType: 'sale',
            referenceId: sale.id || null,
            tipo: 'venta_credito',
            monto: Money.toExactString(financedAmount),
            concepto: saleLabel,
            secondaryReference: [secondaryReference, 'Saldo financiado'].filter(Boolean).join(' · '),
            ...traceability,
            fecha: sale.timestamp
          });
        }
      }
      continue;
    }

    const isCredit = method === 'credit';
    if (isCash) {
      movements.push({
        id: sale.id || `venta-${sale.timestamp}`,
        sale,
        saleId: sale.id || null,
        sale_id: sale.id || null,
        referenceType: 'sale',
        referenceId: sale.id || null,
        tipo: 'venta',
        monto: String(sale.total || paymentAmount || 0),
        concepto: saleLabel,
        secondaryReference,
        ...traceability,
        fecha: sale.timestamp
      });
    } else if (isCredit) {
      if (Number(sale.abono) > 0) {
        movements.push({
          id: sale.id || `abono-${sale.timestamp}`,
          sale,
          saleId: sale.id || null,
          sale_id: sale.id || null,
          referenceType: 'sale',
          referenceId: sale.id || null,
          tipo: 'abono',
          monto: String(sale.abono),
          concepto: saleLabel,
          secondaryReference: `Abono fiado · ${secondaryReference}`,
          ...traceability,
          fecha: sale.timestamp
        });
      }
      if (!trackedCancellation) {
        const financedAmount = resolveCreditFinancedAmount({
          sale,
          explicitPayments: null,
          cashApplied: Money.init(0),
          nonCashApplied: Money.init(0),
          creditApplied: Money.init(0),
          paymentAmount
        });
        if (financedAmount.gt(0)) {
          movements.push({
            id: `${sale.id || sale.timestamp}:credit-info`,
            sale,
            saleId: sale.id || null,
            sale_id: sale.id || null,
            referenceType: 'sale',
            referenceId: sale.id || null,
            tipo: 'venta_credito',
            monto: Money.toExactString(financedAmount),
            concepto: saleLabel,
            secondaryReference: [secondaryReference, 'Saldo financiado'].filter(Boolean).join(' · '),
            ...traceability,
            fecha: sale.timestamp
          });
        }
      }
    } else {
      movements.push({
        id: sale.id || `venta-${sale.timestamp}`,
        sale,
        saleId: sale.id || null,
        sale_id: sale.id || null,
        referenceType: 'sale',
        referenceId: sale.id || null,
        tipo: 'venta_tarjeta',
        monto: String(sale.total || paymentAmount || 0),
        concepto: saleLabel,
        secondaryReference: `${secondaryReference} · ${sale.paymentMethod || sale.payment_method || 'Otro'}`,
        ...traceability,
        fecha: sale.timestamp
      });
    }
  }

  return movements;
};

export const deduplicateSyntheticSaleMovements = (
  officialMovements = [],
  syntheticMovements = []
) => {
  const officialKeys = new Set(
    records(officialMovements)
      .map((movement) => movement.sale ? saleEffectKey(movement.sale, movement) : null)
      .filter(Boolean)
  );

  return records(syntheticMovements).filter((movement) => {
    const key = movement.sale ? saleEffectKey(movement.sale, movement) : null;
    return !key || !officialKeys.has(key);
  });
};

export async function loadCashSessionProjection(database, cashSession, endOverride) {
  if (!cashSession) {
    return {
      sales: [],
      movements: [],
      totals: zeroTotals
    };
  }

  const end = sessionEnd(cashSession, endOverride);
  const [financialData, deletedSales, wasteLogs] = await Promise.all([
    loadCashSessionFinancialData(database, cashSession, end),
    database.table(STORES.DELETED_SALES)
      .where('deletedAt')
      .between(cashSession.fecha_apertura, end, true, true)
      .toArray(),
    database.table(STORES.WASTE)
      .where('timestamp')
      .between(cashSession.fecha_apertura, end, true, true)
      .toArray(),
  ]);
  const {
    cashMovements: safeCashMovements,
    sales: safeSales,
    totals,
    reconciliation
  } = financialData;
  const safeDeletedSales = records(deletedSales);
  const safeWasteLogs = records(wasteLogs);

  const officialCashMovements = enrichOfficialCashMovements(safeCashMovements, safeSales);
  const syntheticSaleMovements = deduplicateSyntheticSaleMovements(
    officialCashMovements,
    normalizeSaleMovements(safeSales)
  );

  const movements = [
    ...officialCashMovements,
    ...syntheticSaleMovements,
    ...safeDeletedSales.map((sale) => ({
      id: `del-sale-${sale.id}`,
      tipo: 'venta_eliminada',
      monto: String(sale.total || sale.paymentData?.amount || 0),
      concepto: `Venta Eliminada #${String(sale.folio || sale.ticketNumber || sale.id).substring(0, 12)}`,
      fecha: sale.deletedAt
    })),
    ...safeWasteLogs.map((waste) => ({
      id: waste.id,
      tipo: 'merma',
      monto: String(waste.lossAmount || 0),
      concepto: `Merma/Eliminado: ${waste.productName} (${waste.quantity}${waste.unit})`,
      fecha: waste.timestamp
    }))
  ].sort((a, b) => Date.parse(b.fecha) - Date.parse(a.fecha));

  return {
    sales: safeSales,
    movements,
    totals,
    reconciliation
  };
}
