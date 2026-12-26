import React from 'react';
import { createRoot } from 'react-dom/client';
import CloudFinalStatsGrid from '../../../src/components/dashboard/CloudFinalStatsGrid';
import '../../../src/index.css';
import '../../../src/styles/design-tokens.css';
import '../../../src/styles/buttons.css';
import '../../../src/styles/ui-card.css';

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get('theme') === 'dark' ? 'dark' : 'light';
const scenario = params.get('scenario') || 'active';
const range = { dateFrom: '2026-12-25T06:00:00.000Z', dateTo: '2026-12-26T06:00:00.000Z' };
const overview = { financial_coverage_version: 1, net_sales_total: 15,
  initial_collected_total: 12, later_collected_total: 0, originated_credit_total: 0,
  current_debt_scope: 'license', current_debt_total: 0, wallet_applied_total: 3,
  wallet_reporting_available: scenario !== 'none', profit_status: 'definitive', gross_profit_total: 5 };
if (scenario === 'zero') overview.wallet_applied_total = 0;
if (scenario === 'missing') delete overview.wallet_applied_total;
if (scenario === 'incomplete') overview.wallet_applied_total = null;
const report = { success: true, scope: 'mine', dateRange: { date_from: range.dateFrom, date_to: range.dateTo },
  source: { mode: 'cloud_final', final: true, stale: false }, overview };
createRoot(document.getElementById('root')).render(
  <main className="ui-page dashboard-page"><section className="ui-section dashboard-section dashboard-section--stats">
    <CloudFinalStatsGrid reportData={report} requestedRange={range} businessTimezone="America/Merida" />
  </section></main>
);
