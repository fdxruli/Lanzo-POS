import { describe, expect, it } from 'vitest';
import { getAvailableAgentTools, runAgentTools } from '../agentToolRegistry';

const toolIdsFor = (businessTypes) => getAvailableAgentTools({
  agentType: 'financialAnalyst',
  businessTypes
}).map((tool) => tool.id);

describe('agentToolRegistry business type routing', () => {
  it('routes food service aliases to restaurant tools', () => {
    expect(toolIdsFor(['food_service'])).toContain('restaurant.upsellLeakage');
    expect(toolIdsFor(['dark-kitchen'])).toContain('restaurant.upsellLeakage');
  });

  it('routes verduleria/fruteria through food operations instead of falling back silently', () => {
    expect(toolIdsFor(['verduleria/fruteria'])).toContain('operations.wasteImpact');
    expect(toolIdsFor(['fruteria'])).toContain('operations.wasteImpact');
  });

  it('routes pharmacy aliases to pharmacy-compatible tools', () => {
    const pharmacyTools = toolIdsFor(['pharmacy']);
    expect(pharmacyTools).toContain('finance.salesPulse');
    expect(pharmacyTools).not.toContain('restaurant.upsellLeakage');
  });

  it('keeps tool execution errors in the complete local run result', async () => {
    const throwingPayload = new Proxy({}, {
      get() {
        throw new Error('synthetic tool failure');
      }
    });

    const toolRun = await runAgentTools({
      agentType: 'financialAnalyst',
      businessTypes: ['retail'],
      rawData: { sales: [], menu: [], customers: [], wasteLogs: [] },
      aggregatedPayload: throwingPayload
    });

    expect(toolRun.results[0].errorMetadata).toEqual({
      code: 'TOOL_EXECUTION_FAILED',
      message: 'synthetic tool failure'
    });
  });

  it('does not expose a zero total or profit when sale revenue evidence is incomplete', async () => {
    const toolRun = await runAgentTools({
      agentType: 'financialAnalyst',
      businessTypes: ['pharmacy'],
      rawData: { sales: [], menu: [], customers: [], wasteLogs: [] },
      aggregatedPayload: {
        salesStats: {
          totalRevenue: 0,
          totalTransactions: 1,
          avgTicket: 0,
          grossProfit: 0,
          hasUnknownSaleRevenue: true
        }
      }
    });
    const pulse = toolRun.results.find((result) => result.id === 'finance.salesPulse');

    expect(pulse).toMatchObject({
      severity: 'warning',
      metrics: {
        totalRevenue: null,
        knownRevenueWithRecordedTotal: 0,
        grossProfit: null,
        grossMarginPct: null,
        avgTicket: null,
        hasUnknownSaleRevenue: true
      }
    });
    expect(pulse.summary).toContain('Datos parciales');
  });
});
