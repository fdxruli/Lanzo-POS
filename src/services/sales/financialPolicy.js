import { Money } from '../../utils/moneyMath';
import Big from 'big.js';

export const FINANCIAL_QUALITY_THRESHOLDS = Object.freeze({
  WARNING_MISSING_REVENUE_PCT: 10,
  BLOCKING_MISSING_REVENUE_PCT: 15
});

export const SALE_STATUS = Object.freeze({
  OPEN: 'open',
  CLOSED: 'closed',
  CANCELLED: 'cancelled'
});

export const PAYMENT_METHODS = Object.freeze({
  CASH: 'efectivo',
  CREDIT: 'fiado',
  CARD: 'tarjeta',
  TRANSFER: 'transferencia'
});

export const normalizeFinancialNumber = (value, fallback = 0) => {
  if (value === null || value === undefined || value === '') return fallback;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return fallback;

    const cleaned = trimmed.replace(/[^0-9.-]+/g, '');
    if (!cleaned || cleaned === '-' || cleaned === '.' || cleaned === '-.') return Number.NaN;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  try {
    const parsed = Money.toNumber(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  } catch {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
};

export const isMissingUnitCost = (cost) => {
  if (cost === null || cost === undefined || cost === '') return true;

  const numericCost = normalizeFinancialNumber(cost, Number.NaN);
  // Keep the generic analytics contract fail-closed: zero is only known when
  // the sale or movement explicitly records that it was captured.
  return !Number.isFinite(numericCost) || numericCost <= 0;
};

const hasCapturedZeroCost = (item = {}) => {
  if (item.costCapturedAtSale === true || item.cost_captured_at_sale === true) return true;
  const source = item.costSource ?? item.cost_source;
  return ['receipt', 'catalog_at_receipt', 'catalog_at_sale', 'lot_at_sale']
    .includes(String(source || '').toLowerCase());
};

// inventoryCostTotal is written by the pharmacy inventory flow. Generic
// reports and non-pharmacy snapshots retain their existing contract.
const isPharmacyBatchCostSnapshot = (item = {}) => (
  item.automaticPharmacyBatch === true || item.cloudPharmacyCostAuthorityV1 === true ||
  ((Object.hasOwn(item, 'inventoryCostTotal') || Object.hasOwn(item, 'inventory_cost_total')) &&
    Array.isArray(item.batchesUsed) && item.batchesUsed.length > 0)
);

export const exactPhysicalNumber = (value) => (
  typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : Number.NaN
);
const hasCompletePharmacyBatchCost = (item, amount) => {
  const usages = item.batchesUsed;
  if (!Array.isArray(usages) || !usages.length) return false;
  let quantity = 0;
  let total = Money.init(0);
  for (const usage of usages) {
    const units = exactPhysicalNumber(usage.quantity);
    const cost = exactPhysicalNumber(usage.cost);
    if (!usage.batchId || !Number.isFinite(units) || units <= 0 || !Number.isFinite(cost) || cost < 0 ||
        (cost === 0 && usage.costSource !== 'far_cost_zero_confirmed')) return false;
    quantity += units;
    const movementCost = Money.multiply(cost, units);
    // The Cloud total is the exact sum of persisted movement totals; the
    // Local writer historically persists cent-rounded allocation totals.
    total = Money.add(total, item.cloudPharmacyCostAuthorityV1 === true ? movementCost : movementCost.round(2));
  }
  const sold = exactPhysicalNumber(item.quantity ?? item.qty);
  return Number.isFinite(sold) && sold > 0 && Math.abs(quantity - sold) <= 0.00001 &&
    Math.abs(Money.toNumber(total) - amount) < 0.00001;
};

export const getLineCostSnapshot = (item = {}) => {
  const hasCapturedTotal = Object.hasOwn(item, 'inventoryCostTotal') || Object.hasOwn(item, 'inventory_cost_total');
  const rawValue = hasCapturedTotal
    ? (Object.hasOwn(item, 'inventoryCostTotal') ? item.inventoryCostTotal : item.inventory_cost_total)
    : (item.cost ?? item.unitCost ?? item.unit_cost ?? item.cost_snapshot ?? item.costPrice ?? item.cost_price);
  const amount = normalizeFinancialNumber(rawValue, Number.NaN);
  const hasExplicitTotal = hasCapturedTotal && rawValue !== null && rawValue !== undefined && rawValue !== '';
  return {
    rawValue,
    amount,
    isTotal: hasCapturedTotal,
    isKnown: Number.isFinite(amount) && amount >= 0 && (
      amount > 0 || hasExplicitTotal || (!hasCapturedTotal && hasCapturedZeroCost(item))
    ) && (!isPharmacyBatchCostSnapshot(item) || (
      hasCapturedTotal ? hasCompletePharmacyBatchCost(item, amount) : amount > 0
    ))
  };
};

const isClosedSale = (sale = {}) => sale.status === SALE_STATUS.CLOSED || sale.status === 'completed';
const isCancelledSale = (sale = {}) => sale.status === SALE_STATUS.CANCELLED;

const getLineSubtotal = (item = {}) => {
  if (item.exactTotal !== undefined && item.exactTotal !== null) return Money.init(normalizeFinancialNumber(item.exactTotal));
  if (item.lineSubtotal !== undefined && item.lineSubtotal !== null) return Money.init(normalizeFinancialNumber(item.lineSubtotal));
  if (item.exact_total !== undefined && item.exact_total !== null) return Money.init(normalizeFinancialNumber(item.exact_total));
  if (item.line_subtotal !== undefined && item.line_subtotal !== null) return Money.init(normalizeFinancialNumber(item.line_subtotal));
  if (item.subtotal !== undefined && item.subtotal !== null) return Money.init(normalizeFinancialNumber(item.subtotal));
  return Money.multiply(
    normalizeFinancialNumber(item.price ?? item.unitPrice ?? item.unit_price ?? 0),
    normalizeFinancialNumber(item.quantity ?? item.qty ?? 0)
  );
};

const getLineDiscount = (item = {}) => {
  const discount = item.discount && typeof item.discount === 'object' ? item.discount.amount : item.discount;
  return Money.init(normalizeFinancialNumber(item.discountAmount ?? item.discount_amount ?? discount, 0));
};

export const getLineRevenue = (item = {}) => {
  if (item.lineTotal !== undefined && item.lineTotal !== null) return Money.init(normalizeFinancialNumber(item.lineTotal));
  if (item.line_total !== undefined && item.line_total !== null) return Money.init(normalizeFinancialNumber(item.line_total));
  if (item.total !== undefined && item.total !== null) return Money.init(normalizeFinancialNumber(item.total));

  const subtotal = getLineSubtotal(item);
  const discount = getLineDiscount(item);
  const net = Money.subtract(subtotal, discount);
  return net.lt(0) ? Money.init(0) : net;
};

const hasValue = (value) => value !== undefined && value !== null && value !== '';

const getExplicitDiscountAmount = (value) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return hasValue(value.amount) ? value.amount : undefined;
  }
  return hasValue(value) ? value : undefined;
};

