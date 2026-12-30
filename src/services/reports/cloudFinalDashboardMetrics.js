import { getSaleInitialFinancialAmounts } from './salesHistoryExport';
import { Money } from '../../utils/moneyMath';

const FIELD_ALIASES = Object.freeze({
  netSales: ['net_sales_total', 'netSalesTotal'],
  cashPayments: ['cash_sales_total', 'cashSalesTotal'],
  cardPayments: ['card_sales_total', 'cardSalesTotal'],
  transferPayments: ['transfer_sales_total', 'transferSalesTotal'],
  creditPayments: ['credit_payments_total', 'creditPaymentsTotal'],
  initialCreditPayments: ['credit_initial_payments_total', 'creditInitialPaymentsTotal'],
  cancelledCount: ['cancelled_sales_count', 'cancelledSalesCount'],
  cashReversals: ['cash_reversal_total', 'cashReversalTotal'],
  creditReversals: ['credit_reversal_total', 'creditReversalTotal']
});

const readMetric = (record = {}, keys = []) => {
  for (const key of keys) {
    const raw = record?.[key];
    if (raw === null || raw === undefined || raw === '') continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return { has: true, value };
  }
  return { has: false, value: null };
};

const metricSet = (overview = {}) => Object.fromEntries(
  Object.entries(FIELD_ALIASES).map(([name, aliases]) => [name, readMetric(overview, aliases)])
);

const unavailable = (reason) => ({ value: null, status: 'unavailable', reason });
const complete = (value) => ({ value, status: 'complete', reason: null });
const incomplete = (reason) => ({ value: null, status: 'incomplete', reason });

const getRangeValue = (range, keys) => {
  for (const key of keys) {
    const value = range?.[key];
    if (value !== null && value !== undefined && value !== '') return String(value);
  }
  return null;
};

const sameDateRange = (overviewReport, historyReport) => {
  const overviewRange = overviewReport?.dateRange || overviewReport?.date_range || overviewReport?.raw?.date_range;
  const historyRange = historyReport?.dateRange || historyReport?.date_range || historyReport?.raw?.date_range;
  const overviewFrom = getRangeValue(overviewRange, ['date_from', 'start', 'from', 'dateFrom']);
  const overviewTo = getRangeValue(overviewRange, ['date_to', 'end', 'to', 'dateTo']);
  const historyFrom = getRangeValue(historyRange, ['date_from', 'start', 'from', 'dateFrom']);
  const historyTo = getRangeValue(historyRange, ['date_to', 'end', 'to', 'dateTo']);
  return Boolean(overviewFrom && overviewTo && historyFrom && historyTo
    && Date.parse(overviewFrom) === Date.parse(historyFrom)
    && Date.parse(overviewTo) === Date.parse(historyTo));
};

export const isCloudFinalSource = (source = {}) => (
  source.final === true
  || source.mode === 'cloud_final'
  || (source.mode === 'cache' && source.final === true)
);

const hasMatchingReportSource = (overviewSource, historySource) => (
  Boolean(overviewSource?.mode)
  && overviewSource.mode === historySource?.mode
  && typeof overviewSource.final === 'boolean'
  && typeof historySource?.final === 'boolean'
  && overviewSource.final === historySource?.final
  && typeof overviewSource.stale === 'boolean'
  && overviewSource.stale === historySource?.stale
);

