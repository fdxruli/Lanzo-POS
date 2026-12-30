import { describe, expect, it } from 'vitest';
import {
  CLOUD_STATS_PERIODS, buildCloudStatsRange, buildPreviousCloudStatsRange,
  cloudReportMatchesRange, countBusinessCalendarDays, describeCloudStatsRange
} from '../dashboardPeriodRange';

describe('Períodos Dashboard Cloud', () => {
  const at = new Date(2026, 10, 8, 15, 30);

  it.each([['today', 8, 10], ['last7', 2, 10], ['last15', 25, 9], ['thisMonth', 1, 10]])('calcula %s por días completos locales', (key, day, month) => {
    const { dateFrom, dateTo } = buildCloudStatsRange(key, at);
    const start = new Date(dateFrom);
    const end = new Date(dateTo);
    expect(start.getDate()).toBe(day);
    expect(start.getMonth()).toBe(month);
    expect(start.getHours()).toBe(0);
    expect(end.getDate()).toBe(9);
    expect(end.getMonth()).toBe(10);
    expect(end.getHours()).toBe(0);
    expect(end.getMinutes()).toBe(0);
  });

  it('rechaza el rango diferente o ausente, nunca sustituye 30 días por Hoy', () => {
    const requested = buildCloudStatsRange('today', at);
    expect(cloudReportMatchesRange({ date_range: { date_from: requested.dateFrom, date_to: requested.dateTo } }, requested)).toBe(true);
    expect(cloudReportMatchesRange({ dateRange: { date_from: new Date(2026, 9, 1).toISOString(), date_to: requested.dateTo } }, requested)).toBe(false);
    expect(cloudReportMatchesRange({ success: true }, requested)).toBe(false);
    expect(describeCloudStatsRange(requested)).toContain('08/11/2026');
  });

  it('no presenta Total histórico en Cloud sin respaldo del RPC', () => {
    expect(CLOUD_STATS_PERIODS.map(({ key }) => key)).toEqual(['today', 'last7', 'last15', 'thisMonth']);
    expect(() => buildCloudStatsRange('all', at)).toThrow('DASHBOARD_PERIOD_UNSUPPORTED');
  });

  it('uses the configured business timezone for report day boundaries', () => {
    const now = new Date('2026-11-18T15:00:00.000Z');
    expect(buildCloudStatsRange('today', now, 'America/Merida')).toEqual({
      dateFrom: '2026-11-18T06:00:00.000Z',
      dateTo: '2026-11-19T06:00:00.000Z'
    });
    expect(buildCloudStatsRange('today', now, 'UTC')).toEqual({
      dateFrom: '2026-11-18T00:00:00.000Z',
      dateTo: '2026-11-19T00:00:00.000Z'
    });
    expect(buildCloudStatsRange('today', now, 'America/Tijuana')).toEqual({
      dateFrom: '2026-11-18T08:00:00.000Z',
      dateTo: '2026-11-19T08:00:00.000Z'
    });
  });

  it('keeps business calendar days correct through a DST boundary', () => {
    const requested = buildCloudStatsRange('today', new Date('2026-03-08T12:00:00.000Z'), 'America/New_York');
    expect(requested).toEqual({ dateFrom: '2026-03-08T05:00:00.000Z', dateTo: '2026-03-09T04:00:00.000Z' });
  });

  it('builds an equal prior period using the business calendar across daylight saving time', () => {
    const current = buildCloudStatsRange('last7', new Date('2026-03-09T12:00:00.000Z'), 'America/New_York');
    expect(countBusinessCalendarDays(current, 'America/New_York')).toBe(7);
    expect(current).toEqual({ dateFrom: '2026-03-03T05:00:00.000Z', dateTo: '2026-03-10T04:00:00.000Z' });
    expect(buildPreviousCloudStatsRange(current, 'America/New_York')).toEqual({
      dateFrom: '2026-02-24T05:00:00.000Z',
      dateTo: '2026-03-03T05:00:00.000Z'
    });
  });

  it('returns no comparison range for an invalid current period', () => {
    expect(buildPreviousCloudStatsRange(null, 'UTC')).toBeNull();
    expect(buildPreviousCloudStatsRange({ dateFrom: '2026-12-02', dateTo: '2026-12-02' }, 'UTC')).toBeNull();
  });
});