const getSaleLevelDiscountSnapshot = (sale = {}) => {
  const explicitGlobalDiscount = [
    sale.saleDiscount?.amount,
    sale.sale_discount?.amount,
    sale.discount?.amount,
    sale.saleDiscountAmount,
    sale.sale_discount_amount,
    sale.metadata?.discount?.amount,
    sale.metadata?.saleDiscount?.amount,
    sale.metadata?.sale_discount?.amount
  ].find(hasValue);

  if (hasValue(explicitGlobalDiscount)) {
    const amount = normalizeFinancialNumber(explicitGlobalDiscount, Number.NaN);
    if (!Number.isFinite(amount) || amount < 0) return { known: false, amountCents: null };

    const totalDiscountRaw = sale.discountTotal ?? sale.discount_total;
    const lineDiscountRaw = [
      sale.lineDiscountTotal,
      sale.line_discount_total,
      sale.metadata?.lineDiscountTotal,
      sale.metadata?.line_discount_total
    ].find(hasValue);
    if (hasValue(totalDiscountRaw) && hasValue(lineDiscountRaw)) {
      const totalValue = normalizeFinancialNumber(totalDiscountRaw, Number.NaN);
      const lineValue = normalizeFinancialNumber(lineDiscountRaw, Number.NaN);
      if (!Number.isFinite(totalValue) || totalValue < 0 || !Number.isFinite(lineValue) || lineValue < 0) {
        return { known: false, amountCents: null };
      }
      const totalCents = Money.toCents(totalValue);
      const lineCents = Money.toCents(lineValue);
      if (totalCents !== Money.toCents(amount) + lineCents) return { known: false, amountCents: null };
    }
    return { known: true, amountCents: Money.toCents(amount) };
  }

  const totalDiscountRaw = sale.discountTotal ?? sale.discount_total ?? getExplicitDiscountAmount(sale.discount);
  // An absent discount field is not proof that a historical sale had no
  // sale-wide discount. Current writers persist discountTotal (including 0);
  // legacy records without that evidence stay unattributed.
  if (!hasValue(totalDiscountRaw)) return { known: false, amountCents: null };

  const totalDiscount = normalizeFinancialNumber(totalDiscountRaw, Number.NaN);
  if (!Number.isFinite(totalDiscount) || totalDiscount < 0) return { known: false, amountCents: null };
  const totalDiscountCents = Money.toCents(totalDiscount);
  if (totalDiscountCents === 0) return { known: true, amountCents: 0 };

  const explicitLineDiscountTotal = [
    sale.lineDiscountTotal,
    sale.line_discount_total,
    sale.metadata?.lineDiscountTotal,
    sale.metadata?.line_discount_total
  ].find(hasValue);
  let lineDiscountCents;

  if (hasValue(explicitLineDiscountTotal)) {
    const parsedLineDiscount = normalizeFinancialNumber(explicitLineDiscountTotal, Number.NaN);
    if (!Number.isFinite(parsedLineDiscount) || parsedLineDiscount < 0) return { known: false, amountCents: null };
    lineDiscountCents = Money.toCents(parsedLineDiscount);
  } else {
    const items = Array.isArray(sale.items) ? sale.items : [];
    let sum = 0;
    for (const item of items) {
      const explicitItemDiscount = [item.discountAmount, item.discount_amount]
        .find(hasValue) ?? getExplicitDiscountAmount(item.discount);
      if (hasValue(explicitItemDiscount)) {
        const parsed = normalizeFinancialNumber(explicitItemDiscount, Number.NaN);
        if (!Number.isFinite(parsed) || parsed < 0) return { known: false, amountCents: null };
        sum += Money.toCents(parsed);
        continue;
      }

      const hasRecordedPreDiscount = [item.exactTotal, item.lineSubtotal, item.line_subtotal, item.subtotal]
        .some(hasValue);
      const hasRecordedPostDiscount = hasValue(item.lineTotal) || hasValue(item.line_total);
      if (!hasRecordedPreDiscount || !hasRecordedPostDiscount) return { known: false, amountCents: null };

      const gross = Money.toCents(getLineSubtotal(item));
      const net = Money.toCents(getLineRevenue(item));
      if (net > gross) return { known: false, amountCents: null };
      sum += gross - net;
    }
    lineDiscountCents = sum;
  }

  const globalDiscountCents = totalDiscountCents - lineDiscountCents;
  return globalDiscountCents >= 0
    ? { known: true, amountCents: globalDiscountCents }
    : { known: false, amountCents: null };
};