const summarizeCreditFromCloudSales = ({
  reportData,
  historyReport,
  scope = 'mine',
  customerId = null,
  expectedContextKey = null
}) => {
  if (!historyReport || historyReport.success === false) return unavailable('cloud_sales_history_not_available');
  if (!isCloudFinalSource(reportData?.source) || !isCloudFinalSource(historyReport.source)) {
    return unavailable('cloud_sales_history_not_official');
  }
  if (reportData.source?.mode === 'cache' || historyReport.source?.mode === 'cache') {
    return incomplete('cloud_sales_history_cache_context_unverified');
  }
  if (!Array.isArray(historyReport.rows || historyReport.sales)) {
    return unavailable('cloud_sales_history_not_available');
  }
  const overviewScope = reportData.scope || reportData.raw?.scope || null;
  const historyScope = historyReport.scope || historyReport.raw?.scope || null;
  if (overviewScope !== scope || historyScope !== scope) {
    return incomplete('cloud_sales_history_scope_mismatch');
  }
  if (customerId || expectedContextKey) {
    const overviewContext = reportData?.statsRequestContext || {};
    const historyContext = historyReport?.statsRequestContext || {};
    const contextMatches = [overviewContext, historyContext].every((context) => (
      context.customerId === customerId
      && context.scope === scope
      && context.contextKey === expectedContextKey
      && context.cacheContextKey === expectedContextKey
      && context.dateFrom === (reportData?.statsRequestContext?.dateFrom || null)
      && context.dateTo === (reportData?.statsRequestContext?.dateTo || null)
    ));
    if (!contextMatches) return incomplete('cloud_sales_history_customer_context_mismatch');
  }
  if (!hasMatchingReportSource(reportData?.source, historyReport.source)) {
    return incomplete('cloud_sales_history_source_mismatch');
  }
  if (!sameDateRange(reportData, historyReport)) {
    return incomplete('cloud_sales_history_range_not_reconciled');
  }
  const historyOffset = Number(historyReport.offset ?? historyReport.page_offset ?? historyReport.raw?.offset ?? historyReport.raw?.page_offset);
  if (historyOffset !== 0 || historyReport.hasMore || historyReport.has_more) {
    return incomplete('cloud_sales_history_is_paged');
  }

  const overview = reportData?.overview || reportData?.summary || reportData || {};
  const netSales = readMetric(overview, FIELD_ALIASES.netSales);
  const netSalesCount = readMetric(overview, ['net_sales_count', 'netSalesCount']);
  const rows = historyReport.rows || historyReport.sales;
  if (!netSales.has || !netSalesCount.has) return unavailable('net_sales_not_in_report');
  const rawHistory = historyReport.raw || historyReport;
  const hasAuthoritativeTotalCount = rawHistory.totalCount !== undefined || rawHistory.total_count !== undefined;
  const hasAuthoritativeHasMore = rawHistory.hasMore !== undefined || rawHistory.has_more !== undefined;
  if (!hasAuthoritativeTotalCount && !hasAuthoritativeHasMore) {
    return incomplete('cloud_sales_history_pagination_not_confirmed');
  }
  const totalCount = Number(historyReport.totalCount ?? historyReport.total_count ?? historyReport.raw?.total_count ?? historyReport.raw?.totalCount);
  if (!Number.isFinite(totalCount) || rows.length !== totalCount) {
    return incomplete('cloud_sales_history_is_paged');
  }

  const activeSales = rows.filter((sale = {}) => (
    String(sale.status || '').toLowerCase() === 'closed'
    && !sale.cancelledAt
    && !sale.cancelled_at
  ));
  if (activeSales.length !== netSalesCount.value) return incomplete('cloud_sales_history_count_mismatch');

  let salesTotal = Money.init(0);
  let creditTotal = Money.init(0);
  for (const sale of activeSales) {
    const total = Number(sale.total);
    const { paidInitially: amountPaid, initialCredit } = getSaleInitialFinancialAmounts(sale);
    const creditEffectStatus = String(sale.creditEffectStatus || sale.credit_effect_status || '').toLowerCase();
    if (sale.source_mode !== 'cloud_committed'
      || !Number.isFinite(total) || total <= 0
      || !Number.isFinite(amountPaid) || amountPaid < 0 || amountPaid > total + 0.01) {
      return incomplete('cloud_sale_initial_payment_not_recorded');
    }
    if (creditEffectStatus === 'applied'
      ? initialCredit !== null && Math.abs(initialCredit - (total - amountPaid)) > 0.01
      : !['not_applied', 'not_required'].includes(creditEffectStatus) || Math.abs(total - amountPaid) > 0.01) {
      return incomplete('cloud_sale_credit_effect_not_confirmed');
    }

    salesTotal = Money.add(salesTotal, total);
    if (creditEffectStatus === 'applied') {
      creditTotal = Money.add(creditTotal, initialCredit ?? Math.max(total - amountPaid, 0));
    }
  }

  if (Math.abs(Money.toNumber(salesTotal) - netSales.value) > 0.01) {
    return incomplete('cloud_sales_history_total_mismatch');
  }
  return complete(Money.toNumber(creditTotal));
};

const hasCancellationSignals = (metrics) => {
  const count = metrics.cancelledCount;
  const cash = metrics.cashReversals;
  const credit = metrics.creditReversals;
  if (!count.has || !cash.has || !credit.has) return { known: false, cancelled: false };
  return {
    known: true,
    cancelled: count.value !== 0 || cash.value !== 0 || credit.value !== 0
  };
};

