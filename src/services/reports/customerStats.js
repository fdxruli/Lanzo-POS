import { getSaleFinancialSnapshot } from '../sales/financialPolicy';
import { Money } from '../../utils/moneyMath';
import { isClosedCommercialSale } from './reportSaleEligibility';
import Big from 'big.js';

const customerIdOf = (record = {}) => {
  const value = record.id ?? record.customerId ?? record.customer_id;
  if (value === undefined || value === null) return '';
  return String(value).trim();
};

const saleCustomerIdOf = (sale = {}) => {
  const value = sale.customerId ?? sale.customer_id;
  if (value === undefined || value === null) return '';
  return String(value).trim();
};

const customerNameOf = (record = {}) => String(
  record.name ?? record.customerName ?? record.customer_name ?? ''
).trim();

const isWalkInCustomer = (id, name) => (
  id.toLowerCase() === 'general'
  || ['cliente general', 'publico general', 'público general'].includes(String(name || '').trim().toLocaleLowerCase('es-MX'))
);

const resolveCustomer = (sale, customerIndex) => {
  const id = saleCustomerIdOf(sale);
  if (!id) return {
    id,
    name: customerNameOf({ customerName: sale.customerName ?? sale.customer_name }),
    isAmbiguous: false
  };
  if (id.toLowerCase() === 'general') return { id, name: '', isAmbiguous: false };

  const directoryMatches = customerIndex.get(id) || [];
  if (directoryMatches.length > 1) return { id, name: '', isAmbiguous: true };

  if (directoryMatches.length === 1) {
    return { id, name: customerNameOf(directoryMatches[0]), isAmbiguous: false };
  }

  // The historical name is a sale snapshot. It keeps local analytics usable
  // when the current device no longer has that customer's directory row.
  return {
    id,
    name: customerNameOf({ customerName: sale.customerName ?? sale.customer_name }),
    isAmbiguous: false
  };
};

export const aggregateCustomerPurchaseStats = (sales = [], customers = []) => {
  const customerIndex = new Map();
  (Array.isArray(customers) ? customers : []).forEach((customer) => {
    const id = customerIdOf(customer);
    if (!id) return;
    const matches = customerIndex.get(id) || [];
    matches.push(customer);
    customerIndex.set(id, matches);
  });

  const totals = new Map();
  const coverage = {
    unknownAmountSales: 0,
    missingCustomerIdentitySales: 0,
    ambiguousCustomerSales: 0
  };

  (Array.isArray(sales) ? sales : []).forEach((sale = {}) => {
    if (!isClosedCommercialSale(sale)) return;

    const customer = resolveCustomer(sale, customerIndex);
    if (isWalkInCustomer(customer.id, customer.name)) return;
    if (!customer.id) {
      coverage.missingCustomerIdentitySales += 1;
      return;
    }
    if (customer.id.toLowerCase() === 'general' || isWalkInCustomer(customer.id, customer.name)) return;
    if (customer.isAmbiguous || !customer.name) {
      coverage.ambiguousCustomerSales += 1;
      return;
    }

    const existing = totals.get(customer.id) || {
      customerId: customer.id,
      name: customer.name,
      totalSpentCents: '0',
      orders: 0,
      knownAmountOrders: 0,
      unknownAmountOrders: 0
    };
    existing.orders += 1;

    const financialSnapshot = getSaleFinancialSnapshot(sale);
    if (financialSnapshot.revenue === null) {
      existing.unknownAmountOrders += 1;
      coverage.unknownAmountSales += 1;
      totals.set(customer.id, existing);
      return;
    }

    existing.totalSpentCents = new Big(existing.totalSpentCents)
      .plus(Money.toCents(financialSnapshot.revenue))
      .toFixed(0);
    existing.knownAmountOrders += 1;
    totals.set(customer.id, existing);
  });

  const rows = Array.from(totals.values())
    // A customer with no credited amount is not assigned an invented zero or
    // inserted into the amount ordering. The coverage status still exposes it.
    .filter((customer) => customer.knownAmountOrders > 0)
    .map((customer) => ({
      ...customer,
      totalSpent: Money.toNumber(Money.fromCents(customer.totalSpentCents)),
      hasPartialAmount: customer.unknownAmountOrders > 0
    }))
    .sort((left, right) => new Big(right.totalSpentCents).cmp(left.totalSpentCents)
      || left.customerId.localeCompare(right.customerId));

  return {
    rows,
    coverage: {
      ...coverage,
      complete: coverage.unknownAmountSales === 0
        && coverage.missingCustomerIdentitySales === 0
        && coverage.ambiguousCustomerSales === 0
    }
  };
};