/**
 * Attribute a recorded sale-wide discount to its sale-line snapshots for
 * product revenue and margin reports. The proportional allocation uses integer
 * cents and largest remainders; ties use the persisted line identity and then
 * the original item position. This is a reporting derivation, not a new price
 * authority or a change to the sale receipt.
 */
export const getSaleLineRevenueAllocations = (sale = {}) => {
  const items = Array.isArray(sale.items) ? sale.items : [];
  const baseCents = items.map((item) => Math.max(Money.toCents(getLineRevenue(item)), 0));
  const discount = getSaleLevelDiscountSnapshot(sale);

  if (!discount.known) {
    // A line's stored total may still be before a sale-wide discount. Do not
    // expose it through the attributed amounts channel when allocation cannot
    // be proven; consumers can preserve the sale-level total independently.
    return { amounts: items.map(() => null), status: 'unknown', unallocatedDiscountCents: null };
  }

  const discountCents = discount.amountCents;
  const totalBaseCents = baseCents.reduce((sum, cents) => sum + cents, 0);
  if (discountCents === 0) {
    return { amounts: baseCents.map((cents) => Money.fromCents(cents)), status: 'none', unallocatedDiscountCents: 0 };
  }
  if (totalBaseCents <= 0 || discountCents > totalBaseCents) {
    return { amounts: baseCents.map((cents) => Money.fromCents(cents)), status: 'unknown', unallocatedDiscountCents: discountCents };
  }

  const shares = baseCents.map((weight) => {
    const exactShare = new Big(discountCents).times(weight).div(totalBaseCents);
    const floorShare = Number(exactShare.round(0, Big.roundDown).toString());
    return { floor: floorShare, remainder: exactShare.minus(floorShare) };
  });
  let centsLeft = discountCents - shares.reduce((sum, share) => sum + share.floor, 0);
  const stableKey = (item, index) => String(
    item.saleItemId ?? item.sale_item_id ?? item.lineId ?? item.line_id ?? item.cartLineId ?? item.id ?? index
  );
  const remainderOrder = shares.map((share, index) => ({ ...share, index, key: stableKey(items[index] || {}, index) }))
    .sort((a, b) => b.remainder.cmp(a.remainder) || a.key.localeCompare(b.key) || a.index - b.index);

  for (const share of remainderOrder) {
    if (centsLeft <= 0) break;
    shares[share.index].floor += 1;
    centsLeft -= 1;
  }

  return {
    amounts: baseCents.map((cents, index) => Money.fromCents(cents - shares[index].floor)),
    status: 'allocated',
    unallocatedDiscountCents: 0
  };
};

