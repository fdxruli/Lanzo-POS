import Big from 'big.js';
import { exactPhysicalNumber, getSaleFinancialSnapshot } from '../sales/financialPolicy';
import { Money } from '../../utils/moneyMath';
import { isClosedCommercialSale } from './reportSaleEligibility';

const textId = (value) => value === undefined || value === null || String(value).trim() === ''
  ? ''
  : String(value).trim();

const productIdentity = (item = {}) => {
  const productId = textId(item.parentId ?? item.parent_id ?? item.productId ?? item.product_id ?? item.id);
  if (!productId) return null;
  const variantId = textId(item.variantId ?? item.variant_id);
  return variantId ? `${productId}::variant:${variantId}` : productId;
};

const addQuantity = (product, field, amount) => {
  const exactField = `${field}Exact`;
  const current = new Big(product[exactField] ?? product[field] ?? 0);
  const total = current.plus(String(amount));
  product[exactField] = total.toString();
  product[field] = Number(total.toString());
};

const addCents = (product, field, cents) => {
  const centsField = `${field}Cents`;
  product[centsField] = (product[centsField] || 0) + cents;
  product[field] = Money.toNumber(Money.fromCents(product[centsField]));
};

const createProductRow = (id, item = {}) => ({
  id,
  name: String(item.name ?? item.productName ?? item.product_name ?? '').trim() || 'Producto sin nombre',
  image: item.image ?? item.imageUrl ?? item.image_url ?? null,
  quantity: null,
  quantityExact: '0',
  revenue: 0,
  revenueCents: 0,
  confirmedRevenue: 0,
  confirmedRevenueCents: 0,
  confirmedProfit: 0,
  confirmedProfitCents: 0,
  missingRevenue: 0,
  missingRevenueCents: 0,
  missingCostItems: 0,
  missingCostItemsExact: '0',
  unattributedLines: 0,
  hasUnknownRevenueAttribution: false,
  hasUnknownQuantity: false,
  hasMissingName: !String(item.name ?? item.productName ?? item.product_name ?? '').trim()
});

const incrementCoverage = (coverage, key) => {
  if (coverage) coverage[key] += 1;
};

// Shared by the dashboard and Lanzó Bot; all reporting money rules remain in
// financialPolicy and moneyMath. This accepts already queried sale snapshots.
export const accumulateProductStats = (sales = [], productMap = new Map(), coverage = null) => {
  (Array.isArray(sales) ? sales : []).forEach((sale = {}) => {
    if (!isClosedCommercialSale(sale)) return;
    incrementCoverage(coverage, 'commercialSales');

    const items = Array.isArray(sale.items) ? sale.items : [];
    if (items.length === 0) {
      incrementCoverage(coverage, 'salesWithoutItems');
      return;
    }

    const { revenue, revenueAllocations, lineCosts } = getSaleFinancialSnapshot(sale);
    const allocationKnown = revenue !== null && revenueAllocations.status !== 'unknown'
      && revenueAllocations.amounts.length === items.length
      && revenueAllocations.amounts.reduce((sum, amount) => sum.plus(Money.toCents(amount)), new Big(0))
        .eq(Money.toCents(revenue));
    if (!allocationKnown) incrementCoverage(coverage, 'unknownRevenueSales');

    items.forEach((item = {}, index) => {
      const id = productIdentity(item);
      if (!id) {
        incrementCoverage(coverage, 'unidentifiedProductLines');
        return;
      }

      const quantityRaw = item.quantity ?? item.qty;
      const quantity = exactPhysicalNumber(quantityRaw);
      const quantityKnown = Number.isFinite(quantity) && quantity > 0
        && (typeof quantityRaw === 'number' || /^(?:\d+\.?\d*|\.\d+)$/.test(quantityRaw.trim()));
      if (!quantityKnown) incrementCoverage(coverage, 'unknownQuantityLines');

      const itemName = String(item.name ?? item.productName ?? item.product_name ?? '').trim();
      if (!itemName) incrementCoverage(coverage, 'missingProductNameLines');

      const lineRevenue = allocationKnown ? revenueAllocations.amounts[index] : null;
      const lineRevenueCents = lineRevenue === null ? null : Money.toCents(lineRevenue);
      const costSnapshot = lineCosts[index];
      const costKnown = costSnapshot.isKnown && (costSnapshot.isTotal || quantityKnown);
      const existing = productMap.get(id) || createProductRow(id, item);

      if (!quantityKnown) existing.hasUnknownQuantity = true;
      if (existing.hasUnknownQuantity) existing.quantity = null;
      else addQuantity(existing, 'quantity', String(quantityRaw).trim());
      if (!existing.name || existing.name === 'Producto sin nombre') {
        if (itemName) existing.name = itemName;
      }
      if (!itemName) existing.hasMissingName = true;
      if (!existing.image && (item.image || item.imageUrl || item.image_url)) {
        existing.image = item.image ?? item.imageUrl ?? item.image_url;
      }

      if (!allocationKnown) {
        existing.unattributedLines += 1;
        existing.hasUnknownRevenueAttribution = true;
        existing.revenue = null;
        existing.confirmedRevenue = null;
        existing.confirmedProfit = null;
        existing.missingRevenue = null;
        if (!costKnown) addQuantity(existing, 'missingCostItems', quantityKnown ? quantity : 1);
        productMap.set(id, existing);
        return;
      }

      if (existing.hasUnknownRevenueAttribution) {
        if (!costKnown) addQuantity(existing, 'missingCostItems', quantityKnown ? quantity : 1);
        productMap.set(id, existing);
        return;
      }

      addCents(existing, 'revenue', lineRevenueCents);
      if (!costKnown) {
        addCents(existing, 'missingRevenue', lineRevenueCents);
        addQuantity(existing, 'missingCostItems', quantityKnown ? quantity : 1);
      } else {
        addCents(existing, 'confirmedRevenue', lineRevenueCents);
        const lineCost = costSnapshot.isTotal
          ? Money.toCents(costSnapshot.amount)
          : Money.toCents(Money.multiply(costSnapshot.amount, quantity));
        addCents(existing, 'confirmedProfit', lineRevenueCents - lineCost);
      }

      productMap.set(id, existing);
    });
  });

  return productMap;
};

export const aggregateProductStatsWithCoverage = (sales = []) => {
  const productMap = new Map();
  const coverage = {
    commercialSales: 0,
    salesWithoutItems: 0,
    unknownRevenueSales: 0,
    unidentifiedProductLines: 0,
    unknownQuantityLines: 0,
    missingProductNameLines: 0
  };
  accumulateProductStats(sales, productMap, coverage);

  const products = Array.from(productMap.values()).map((product) => ({
    ...product,
    revenueAttributionStatus: product.hasUnknownRevenueAttribution ? 'incomplete' : 'complete',
    marginPct: product.confirmedRevenue > 0 && !product.hasUnknownRevenueAttribution
      ? (product.confirmedProfit / product.confirmedRevenue) * 100
      : null
  }));

  return {
    products,
    coverage: {
      ...coverage,
      completeForRevenue: coverage.salesWithoutItems === 0
        && coverage.unknownRevenueSales === 0
        && coverage.unidentifiedProductLines === 0
        && coverage.missingProductNameLines === 0,
      completeForQuantity: coverage.salesWithoutItems === 0
        && coverage.unidentifiedProductLines === 0
        && coverage.unknownQuantityLines === 0
        && coverage.missingProductNameLines === 0
    }
  };
};

export const aggregateProductStats = (sales = []) => aggregateProductStatsWithCoverage(sales).products;