export const getCloudFinalDashboardMetrics = (
  reportData = null,
  { creditHistoryReport = null, scope = 'mine', customerId = null, expectedContextKey = null } = {}
) => {
  if (!reportData || reportData.success === false) {
    return {
      netSales: unavailable('cloud_report_not_successful'),
      collected: unavailable('cloud_report_not_successful'),
      creditGenerated: unavailable('cloud_report_not_successful'),
      pendingDebt: unavailable('cloud_report_not_successful'),
      missingFields: []
    };
  }

  if (!isCloudFinalSource(reportData.source)) {
    return {
      netSales: unavailable('cloud_report_not_official'),
      collected: unavailable('cloud_report_not_official'),
      creditGenerated: unavailable('cloud_report_not_official'),
      pendingDebt: unavailable('cloud_report_not_official'),
      missingFields: []
    };
  }

  const overview = reportData.overview || reportData.summary || reportData;
  const metrics = metricSet(overview);
  const cancellationSignals = hasCancellationSignals(metrics);
  const missingFields = Object.entries(metrics)
    .filter(([, metric]) => !metric.has)
    .map(([name]) => name);

  const netSales = metrics.netSales.has
    ? (metrics.netSales.value >= 0 ? complete(metrics.netSales.value) : incomplete('negative_net_sales_total'))
    : unavailable('net_sales_not_in_report');

  if (overview.financial_coverage_version === 1) {
    const initial = readMetric(overview, ['initial_collected_total']);
    const later = readMetric(overview, ['later_collected_total']);
    const credit = readMetric(overview, ['originated_credit_total']);
    const debt = readMetric(overview, ['current_debt_total']);
    const wallet = readMetric(overview, ['wallet_applied_total']);
    return {
      walletApplied: Object.hasOwn(overview, 'wallet_applied_total')
        ? (wallet.has && wallet.value >= 0 ? complete(wallet.value) : incomplete('wallet_not_reconciled'))
        : unavailable('wallet_not_in_report'),
      netSales,
      collected: initial.has && later.has
        ? complete(Money.toNumber(Money.add(initial.value, later.value)))
        : incomplete('cloud_collections_coverage_incomplete'),
      initialCollected: initial.has ? complete(initial.value) : incomplete('initial_tender_not_reconciled'),
      laterCollected: later.has ? complete(later.value) : incomplete('later_payment_coverage_incomplete'),
      creditGenerated: credit.has ? complete(credit.value) : incomplete('originated_credit_not_reconciled'),
      pendingDebt: debt.has && debt.value >= 0 && overview.current_debt_scope === 'license'
        && reportData.source.mode !== 'cache' && !reportData.source.stale
        ? complete(debt.value)
        : unavailable('cloud_balance_not_available_for_scope'),
      missingFields
    };
  }

  let collected = unavailable('payment_breakdown_not_in_report');
  const collectionInputs = [
    metrics.cashPayments,
    metrics.cardPayments,
    metrics.transferPayments,
    metrics.creditPayments,
    metrics.initialCreditPayments
  ];

  if (!cancellationSignals.known) {
    collected = unavailable('reversal_metrics_not_in_report');
  } else if (cancellationSignals.cancelled) {
    collected = incomplete('cancellation_or_reversal_requires_detail');
  } else if (collectionInputs.every((metric) => metric.has)) {
    const laterCreditPayments = metrics.creditPayments.value - metrics.initialCreditPayments.value;
    if (collectionInputs.some((metric) => metric.value < 0) || laterCreditPayments < -0.01) {
      collected = incomplete('credit_payment_totals_do_not_reconcile');
    } else {
      // Sale payment rows already contain the initial tender breakdown. The
      // ledger total includes that initial payment too, so only its remainder
      // is added here as later customer collections.
      collected = complete(
        metrics.cashPayments.value
        + metrics.cardPayments.value
        + metrics.transferPayments.value
        + Math.max(laterCreditPayments, 0)
      );
    }
  }

  let creditGenerated = unavailable('credit_breakdown_not_in_report');
  if (!cancellationSignals.known) {
    creditGenerated = unavailable('reversal_metrics_not_in_report');
  } else if (cancellationSignals.cancelled) {
    creditGenerated = incomplete('credit_cancellation_requires_detail');
  } else {
    // The aggregate credit_balance_created_total is grouped by ledger.created_at,
    // which can differ from sale.sold_at for an offline sale synced later. Use
    // immutable initial amount_paid from the sale history for sale-period credit.
    creditGenerated = summarizeCreditFromCloudSales({
      reportData,
      historyReport: creditHistoryReport,
      scope,
      customerId,
      expectedContextKey
    });
  }

  return {
    netSales,
    collected,
    creditGenerated,
    // `customer_debt_total` in the RPC is license-wide while Dashboard asks
    // for `scope: mine`; don't expose that wider aggregate as this user's debt.
    pendingDebt: unavailable('cloud_balance_not_available_for_scope'),
    missingFields
  };
};

export default getCloudFinalDashboardMetrics;