/**
 * Shared evidence for sale-level profitability and line-level attribution.
 * Sale revenue and captured costs can establish global profit even when a
 * historical sale-wide discount cannot be allocated to individual lines.
 */
export const getSaleFinancialSnapshot = (sale = {}) => {
  const items = Array.isArray(sale.items) ? sale.items : [];
  const revenueAllocations = getSaleLineRevenueAllocations(sale);
  const recordedSaleTotal = hasValue(sale.total)
    ? normalizeFinancialNumber(sale.total, Number.NaN)
    : Number.NaN;
  const allocatedLineTotal = revenueAllocations.status === 'unknown'
    ? Number.NaN
    : revenueAllocations.amounts.reduce((sum, amount) => Money.toNumber(Money.add(sum, amount)), 0);
  const revenue = Number.isFinite(recordedSaleTotal) && recordedSaleTotal >= 0
    ? Money.toNumber(Money.init(recordedSaleTotal))
    : Number.isFinite(allocatedLineTotal) ? allocatedLineTotal : null;
  const lineCosts = items.map((item) => getLineCostSnapshot(item));
  const hasMissingCosts = lineCosts.some((cost) => !cost.isKnown);
  const allCostsKnown = items.length > 0 && !hasMissingCosts;
  const totalCost = allCostsKnown
    ? lineCosts.reduce((sum, cost, index) => {
      const quantity = normalizeFinancialNumber(items[index]?.quantity ?? items[index]?.qty ?? 0);
      const amount = cost.isTotal ? cost.amount : Money.toNumber(Money.multiply(cost.amount, quantity));
      return Money.toNumber(Money.add(sum, amount));
    }, 0)
    : null;

  return {
    revenue,
    revenueAllocations,
    allocationStatus: revenueAllocations.status,
    lineCosts,
    hasMissingCosts,
    hasUnknownSaleRevenue: revenue === null,
    allCostsKnown,
    totalCost,
    globalProfit: revenue !== null && allCostsKnown
      ? Money.toNumber(Money.subtract(revenue, totalCost))
      : null
  };
};

