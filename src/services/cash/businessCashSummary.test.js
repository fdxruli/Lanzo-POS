import { describe, expect, it } from 'vitest';
import {
  buildBusinessCashSummary,
  canShowBusinessCashSummary,
  getCashSessionAge,
  getCashSessionStationLabel,
  getUniqueOpenBusinessCashSessions
} from './businessCashSummary';

const session = (id, expected, overrides = {}) => ({
  id,
  status: 'open',
  opening_amount: '0',
  cash_sales_total: '0',
  customer_payments_total: '0',
  cash_entries_total: '0',
  cash_exits_total: '0',
  expected_cash_total: String(expected ?? 0),
  opened_at: '2026-08-10T12:00:00.000Z',
  ...overrides
});

describe('buildBusinessCashSummary', () => {
  it('uses one admin session as both business and current cash', () => {
    const current = session('admin-a', 75);
    expect(buildBusinessCashSummary([current], current)).toMatchObject({ openCount: 1, expectedCashTotal: '75', currentActorTotal: '75', otherAdminTotal: '0', staffTotal: '0' });
  });

  it('does not double count the current session included by admin_open_sessions', () => {
    const current = session('admin-current', 75);
    expect(buildBusinessCashSummary([session('admin-old', 1196), current], current)).toMatchObject({ openCount: 2, expectedCashTotal: '1271', currentActorTotal: '75', otherAdminTotal: '1196' });
  });

  it('separates multiple admins and staff using canonical expected cash totals', () => {
    const current = session('admin-current', 75);
    const summary = buildBusinessCashSummary([
      session('admin-old', 1196), current,
      session('staff-1', 81, { device_role: 'staff', staff_user_id: 'staff-1' }),
      session('staff-2', 0, { actor_key: 'staff:staff-2' })
    ], current);
    expect(summary).toMatchObject({ openCount: 4, expectedCashTotal: '1352', currentActorTotal: '75', otherAdminTotal: '1196', staffTotal: '81' });
  });

  it('keeps the business summary available when the admin has no current session', () => {
    const summary = buildBusinessCashSummary([
      session('admin-old', 1196),
      session('staff-1', 81, { device_role: 'staff', staff_user_id: 'staff-1' })
    ], null);
    expect(summary).toMatchObject({ openCount: 2, expectedCashTotal: '1277', currentActorTotal: '0', otherAdminTotal: '1196', staffTotal: '81' });
  });

  it('excludes closed, cancelled and deleted sessions and never returns NaN', () => {
    const summary = buildBusinessCashSummary([
      session('open', 0, { expected_cash_total: null }),
      session('closed', 100, { status: 'closed' }),
      session('cancelled', 100, { status: 'cancelled' }),
      session('deleted', 100, { deleted_at: '2026-08-10T12:00:00.000Z' })
    ]);
    expect(summary).toMatchObject({
      openCount: 1,
      expectedCashTotal: null,
      expectedCashStatus: 'unavailable',
      expectedCashUnavailableCount: 1
    });
  });

  it('keeps a real Cloud zero confirmed and refuses a contradictory alias', () => {
    expect(buildBusinessCashSummary([session('zero', 0)])).toMatchObject({
      expectedCashTotal: '0', expectedCashStatus: 'confirmed'
    });
    expect(buildBusinessCashSummary([session('conflict', 7, { total_teorico_cloud: '0' })])).toMatchObject({
      expectedCashTotal: null,
      expectedCashStatus: 'conflicting',
      expectedCashConflictCount: 1
    });
  });
});

describe('getUniqueOpenBusinessCashSessions', () => {
  it('uses the higher server version for duplicates of one session', () => {
    const original = { id: 'cash-a', status: 'open', expected_cash_total: '125.50', server_version: 4 };
    const duplicate = { id: 'cash-a', status: 'open', expected_cash_total: '150.25', server_version: 5 };
    const current = { id: 'cash-b', status: 'open', expected_cash_total: 'dato-invalido' };
    const sessions = getUniqueOpenBusinessCashSessions([
      duplicate,
      original,
      current,
      { id: 'cash-closed', status: 'closed', expected_cash_total: 'dato-invalido' }
    ], current);

    expect(sessions).toEqual([duplicate, current]);
  });

  it('marks same-session snapshots conflicting when their versions cannot establish recency', () => {
    const sessions = getUniqueOpenBusinessCashSessions([
      { id: 'cash-a', status: 'open', expected_cash_total: '7' },
      { id: 'cash-a', status: 'open', expected_cash_total: '0' }
    ]);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      expected_cash_total: null,
      total_teorico_cloud: null,
      expectedCashStatus: 'conflicting'
    });
  });
});

describe('getCashSessionStationLabel', () => {
  it('uses a safe server-provided name and never falls back to technical identity', () => {
    expect(getCashSessionStationLabel({
      device_name: 'Caja mostrador',
      cash_station_id: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000',
      actor_key: 'admin:secret'
    })).toBe('Caja mostrador');

    expect(getCashSessionStationLabel({
      cash_station_id: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000',
      deviceFingerprint: 'fp-secret',
      actorKey: 'admin:secret'
    })).toBe('Estación identificada · sin nombre personalizado');
    expect(getCashSessionStationLabel({ deviceFingerprint: 'fp-secret', actorKey: 'admin:secret' }))
      .toBe('Estación no verificada');
  });

  it('normalizes opening-device aliases, including metadata, into one visible label', () => {
    expect(getCashSessionStationLabel({ opened_by_device_name: 'Caja principal' })).toBe('Caja principal');
    expect(getCashSessionStationLabel({ deviceName: 'Terminal secundaria' })).toBe('Terminal secundaria');
    expect(getCashSessionStationLabel({ openingDeviceName: 'Caja de respaldo' })).toBe('Caja de respaldo');
    expect(getCashSessionStationLabel({ metadata: { opening_device_name: 'Caja metadata' } })).toBe('Caja metadata');
  });
});

