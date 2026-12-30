import { describe, expect, it } from 'vitest';
import { getCloudFinalDashboardMetrics } from '../cloudFinalDashboardMetrics';

const cloudReport = (overrides = {}) => ({
  success: true,
  scope: 'mine',
  dateRange: {
    date_from: '2026-10-09T12:00:00.000Z',
    date_to: '2026-11-08T12:00:00.000Z'
  },
  source: { mode: 'cloud_final', final: true, stale: false },
  overview: {
    net_sales_total: 20,
    net_sales_count: 1,
    cash_sales_total: 0,
    card_sales_total: 0,
    transfer_sales_total: 0,
    credit_sales_total: 20,
    mixed_sales_total: 20,
    credit_payments_total: 0,
    credit_initial_payments_total: 0,
    credit_balance_created_total: 20,
    cancelled_sales_count: 0,
    cash_reversal_total: 0,
    credit_reversal_total: 0,
    ...overrides
  }
});

const historyReport = (sales = [], overrides = {}) => ({
  success: true,
  scope: 'mine',
  dateRange: {
    date_from: '2026-10-09T12:00:00.000Z',
    date_to: '2026-11-08T12:00:00.000Z'
  },
  source: { mode: 'cloud_final', final: true, stale: false },
  rows: sales,
  offset: 0,
  totalCount: sales.length,
  hasMore: false,
  ...overrides
});

const cloudSale = (overrides = {}) => ({
  id: 'sale-cloud-1',
  status: 'closed',
  source_mode: 'cloud_committed',
  total: '20.00',
  amount_paid: '0.00',
  credit_effect_status: 'applied',
  ...overrides
});