export const getFinancialQuality = (confirmedRevenue, unconfirmedRevenue) => {
  const confirmed = normalizeFinancialNumber(confirmedRevenue, 0);
  const unconfirmed = normalizeFinancialNumber(unconfirmedRevenue, 0);
  const revenueWithCostSignal = confirmed + unconfirmed;

  if (revenueWithCostSignal <= 0) {
    return {
      reportReliabilityPct: 100,
      missingCostRevenuePct: 0,
      qualityStatus: 'ok',
      hasMissingCosts: false,
      shouldWarn: false,
      shouldBlockProfitAnalysis: false
    };
  }

  const missingCostRevenuePct = (unconfirmed / revenueWithCostSignal) * 100;
  const reportReliabilityPct = 100 - missingCostRevenuePct;
  const shouldBlockProfitAnalysis =
    missingCostRevenuePct > FINANCIAL_QUALITY_THRESHOLDS.BLOCKING_MISSING_REVENUE_PCT;
  const shouldWarn =
    shouldBlockProfitAnalysis ||
    missingCostRevenuePct > FINANCIAL_QUALITY_THRESHOLDS.WARNING_MISSING_REVENUE_PCT;

  return {
    reportReliabilityPct,
    missingCostRevenuePct,
    qualityStatus: shouldBlockProfitAnalysis ? 'blocked' : shouldWarn ? 'warning' : 'ok',
    hasMissingCosts: unconfirmed > 0,
    shouldWarn,
    shouldBlockProfitAnalysis
  };
};

const getSaleDiscountSnapshot = (sale = {}) => {
  const rawDiscount = sale.discountTotal ?? sale.discount_total ?? getExplicitDiscountAmount(sale.discount);
  if (!hasValue(rawDiscount)) return { known: false, amount: null };
  const amount = normalizeFinancialNumber(rawDiscount, Number.NaN);
  return Number.isFinite(amount) && amount >= 0
    ? { known: true, amount }
    : { known: false, amount: null };
};