describe('getCashSessionAge', () => {
  const now = Date.parse('2026-08-14T12:00:00.000Z');
  it.each([
    ['2026-08-14T02:00:00.000Z', 'normal'],
    ['2026-08-14T00:00:00.000Z', 'warning'],
    ['2026-08-13T12:00:00.000Z', 'important'],
    ['2026-08-11T12:00:00.000Z', 'review'],
    ['2026-08-14T13:00:00.000Z', 'unknown'],
    ['not-a-date', 'unknown']
  ])('classifies an opened session as %s', (openedAt, level) => {
    expect(getCashSessionAge(openedAt, now).level).toBe(level);
  });

  it.each([
    [11 * 60 + 59, 'normal', null],
    [12 * 60, 'warning', 'Turno abierto desde hace más de 12 horas'],
    [23 * 60 + 59, 'warning', 'Turno abierto desde hace más de 12 horas'],
    [24 * 60, 'important', 'Turno abierto desde hace más de 24 horas'],
    [71 * 60 + 59, 'important', 'Turno abierto desde hace más de 24 horas'],
    [72 * 60, 'review', 'Turno abierto desde hace 3 días o más']
  ])('keeps the %s minute threshold at %s and returns age-only copy', (minutes, level, message) => {
    const age = getCashSessionAge(new Date(now - minutes * 60_000).toISOString(), now);
    expect(age.level).toBe(level);
    if (message) expect(age.message).toBe(message);
  });

  it.each([
    [new Date(now - 30_000).toISOString(), 'Recién abierta'],
    [new Date(now - 5 * 60_000).toISOString(), 'Abierta hace 5 min'],
    [new Date(now - 45 * 60_000).toISOString(), 'Abierta hace 45 min'],
    [new Date(now - 60 * 60_000).toISOString(), 'Abierta hace 1 h'],
    [new Date(now - 48 * 60 * 60_000).toISOString(), 'Abierta hace 2 días']
  ])('shows an accurate duration for %s', (openedAt, label) => {
    expect(getCashSessionAge(openedAt, now).label).toBe(label);
  });

  it('distinguishes missing, invalid, and future opening timestamps', () => {
    expect(getCashSessionAge(null, now).label).toBe('Fecha de apertura no disponible');
    expect(getCashSessionAge('not-a-date', now).label).toBe('Fecha de apertura inválida');
    expect(getCashSessionAge(new Date(now + 1000).toISOString(), now).label).toBe('Fecha de apertura inconsistente');
  });

  it('uses the strict business-instant calendar status without changing age thresholds', () => {
    const calendarNow = Date.parse('2026-03-02T12:00:00.000Z');

    expect(getCashSessionAge('  ', calendarNow).label).toBe('Fecha de apertura no disponible');
    expect(getCashSessionAge('2026-02-30', calendarNow)).toMatchObject({
      level: 'unknown',
      label: 'Fecha de apertura inválida'
    });
    expect(getCashSessionAge('2026-02-30T08:00:00.000Z', calendarNow)).toMatchObject({
      level: 'unknown',
      label: 'Fecha de apertura inválida'
    });
    expect(getCashSessionAge('2026-03-02', calendarNow).level).toBe('warning');
    expect(getCashSessionAge('2026-03-02T12:00:00.000Z', calendarNow).level).toBe('normal');
  });
});

describe('canShowBusinessCashSummary', () => {
  it('only enables the administrative cloud summary while online', () => {
    expect(canShowBusinessCashSummary({ isCloudCash: true, adminOpenSessions: [] })).toBe(true);
    expect(canShowBusinessCashSummary({ isCloudCash: true, isReadOnly: true, adminOpenSessions: [] })).toBe(false);
    expect(canShowBusinessCashSummary({ isCloudCash: true, cashActor: { isStaff: true }, adminOpenSessions: [] })).toBe(false);
    expect(canShowBusinessCashSummary({ isCloudCash: false, adminOpenSessions: [] })).toBe(false);
  });
});

it('requires identifiable sessions and preserves exact signed amounts on shared stations', () => {
  const rows = ['385.10', '12', '-0.10'].map((amount, index) =>
    session(String(index), amount, { cash_station_id: 'shared', sales_total: '15' }));
  expect(buildBusinessCashSummary(rows, rows[0])).toMatchObject({ openCount: 3, expectedCashTotal: '397' });
  for (const invalid of [null, session('', 0), session(' ', 9), session('x', 1, { cash_session_id: 'y' })]) {
    expect(buildBusinessCashSummary([...rows, invalid]).expectedCashTotal).toBeNull();
  }
  expect(buildBusinessCashSummary().expectedCashTotal).toBeNull();
  expect(buildBusinessCashSummary([]).expectedCashTotal).toBe('0');
  expect(buildBusinessCashSummary([session('valid', 1, { cash_sales_total: 'invalid' })]))
    .toMatchObject({ expectedCashTotal: '1', cashSalesTotal: null });
});