describe('getCloudFinalDashboardMetrics', () => {
  it('keeps wallet separate from money and distinguishes absent and incomplete evidence', () => {
    const overview = { financial_coverage_version: 1, net_sales_total: 15,
      initial_collected_total: 12, later_collected_total: 0, originated_credit_total: 0,
      current_debt_scope: 'license', current_debt_total: 0, wallet_applied_total: 3 };
    const result = getCloudFinalDashboardMetrics(cloudReport(overview));
    expect(result).toMatchObject({ collected: { status: 'complete', value: 12 },
      walletApplied: { status: 'complete', value: 3 }, creditGenerated: { status: 'complete', value: 0 },
      pendingDebt: { status: 'complete', value: 0 } });
    expect(getCloudFinalDashboardMetrics(cloudReport({ ...overview, wallet_applied_total: null })).walletApplied.status).toBe('incomplete');
    delete overview.wallet_applied_total;
    expect(getCloudFinalDashboardMetrics(cloudReport(overview)).walletApplied.status).toBe('unavailable');
  });

  it('uses authorized final coverage through cancellations and never conflates later payments with credit origin', () => {
    const report = cloudReport({
      net_sales_total: 280, cancelled_sales_count: 1, cash_reversal_total: -25,
      financial_coverage_version: 1, initial_collected_total: 160,
      originated_credit_total: 120, later_collected_total: 50,
      current_debt_scope: 'license', current_debt_total: 70
    });
    expect(getCloudFinalDashboardMetrics(report)).toMatchObject({
      netSales: { value: 280, status: 'complete' },
      collected: { value: 210, status: 'complete' },
      initialCollected: { value: 160, status: 'complete' },
      laterCollected: { value: 50, status: 'complete' },
      creditGenerated: { value: 120, status: 'complete' },
      pendingDebt: { value: 70, status: 'complete' }
    });
    expect(getCloudFinalDashboardMetrics({ ...report, source: { mode: 'cache', final: true, stale: true } })
      .pendingDebt.status).toBe('unavailable');
    expect(getCloudFinalDashboardMetrics({ ...report, overview: {
      ...report.overview, later_collected_total: null, current_debt_scope: null
    } })).toMatchObject({
      collected: { status: 'incomplete', value: null },
      creditGenerated: { status: 'complete', value: 120 },
      pendingDebt: { status: 'unavailable', value: null }
    });
  });

  it('does not treat a fully fiado sale or the credit payment category as collected cash', () => {
    const result = getCloudFinalDashboardMetrics(cloudReport(), {
      creditHistoryReport: historyReport([cloudSale()])
    });

    expect(result.netSales).toMatchObject({ value: 20, status: 'complete' });
    expect(result.collected).toMatchObject({ value: 0, status: 'complete' });
    expect(result.creditGenerated).toMatchObject({ value: 20, status: 'complete' });
    expect(result.pendingDebt.status).toBe('unavailable');
  });

  it('combines sale tenders with later ledger collections and subtracts the initial ledger payment once', () => {
    const result = getCloudFinalDashboardMetrics(cloudReport({
      net_sales_total: 30,
      cash_sales_total: 10,
      credit_sales_total: 20,
      mixed_sales_total: 30,
      credit_payments_total: 15,
      credit_initial_payments_total: 10,
      credit_balance_created_total: 20
    }), {
      creditHistoryReport: historyReport([cloudSale({
        total: '30.00', amount_paid: '10.00'
      })])
    });

    expect(result.collected).toMatchObject({ value: 15, status: 'complete' });
    expect(result.creditGenerated).toMatchObject({ value: 20, status: 'complete' });
  });

  it('counts a fully paid sale from tender rows and keeps credit at zero', () => {
    const result = getCloudFinalDashboardMetrics(cloudReport({
      net_sales_total: 50,
      cash_sales_total: 50,
      credit_sales_total: 0,
      mixed_sales_total: 0,
      credit_balance_created_total: 0
    }), {
      creditHistoryReport: historyReport([cloudSale({
        total: '50.00', amount_paid: '50.00', credit_effect_status: 'not_required'
      })])
    });

    expect(result.netSales.value).toBe(50);
    expect(result.collected).toMatchObject({ value: 50, status: 'complete' });
    expect(result.creditGenerated).toMatchObject({ value: 0, status: 'complete' });
  });

  it('reconciles a confirmed $50 cash sale and a separate $120 fiado sale', () => {
    const result = getCloudFinalDashboardMetrics(cloudReport({
      net_sales_total: 170,
      net_sales_count: 2,
      cash_sales_total: 50,
      credit_sales_total: 120,
      mixed_sales_total: 0,
      credit_payments_total: 0,
      credit_initial_payments_total: 0,
      credit_balance_created_total: 120
    }), {
      creditHistoryReport: historyReport([
        cloudSale({ id: 'sale-cash-50', total: '50.00', amount_paid: '50.00', credit_effect_status: 'not_required' }),
        cloudSale({ id: 'sale-credit-120', total: '120.00', amount_paid: '0.00', credit_effect_status: 'applied' })
      ])
    });

    expect(result.netSales).toMatchObject({ value: 170, status: 'complete' });
    expect(result.collected).toMatchObject({ value: 50, status: 'complete' });
    expect(result.creditGenerated).toMatchObject({ value: 120, status: 'complete' });
  });

  it('marks collections and credit incomplete when cancellations or reversals exist', () => {
    const result = getCloudFinalDashboardMetrics(cloudReport({
      cancelled_sales_count: 1,
      cash_reversal_total: 10
    }), { creditHistoryReport: historyReport([cloudSale()]) });

    expect(result.collected).toMatchObject({ value: null, status: 'incomplete' });
    expect(result.creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
  });

  it('does not turn explicit RPC failure or missing reconciliation fields into zero', () => {
    const failed = getCloudFinalDashboardMetrics({ success: false, overview: {} });
    expect(failed.netSales.status).toBe('unavailable');
    expect(failed.collected.status).toBe('unavailable');

    const missingReversalFields = getCloudFinalDashboardMetrics({
      success: true,
      source: { mode: 'cloud_final', final: true, stale: false },
      overview: { net_sales_total: 0 }
    });
    expect(missingReversalFields.netSales).toMatchObject({ value: 0, status: 'complete' });
    expect(missingReversalFields.collected.status).toBe('unavailable');
    expect(missingReversalFields.creditGenerated.status).toBe('unavailable');
  });

  it('does not label a local fallback as an official Cloud financial report', () => {
    const fallback = getCloudFinalDashboardMetrics({
      success: true,
      source: { mode: 'local', final: false },
      overview: {
        net_sales_total: 120,
        cash_sales_total: 120,
        cancelled_sales_count: 0,
        cash_reversal_total: 0,
        credit_reversal_total: 0
      }
    });

    expect(fallback.netSales.status).toBe('unavailable');
    expect(fallback.collected.status).toBe('unavailable');
    expect(fallback.creditGenerated.status).toBe('unavailable');
  });

  it('uses a separate mine history for financial credit while preserving an authorized license audit history', () => {
    const report = cloudReport();
    const creditHistoryReport = historyReport([cloudSale()]);
    const auditHistoryReport = historyReport([cloudSale({ id: 'other-device-sale' })], { scope: 'license' });

    expect(getCloudFinalDashboardMetrics(report).creditGenerated.status).toBe('unavailable');
    expect(getCloudFinalDashboardMetrics(report, { creditHistoryReport })).toMatchObject({
      creditGenerated: { value: 20, status: 'complete' }
    });
    expect(auditHistoryReport.scope).toBe('license');
    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: historyReport([cloudSale()], { hasMore: true })
    }).creditGenerated.status).toBe('incomplete');
    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: historyReport([cloudSale()], { scope: 'license' })
    }).creditGenerated.status).toBe('incomplete');
    expect(getCloudFinalDashboardMetrics({ ...report, scope: 'license' }, {
      creditHistoryReport
    }).creditGenerated.status).toBe('incomplete');
    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: historyReport([cloudSale()], { dateRange: {
        date_from: '2026-10-10T12:00:00.000Z', date_to: '2026-11-08T12:00:00.000Z'
      } })
    }).creditGenerated.status).toBe('incomplete');
    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: historyReport([cloudSale()], { offset: 50, hasMore: false })
    }).creditGenerated.status).toBe('incomplete');
    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: historyReport([cloudSale()], { totalCount: 2 })
    }).creditGenerated.status).toBe('incomplete');
    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: historyReport([cloudSale()], {
        source: { mode: 'cache', final: true, stale: true }
      })
    }).creditGenerated.status).toBe('incomplete');
    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: historyReport([cloudSale()], {
        source: { mode: 'cache', final: true, stale: false }
      })
    }).creditGenerated.status).toBe('incomplete');
    expect(getCloudFinalDashboardMetrics({
      ...report,
      source: { mode: 'cache', final: true, stale: true }
    }, {
      creditHistoryReport: historyReport([cloudSale()], {
        source: { mode: 'cache', final: true, stale: true }
      })
    }).creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: historyReport([cloudSale()], {
        source: { mode: 'local', final: false, stale: false }
      })
    }).creditGenerated.status).toBe('unavailable');
    expect(getCloudFinalDashboardMetrics({
      ...report,
      scope: undefined,
      raw: { scope: undefined }
    }, { creditHistoryReport }).creditGenerated.status).toBe('incomplete');
    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: historyReport([cloudSale()], { raw: {} })
    }).creditGenerated.status).toBe('incomplete');
  });

  it('rejects auxiliary credit from a different session even without a customer filter', () => {
    const contextKey = 'license-a:admin-a:session-a';
    const statsRequestContext = {
      customerId: null, scope: 'license', contextKey, cacheContextKey: contextKey,
      dateFrom: '2026-10-09T12:00:00.000Z', dateTo: '2026-11-08T12:00:00.000Z'
    };
    const report = { ...cloudReport(), scope: 'license', statsRequestContext };
    const creditHistoryReport = {
      ...historyReport([cloudSale()], { scope: 'license' }), statsRequestContext
    };
    const options = { scope: 'license', expectedContextKey: contextKey };
    expect(getCloudFinalDashboardMetrics(report, { ...options, creditHistoryReport }).creditGenerated)
      .toMatchObject({ value: 20, status: 'complete' });
    expect(getCloudFinalDashboardMetrics(report, { ...options, creditHistoryReport: {
      ...creditHistoryReport, statsRequestContext: { ...statsRequestContext, contextKey: 'other-session' }
    } }).creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
  });

  it('requires matching customer, actor context, scope, and date context for filtered credit', () => {
    const statsRequestContext = {
      customerId: 'customer-a',
      scope: 'mine',
      dateFrom: '2026-10-09T12:00:00.000Z',
      dateTo: '2026-11-08T12:00:00.000Z',
      contextKey: 'license-a:staff-a:session-a',
      cacheContextKey: 'license-a:staff-a:session-a'
    };
    const report = { ...cloudReport(), statsRequestContext };
    const creditHistoryReport = {
      ...historyReport([cloudSale()]),
      statsRequestContext: { ...statsRequestContext }
    };

    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport,
      customerId: 'customer-a',
      expectedContextKey: statsRequestContext.contextKey
    }).creditGenerated).toMatchObject({ value: 20, status: 'complete' });

    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: {
        ...creditHistoryReport,
        statsRequestContext: { ...statsRequestContext, customerId: 'customer-b' }
      },
      customerId: 'customer-a',
      expectedContextKey: statsRequestContext.contextKey
    }).creditGenerated).toMatchObject({ value: null, status: 'incomplete' });

    expect(getCloudFinalDashboardMetrics(report, {
      creditHistoryReport: {
        ...creditHistoryReport,
        statsRequestContext: { ...statsRequestContext, contextKey: 'license-a:staff-b:session-b' }
      },
      customerId: 'customer-a',
      expectedContextKey: statsRequestContext.contextKey
    }).creditGenerated).toMatchObject({ value: null, status: 'incomplete' });
  });
});