export const createFinancialSalesAccumulator = (_productCostMap = new Map()) => {
  const totals = {
    totalSales: 0,
    totalRevenue: Money.init(0),
    grossRevenue: Money.init(0),
    totalDiscounts: Money.init(0),
    totalCost: Money.init(0),
    grossProfit: Money.init(0),
    confirmedRevenue: Money.init(0),
    unconfirmedRevenue: Money.init(0),
    confirmedCost: Money.init(0),
    confirmedProfit: Money.init(0),
    unreliableProfitDueToMissingCosts: Money.init(0),
    itemsSold: Money.init(0),
    missingCostItems: Money.init(0),
    unknownRevenueAttributionSales: 0,
    unknownSaleRevenueSales: 0,
    unknownSaleDiscountSales: 0,
    incompletePharmacyCost: false
  };

  const add = (sales) => {
    (sales || []).forEach((sale = {}) => {
      if (!isClosedSale(sale) || isCancelledSale(sale)) return;

      totals.totalSales += 1;
      const items = Array.isArray(sale.items) ? sale.items : [];
      const saleGross = sale.subtotal !== undefined && sale.subtotal !== null
        ? Money.init(normalizeFinancialNumber(sale.subtotal))
        : items.reduce((sum, item) => Money.add(sum, getLineSubtotal(item)), Money.init(0));
      const financialSnapshot = getSaleFinancialSnapshot(sale);
      if (items.some((item, index) => isPharmacyBatchCostSnapshot(item) && !financialSnapshot.lineCosts[index]?.isKnown)) {
        totals.incompletePharmacyCost = true;
      }
      const saleNet = financialSnapshot.revenue === null ? null : Money.init(financialSnapshot.revenue);
      const discountSnapshot = getSaleDiscountSnapshot(sale);

      if (saleNet === null) {
        totals.unknownSaleRevenueSales += 1;
      } else {
        totals.totalRevenue = Money.add(totals.totalRevenue, saleNet);
      }
      totals.grossRevenue = Money.add(totals.grossRevenue, saleGross);
      if (discountSnapshot.known) {
        totals.totalDiscounts = Money.add(totals.totalDiscounts, discountSnapshot.amount);
      } else {
        totals.unknownSaleDiscountSales += 1;
      }

      const lineRevenueAllocations = financialSnapshot.revenueAllocations;
      if (lineRevenueAllocations.status === 'unknown') {
        totals.unknownRevenueAttributionSales += 1;
        if (financialSnapshot.allCostsKnown) {
          totals.confirmedCost = Money.add(totals.confirmedCost, financialSnapshot.totalCost);
          totals.totalCost = Money.add(totals.totalCost, financialSnapshot.totalCost);
          if (financialSnapshot.globalProfit !== null && saleNet !== null) {
            totals.confirmedRevenue = Money.add(totals.confirmedRevenue, saleNet);
            totals.confirmedProfit = Money.add(totals.confirmedProfit, financialSnapshot.globalProfit);
          }
        } else if (financialSnapshot.hasMissingCosts && saleNet !== null) {
          // With unknown allocation, the captured sale total is the only safe
          // revenue basis for a sale whose costs are incomplete. Count only
          // actually missing line costs as missingCostItems.
          totals.unconfirmedRevenue = Money.add(totals.unconfirmedRevenue, saleNet);
          totals.unreliableProfitDueToMissingCosts = Money.add(
            totals.unreliableProfitDueToMissingCosts,
            saleNet
          );
          items.forEach((item, index) => {
            const costSnapshot = financialSnapshot.lineCosts[index];
            const quantity = normalizeFinancialNumber(item.quantity ?? item.qty ?? 0);
            if (!costSnapshot?.isKnown) {
              totals.missingCostItems = Money.add(totals.missingCostItems, quantity);
            } else if (isPharmacyBatchCostSnapshot(item)) {
              // A verified pharmacy cost is independent of revenue allocation.
              // Keep the partial historical COGS without attributing revenue
              // or calculating profit for the incomplete sale.
              const lineCost = costSnapshot.isTotal
                ? Money.init(costSnapshot.amount)
                : Money.multiply(costSnapshot.amount, quantity);
              totals.confirmedCost = Money.add(totals.confirmedCost, lineCost);
              totals.totalCost = Money.add(totals.totalCost, lineCost);
            }
          });
        }
        items.forEach((item) => {
          totals.itemsSold = Money.add(
            totals.itemsSold,
            normalizeFinancialNumber(item.quantity ?? item.qty ?? 0)
          );
        });
        return;
      }
      items.forEach((item = {}, index) => {
        const qty = Money.init(normalizeFinancialNumber(item.quantity ?? item.qty ?? 0));
        const lineRevenue = lineRevenueAllocations.amounts[index] ?? getLineRevenue(item);
        const costSnapshot = getLineCostSnapshot(item);
        // Historical margin uses only the cost captured on the sale or its
        // inventory movement. The current catalog cannot fill an old gap.
        const unitCost = costSnapshot.amount;

        totals.itemsSold = Money.add(totals.itemsSold, qty);

        if (!costSnapshot.isKnown) {
          totals.unconfirmedRevenue = Money.add(totals.unconfirmedRevenue, lineRevenue);
          totals.unreliableProfitDueToMissingCosts = Money.add(
            totals.unreliableProfitDueToMissingCosts,
            lineRevenue
          );
          totals.missingCostItems = Money.add(totals.missingCostItems, qty);
          return;
        }

        const lineCost = costSnapshot.isTotal ? Money.init(unitCost) : Money.multiply(unitCost, qty);
        totals.confirmedRevenue = Money.add(totals.confirmedRevenue, lineRevenue);
        totals.confirmedCost = Money.add(totals.confirmedCost, lineCost);
        totals.confirmedProfit = Money.add(totals.confirmedProfit, Money.subtract(lineRevenue, lineCost));
        totals.totalCost = Money.add(totals.totalCost, lineCost);
      });
    });
  };
  const result = () => {
    const confirmedRevenue = Money.toNumber(totals.confirmedRevenue);
    const unconfirmedRevenue = Money.toNumber(totals.unconfirmedRevenue);
    const quality = getFinancialQuality(confirmedRevenue, unconfirmedRevenue);
    const totalRevenue = Money.toNumber(totals.totalRevenue);
    const totalCost = Money.toNumber(totals.totalCost);
    const confirmedMarginPct = totals.unknownSaleRevenueSales > 0
      ? null
      : confirmedRevenue > 0
      ? (Money.toNumber(totals.confirmedProfit) / confirmedRevenue) * 100
      : 0;

    return {
      totalSales: totals.totalSales,
      totalRevenue,
      grossRevenue: Money.toNumber(totals.grossRevenue),
      totalDiscounts: totals.unknownSaleDiscountSales > 0 ? null : Money.toNumber(totals.totalDiscounts),
      knownDiscountTotal: Money.toNumber(totals.totalDiscounts),
      unknownSaleDiscountSales: totals.unknownSaleDiscountSales,
      hasUnknownSaleDiscountEvidence: totals.unknownSaleDiscountSales > 0,
      totalCost,
      grossProfit: totals.unknownSaleRevenueSales > 0 || totals.incompletePharmacyCost
        ? null
        : Money.toNumber(Money.subtract(totalRevenue, totalCost)),
      confirmedRevenue,
      unconfirmedRevenue,
      confirmedCost: Money.toNumber(totals.confirmedCost),
      confirmedProfit: Money.toNumber(totals.confirmedProfit),
      unreliableProfitDueToMissingCosts: Money.toNumber(totals.unreliableProfitDueToMissingCosts),
      confirmedMarginPct,
      itemsSold: Number(totals.itemsSold.round(3).toString()),
      missingCostItems: Number(totals.missingCostItems.round(3).toString()),
      unknownRevenueAttributionSales: totals.unknownRevenueAttributionSales,
      hasUnknownRevenueAttribution: totals.unknownRevenueAttributionSales > 0,
      unknownSaleRevenueSales: totals.unknownSaleRevenueSales,
      hasUnknownSaleRevenue: totals.unknownSaleRevenueSales > 0,
      ...quality,
      ...(totals.incompletePharmacyCost ? { hasMissingCosts: true } : {})
    };
  };
  return { add, result };
};

export const summarizeFinancialSales = (sales = [], productCostMap = new Map()) => {
  const accumulator = createFinancialSalesAccumulator(productCostMap);
  accumulator.add(sales);
  return accumulator.result();
};

export default {
  FINANCIAL_QUALITY_THRESHOLDS,
  PAYMENT_METHODS,
  SALE_STATUS,
  getFinancialQuality,
  getLineCostSnapshot,
  getLineRevenue,
  getSaleFinancialSnapshot,
  getSaleLineRevenueAllocations,
  isMissingUnitCost,
  normalizeFinancialNumber,
  summarizeFinancialSales
};
