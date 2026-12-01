import { beforeEach, describe, expect, it, vi } from 'vitest';

const memory = vi.hoisted(() => ({ days: new Map() }));

vi.mock('../../database', () => {
  const dailyTable = {
    get: async (id) => memory.days.get(id) || null,
    add: async (value) => { memory.days.set(value.id, structuredClone(value)); },
    where: (field) => ({
      equals: (id) => ({
        modify: async (modifier) => {
          if (field !== 'id') throw new Error('UNEXPECTED_INDEX');
          const current = memory.days.get(id);
          if (!current) return;
          const next = structuredClone(current);
          modifier(next);
          memory.days.set(id, next);
        }
      })
    })
  };
  const db = {
    table: () => dailyTable,
    transaction: async (_mode, _tables, callback) => callback()
  };
  return {
    initDB: async () => db,
    STORES: { DAILY_STATS: 'daily_stats' },
    loadData: vi.fn()
  };
});

import { buildDailyStatsFromSales } from '../../sales/financialStats';
import { updateDailyStats } from '../../sales/statsService';

describe('incremental daily stats use the rebuild profitability contract', () => {
  beforeEach(() => memory.days.clear());

  it('matches reconstruction for known, missing and unattributed historical lines', async () => {
    const sales = [
      {
        id: 'daily-known', status: 'closed', timestamp: '2026-03-12T12:00:00.000Z',
        total: 90, discountTotal: 10,
        items: [
          { id: 'a', quantity: 1, lineTotal: 60, cost: 30 },
          { id: 'b', quantity: 1, lineTotal: 40, cost: 10 }
        ]
      },
      {
        id: 'daily-missing-cost', status: 'closed', timestamp: '2026-03-12T13:00:00.000Z',
        total: 20, discountTotal: 0,
        items: [{ id: 'c', quantity: 1, lineTotal: 20, cost: null }]
      }
    ];

    for (const sale of sales) await updateDailyStats(sale);
    const incremental = memory.days.get('2026-03-12');
    const [rebuilt] = buildDailyStatsFromSales(sales);

    expect(incremental).toEqual(rebuilt);
    expect(incremental).toMatchObject({
      revenue: 110,
      profit: 50,
      validRevenue: 90,
      unconfirmedRevenue: 20,
      hasUnknownRevenueAttribution: true,
      unknownRevenueAttributionSales: 1,
      hasMissingCosts: true
    });
  });
});
