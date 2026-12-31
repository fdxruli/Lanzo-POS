import { describe, expect, it } from 'vitest';
import {
  buildBusinessCashSummary,
  canShowBusinessCashSummary,
  getCashSessionAge,
  getCashSessionStationLabel,
  hasCompleteBusinessCashCoverage,
  getUniqueOpenBusinessCashSessions,
  isStaffCashSession,
  isOpenBusinessCashSession,
  chooseCashSessionSnapshots
} from './businessCashSummary';
import { compareCashCloseReceiptEvidence } from './cashCloseReceiptSnapshotEvidence';

const closedSnapshotOptions = {
  cashAuthority: 'cloud',
  resolveClosedReceiptEvidence: compareCashCloseReceiptEvidence
};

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

const permutations = (values) => values.length < 2
  ? [values]
  : values.flatMap((value, index) => permutations([
    ...values.slice(0, index),
    ...values.slice(index + 1)
  ]).map((rest) => [value, ...rest]));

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
    session(String(index), amount, {
      cash_station_id: 'cash_station_device_550e8400-e29b-41d4-a716-446655440000',
      sales_total: '15'
    }));
  expect(buildBusinessCashSummary(rows, rows[0])).toMatchObject({ openCount: 3, expectedCashTotal: '397' });
  for (const invalid of [null, session('', 0), session(' ', 9), session('x', 1, { cash_session_id: 'y' })]) {
    expect(buildBusinessCashSummary([...rows, invalid]).expectedCashTotal).toBeNull();
  }
  expect(buildBusinessCashSummary().expectedCashTotal).toBeNull();
  expect(buildBusinessCashSummary([]).expectedCashTotal).toBe('0');
  expect(buildBusinessCashSummary([session('valid', 1, { cash_sales_total: 'invalid' })]))
    .toMatchObject({ expectedCashTotal: '1', cashSalesTotal: null });
});

describe('administrative coverage integrity', () => {
  const station = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
  const owner = session('owner-session', '385.00', {
    actor_key: 'admin:owner', cash_station_id: station, license_id: 'business-a'
  });
  const staff = session('staff-session', '12.00', {
    actor_key: 'staff:staff-1', staff_user_id: 'staff-1', device_role: 'staff',
    cash_station_id: station, license_id: 'business-a', sales_total: '15.00'
  });
  const covered = (rows, current = null, projected = rows, stationSession = null) => {
    if (!stationSession) {
      const candidates = [...(Array.isArray(rows) ? rows : []), current].filter(Boolean);
      const administratorSnapshots = candidates.filter((candidate) => !isStaffCashSession(candidate));
      const stationCandidates = administratorSnapshots.length > 0 ? administratorSnapshots : candidates;
      const idFor = (candidate) => candidate?.id ?? candidate?.cash_session_id ?? null;
      const anchor = (current && stationCandidates.some((candidate) => idFor(candidate) === idFor(current))
        ? current : stationCandidates[0]);
      const selectedGroup = stationCandidates.filter((candidate) => idFor(candidate) === idFor(anchor));
      stationSession = selectedGroup.sort((left, right) => {
        const leftStaff = isStaffCashSession(left) ? 1 : 0;
        const rightStaff = isStaffCashSession(right) ? 1 : 0;
        if (leftStaff !== rightStaff) return leftStaff - rightStaff;
        const leftVersion = Number(left.server_version ?? left.serverVersion ?? -1);
        const rightVersion = Number(right.server_version ?? right.serverVersion ?? -1);
        return rightVersion - leftVersion;
      })[0] || null;
    }
    const stationId = stationSession?.cash_station_id || stationSession?.cashStationId || station;
    const actorKey = current?.actor_key || current?.actorKey || 'admin:owner';
    return hasCompleteBusinessCashCoverage(rows, projected, current, 'business-a', {
      cashStationId: stationId,
      financialStatus: stationSession ? (actorKey === (stationSession.actor_key || stationSession.actorKey)
        ? 'OWN_SESSION_OPEN' : 'HANDOFF_REQUIRED') : 'NO_SESSION',
      stationOpenCashSession: stationSession,
      actorKey
    });
  };

  it('confirms the expected cash, not sales, and deduplicates the current owner session', () => {
    expect(covered([owner, staff], owner)).toBe(true);
    expect(buildBusinessCashSummary([owner, staff], owner)).toMatchObject({
      openCount: 2,
      expectedCashTotal: '397',
      staffTotal: '12'
    });
  });

  it.each([
    ['unknown status', { status: 'unknown' }],
    ['missing amount', { expected_cash_total: null }],
    ['invalid amount', { expected_cash_total: 'not-money' }],
    ['deleted row', { is_deleted: true }],
    ['foreign business', { license_id: 'business-b' }],
    ['missing actor identity', { actor_key: null, actorKey: null, staff_user_id: null }],
    ['missing station identity', { cash_station_id: null }]
  ])('does not accredit coverage for %s', (_label, patch) => {
    const row = { ...staff, ...patch };
    expect(covered([owner, row], owner)).toBe(false);
  });

  it('rejects records discarded by repository normalization and distinguishes an empty result', () => {
    expect(covered([owner, staff], owner, [owner])).toBe(false);
    expect(covered([], null, [])).toBe(true);
    expect(covered(null, [], null)).toBe(false);
  });

  it('requires the station read to explicitly corroborate an empty administrative list', () => {
    const stationSession = session('station-only', '100', {
      actor_key: 'admin:owner', cash_station_id: station, license_id: 'business-a'
    });
    const stationEvidence = {
      cashStationId: station,
      financialStatus: 'OWN_SESSION_OPEN',
      stationOpenCashSession: stationSession,
      actorKey: 'admin:owner'
    };

    expect(hasCompleteBusinessCashCoverage([], [], null, 'business-a', stationEvidence)).toBe(false);
    expect(hasCompleteBusinessCashCoverage([], [], null, 'business-a', {
      cashStationId: station, financialStatus: 'NO_SESSION', stationOpenCashSession: null, actorKey: 'admin:owner'
    })).toBe(true);
    expect(hasCompleteBusinessCashCoverage([], [], null, 'business-a', {
      cashStationId: station, financialStatus: null, stationOpenCashSession: null, actorKey: 'admin:owner'
    })).toBe(false);
  });

  it('rejects contradictory aliases for the station read status', () => {
    const stationEvidence = {
      cashStationId: station,
      financialStatus: 'NO_SESSION',
      stationOpenCashSession: null,
      stationStatusConflict: true,
      actorKey: 'admin:owner'
    };

    expect(hasCompleteBusinessCashCoverage([], [], null, 'business-a', stationEvidence)).toBe(false);
  });

  it('does not let a newer station snapshot replace or add to the administrative total', () => {
    const listed = { ...owner, server_version: 4, expected_cash_total: '100', total_teorico_cloud: '100' };
    const stationSnapshot = { ...listed, server_version: 5, expected_cash_total: '120', total_teorico_cloud: '120' };
    const evidence = {
      cashStationId: station,
      financialStatus: 'OWN_SESSION_OPEN',
      stationOpenCashSession: stationSnapshot,
      actorKey: 'admin:owner'
    };

    expect(hasCompleteBusinessCashCoverage([listed], [listed], null, 'business-a', evidence)).toBe(false);
  });

  it('accepts a station snapshot that agrees with the higher current snapshot already in the first read', () => {
    const listed = { ...owner, server_version: 4, expected_cash_total: '100', total_teorico_cloud: '100' };
    const current = { ...owner, server_version: 5, expected_cash_total: '120', total_teorico_cloud: '120' };
    const evidence = {
      cashStationId: station,
      financialStatus: 'OWN_SESSION_OPEN',
      stationOpenCashSession: current,
      actorKey: 'admin:owner'
    };

    expect(hasCompleteBusinessCashCoverage([listed], [listed], current, 'business-a', evidence)).toBe(true);
    expect(buildBusinessCashSummary([listed], current)).toMatchObject({ expectedCashTotal: '120', expectedCashStatus: 'confirmed' });
  });

  it('keeps listed sessions at other stations and rejects an explicit empty station that contradicts an open row', () => {
    const otherStation = 'cash_station_device_650e8400-e29b-41d4-a716-446655440001';
    const staffAtOtherStation = { ...staff, cash_station_id: otherStation };
    expect(covered([owner, staffAtOtherStation], owner, [owner, staffAtOtherStation], owner)).toBe(true);

    expect(hasCompleteBusinessCashCoverage([owner], [owner], owner, 'business-a', {
      cashStationId: station,
      financialStatus: 'NO_SESSION',
      stationOpenCashSession: null,
      actorKey: 'admin:owner'
    })).toBe(false);
  });

  it('accepts a listed Staff session as the authenticated station session without adding it twice', () => {
    const staffAtCurrentStation = { ...staff, cash_station_id: station };
    const stationEvidence = {
      cashStationId: station,
      financialStatus: 'HANDOFF_REQUIRED',
      stationOpenCashSession: staffAtCurrentStation,
      actorKey: 'admin:owner'
    };

    expect(hasCompleteBusinessCashCoverage(
      [owner, staffAtCurrentStation],
      [owner, staffAtCurrentStation],
      owner,
      'business-a',
      stationEvidence
    )).toBe(true);
    expect(buildBusinessCashSummary([owner, staffAtCurrentStation], owner)).toMatchObject({
      openCount: 2,
      expectedCashTotal: '397',
      staffTotal: '12'
    });
  });

  it('rejects a closed current projection that contradicts a listed open session', () => {
    const closedCurrent = { ...owner, status: 'closed', estado: 'cerrada', server_version: 5 };
    expect(covered([owner], closedCurrent, [owner], owner)).toBe(false);
  });

  it.each([
    ['opening fund', { monto_inicial: '50', opening_amount: '50', closing_counted_amount: '100', monto_cierre: '100', cash_difference: '0', diferencia: '0' },
      { monto_inicial: '40', opening_amount: '40', closing_counted_amount: '100', monto_cierre: '100', cash_difference: '0', diferencia: '0' }, ['openingFund']],
    ['counted amount', { closing_counted_amount: '100', monto_cierre: '100', cash_difference: '0', diferencia: '0' },
      { closing_counted_amount: '90', monto_cierre: '90', cash_difference: '-10', diferencia: '-10' }, ['counted', 'difference']],
    ['difference amount', { closing_counted_amount: '90', monto_cierre: '90', cash_difference: '-10', diferencia: '-10' },
      { closing_counted_amount: '90', monto_cierre: '90', cash_difference: '0', diferencia: '0' }, ['difference']],
    ['next shift fund', { closing_counted_amount: '100', monto_cierre: '100', cash_difference: '0', diferencia: '0', next_shift_fund: '20', monto_fondo_siguiente_turno: '20' },
      { closing_counted_amount: '100', monto_cierre: '100', cash_difference: '0', diferencia: '0', next_shift_fund: '10', monto_fondo_siguiente_turno: '10' }, ['nextShiftFund']]
  ])('preserves same-version closed receipt conflict in %s in both orders', (_label, firstFields, secondFields, conflictFields) => {
    const base = {
      ...owner,
      id: 'closed-receipt-conflict',
      status: 'closed',
      estado: 'cerrada',
      server_version: 5,
      closing_mode: 'normal',
      expected_cash_total: '100',
      total_teorico_cloud: '100',
      monto_inicial: '50',
      opening_amount: '50'
    };
    const snapshots = [{ ...base, ...firstFields }, { ...base, ...secondFields }];

    for (const rows of [snapshots, [...snapshots].reverse()]) {
      const resolved = chooseCashSessionSnapshots(rows, closedSnapshotOptions);
      expect(resolved).toMatchObject({
        cashCloseReceiptEvidenceStatus: 'conflicting',
        cashCloseReceiptUnresolved: true,
        cashCloseReceiptConflictFields: expect.arrayContaining(conflictFields)
      });
    }
  });

  it('does not certify closed snapshots when a consumer omits the receipt evidence policy', () => {
    const base = {
      ...owner,
      id: 'closed-receipt-policy-required',
      status: 'closed',
      server_version: 5,
      expected_cash_total: '100',
      closing_counted_amount: '100',
      cash_difference: '0'
    };
    const resolved = chooseCashSessionSnapshots([base, { ...base }]);
    expect(resolved).toMatchObject({
      cashCloseReceiptEvidenceStatus: 'incomplete',
      cashCloseReceiptUnresolved: true,
      cashCloseReceiptIncompleteFields: ['receipt']
    });
  });

  it('treats equivalent monetary formats as equal and keeps zero distinct from missing evidence', () => {
    const base = {
      ...owner,
      id: 'closed-receipt-format',
      status: 'closed',
      estado: 'cerrada',
      server_version: 5,
      closing_mode: 'normal',
      expected_cash_total: '100',
      closing_counted_amount: '90',
      cash_difference: '-10',
      next_shift_fund: '0'
    };
    const equivalent = { ...base, expected_cash_total: '100.00', closing_counted_amount: '90.0', cash_difference: '-10.00', next_shift_fund: '0.00' };
    expect(chooseCashSessionSnapshots([base, equivalent], closedSnapshotOptions))
      .not.toMatchObject({ cashCloseReceiptUnresolved: true });

    const zero = { ...base, closing_counted_amount: '0', cash_difference: '-100' };
    const absent = { ...base, closing_counted_amount: null, cash_difference: null };
    const unresolved = chooseCashSessionSnapshots([zero, absent], closedSnapshotOptions);
    expect(unresolved).toMatchObject({
      cashCloseReceiptEvidenceStatus: 'incomplete',
      cashCloseReceiptUnresolved: true,
      cashCloseReceiptIncompleteFields: expect.arrayContaining(['counted', 'difference'])
    });
  });

  it('lets a valid later closed snapshot resolve older receipt amounts but protects max-version conflicts', () => {
    const base = {
      ...owner,
      id: 'closed-receipt-versioned',
      status: 'closed',
      estado: 'cerrada',
      closing_mode: 'normal',
      expected_cash_total: '100',
      total_teorico_cloud: '100'
    };
    const oldCount100 = { ...base, server_version: 4, closing_counted_amount: '100', cash_difference: '0' };
    const oldCount90 = { ...base, server_version: 4, closing_counted_amount: '90', cash_difference: '-10' };
    const latest = { ...base, server_version: 5, closing_counted_amount: '80', cash_difference: '-20' };

    for (const rows of permutations([oldCount100, oldCount90, latest])) {
      expect(chooseCashSessionSnapshots(rows, closedSnapshotOptions)).toMatchObject({
        server_version: 5,
        closing_counted_amount: '80'
      });
      expect(chooseCashSessionSnapshots(rows, closedSnapshotOptions)).not.toMatchObject({ cashCloseReceiptUnresolved: true });
    }

    const maxConflict = { ...base, server_version: 5, closing_counted_amount: '70', cash_difference: '-30' };
    for (const rows of permutations([oldCount100, latest, maxConflict])) {
      expect(chooseCashSessionSnapshots(rows, closedSnapshotOptions)).toMatchObject({
        cashCloseReceiptEvidenceStatus: 'conflicting',
        cashCloseReceiptUnresolved: true
      });
    }
  });

  it.each([
    ['closing actor', { closed_by_actor_key: 'admin:closer-a' }, { closed_by_actor_key: 'admin:closer-b' }],
    ['closing actor aliases', { closed_by_actor_key: 'admin:closer-a', closedByActorKey: 'admin:closer-b' }, {}]
  ])('does not let a newer version hide contradictory %s evidence', (_label, identityA, identityB) => {
    const base = {
      ...owner,
      id: 'closed-identity-conflict',
      status: 'closed',
      estado: 'cerrada',
      closing_mode: 'normal',
      server_version: 4,
      expected_cash_total: '100',
      total_teorico_cloud: '100',
      monto_inicial: '50',
      opening_amount: '50',
      closing_counted_amount: '90',
      monto_cierre: '90',
      cash_difference: '-10',
      diferencia: '-10'
    };
    const snapshots = [
      { ...base, ...identityA },
      { ...base, server_version: 5, ...identityB }
    ];
    for (const rows of [snapshots, [...snapshots].reverse()]) {
      expect(chooseCashSessionSnapshots(rows, closedSnapshotOptions)).toMatchObject({
        cashIdentityConflict: true,
        cashCloseReceiptEvidenceStatus: 'conflicting',
        cashCloseReceiptConflictFields: expect.arrayContaining(['identity'])
      });
    }
  });

  it.each([
    ['actor', { ...staff, actor_key: 'admin:other' }],
    ['station', { ...staff, cash_station_id: 'cash_station_device_650e8400-e29b-41d4-a716-446655440001' }],
    ['license', { ...staff, license_id: 'business-b' }]
  ])('rejects same-ID %s conflicts regardless of row order', (_label, conflicting) => {
    const sameId = { ...owner, id: 'shared-session' };
    const conflict = { ...conflicting, id: 'shared-session' };
    expect(covered([sameId, conflict], null)).toBe(false);
    expect(covered([conflict, sameId], null)).toBe(false);
    expect(buildBusinessCashSummary([sameId, conflict]).expectedCashTotal).toBeNull();
    expect(buildBusinessCashSummary([conflict, sameId]).expectedCashTotal).toBeNull();
  });

  it.each([
    ['session ID', { cash_session_id: 'other-id' }],
    ['actor', { actorKey: 'admin:other' }],
    ['station', { cashStationId: 'cash_station_device_650e8400-e29b-41d4-a716-446655440001' }]
  ])('rejects contradictory identity aliases for %s', (_label, patch) => {
    expect(covered([{ ...staff, ...patch }])).toBe(false);
  });

  it('accepts the highest comparable server version and rejects unresolved amount conflicts', () => {
    const older = { ...owner, id: 'versioned', server_version: 4, expected_cash_total: '380.00' };
    const newer = { ...owner, id: 'versioned', server_version: 5, expected_cash_total: '385.00' };
    expect(covered([older, newer])).toBe(true);
    expect(buildBusinessCashSummary([older, newer]).expectedCashTotal).toBe('385');

    const unresolved = { ...owner, id: 'versioned', expected_cash_total: '381.00' };
    expect(covered([older, unresolved])).toBe(false);
    expect(covered([unresolved, older])).toBe(false);
  });

  it.each([
    ['listed v4 snapshots conflict; current v5 resolves them', [[4, 100], [4, 200]], [5, 900]],
    ['current contributes v4=$200 against listed v4=$100 and v5=$900', [[4, 100], [5, 900]], [4, 200]],
    ['current contributes v4=$100 against listed v4=$200 and v5=$900', [[4, 200], [5, 900]], [4, 100]]
  ])('resolves coverage and summary from the complete snapshot set when %s', (_label, listedEvidence, currentEvidence) => {
    const id = 'current-session-distributed-snapshots';
    const listed = listedEvidence.map(([version, amount]) => ({
      ...owner,
      id,
      server_version: version,
      expected_cash_total: String(amount),
      total_teorico_cloud: String(amount)
    }));
    const current = {
      ...owner,
      id,
      server_version: currentEvidence[0],
      expected_cash_total: String(currentEvidence[1]),
      total_teorico_cloud: String(currentEvidence[1])
    };

    for (const rows of permutations(listed)) {
      expect(covered(rows, current)).toBe(true);
      expect(buildBusinessCashSummary(rows, current)).toMatchObject({
        openCount: 1,
        expectedCashTotal: '900',
        expectedCashStatus: 'confirmed'
      });
    }
  });

  it('merges current v5 before deciding coverage for listed v4 conflicts and preserves the business total', () => {
    const ownerId = 'distributed-owner-session';
    const ownerV4a = { ...owner, id: ownerId, server_version: 4, expected_cash_total: '100', total_teorico_cloud: '100' };
    const ownerV4b = { ...owner, id: ownerId, server_version: 4, expected_cash_total: '200', total_teorico_cloud: '200' };
    const ownerV5 = { ...owner, id: ownerId, server_version: 5, expected_cash_total: '385', total_teorico_cloud: '385' };
    const rows = [ownerV4a, ownerV4b, staff];

    expect(covered(rows, ownerV5)).toBe(true);
    expect(buildBusinessCashSummary(rows, ownerV5)).toMatchObject({
      openCount: 2,
      expectedCashTotal: '397',
      expectedCashStatus: 'confirmed',
      currentActorTotal: '385',
      staffTotal: '12'
    });
  });

  it.each([
    ['conflict at max version', { server_version: 5, expected_cash_total: '900', total_teorico_cloud: '900' }, [
      { server_version: 5, expected_cash_total: '901', total_teorico_cloud: '901' }
    ]],
    ['contradictory identity alias', { server_version: 5, expected_cash_total: '900', total_teorico_cloud: '900', cash_session_id: 'different' }, []],
    ['invalid version aliases', { server_version: 5, serverVersion: 4, expected_cash_total: '900', total_teorico_cloud: '900' }, []]
  ])('keeps coverage unavailable for a current session with %s', (_label, currentPatch, additionalListed) => {
    const id = 'distributed-current-negative';
    const listed = [
      { ...owner, id, server_version: 4, expected_cash_total: '100', total_teorico_cloud: '100' },
      ...additionalListed.map((patch) => ({ ...owner, id, ...patch }))
    ];
    const current = { ...owner, id, ...currentPatch };
    expect(covered(listed, current)).toBe(false);
  });

  it('requires the current session identity to be present in the administrative listing', () => {
    const listed = [{ ...owner, id: 'listed-owner', server_version: 4 }];
    const current = { ...owner, id: 'not-listed-owner', server_version: 5 };
    expect(covered(listed, current)).toBe(false);
  });

  it('does not let contradictory version aliases select an arbitrary amount in either row order', () => {
    const older = { ...owner, id: 'version-alias-conflict', server_version: 4, expected_cash_total: '100' };
    const contradictory = {
      ...owner, id: 'version-alias-conflict', expected_cash_total: '900', server_version: 5, serverVersion: 3
    };
    for (const rows of [[older, contradictory], [contradictory, older]]) {
      expect(covered(rows, null)).toBe(false);
      expect(buildBusinessCashSummary(rows).expectedCashTotal).toBeNull();
    }
    expect(covered([older], contradictory)).toBe(false);
    expect(covered([contradictory], older)).toBe(false);
  });

  it('preserves version contradiction through a third snapshot in every row order', () => {
    const snapshots = [
      { ...owner, id: 'three-version-snapshots', server_version: 4, expected_cash_total: '100' },
      { ...owner, id: 'three-version-snapshots', server_version: 6, expected_cash_total: '900' },
      { ...owner, id: 'three-version-snapshots', server_version: 5, serverVersion: 3, expected_cash_total: '500' }
    ];
    const permutations = [
      [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]
    ];
    for (const order of permutations) {
      const rows = order.map((index) => snapshots[index]);
      expect(covered(rows, null)).toBe(false);
      expect(buildBusinessCashSummary(rows).expectedCashTotal).toBeNull();
    }
  });

  it('uses the unambiguous maximum version to resolve older same-version amount conflicts in every order', () => {
    const id = 'same-version-history-conflict';
    const snapshots = [
      { ...staff, id, server_version: 4, expected_cash_total: '100', total_teorico_cloud: '100' },
      { ...staff, id, server_version: 4, expected_cash_total: '200', total_teorico_cloud: '200' },
      { ...staff, id, server_version: 5, expected_cash_total: '900', total_teorico_cloud: '900' }
    ];

    for (const rows of permutations(snapshots)) {
      expect(covered(rows, null)).toBe(true);
      const summary = buildBusinessCashSummary(rows);
      expect(summary).toMatchObject({ openCount: 1, expectedCashTotal: '900', expectedCashStatus: 'confirmed' });
      expect(summary.sessions[0]).toMatchObject({ id, server_version: 5, expected_cash_total: '900' });
    }
  });

  it('rejects conflicting amounts at the maximum version in every order', () => {
    const id = 'same-version-maximum-conflict';
    const snapshots = [
      { ...staff, id, server_version: 4, expected_cash_total: '100', total_teorico_cloud: '100' },
      { ...staff, id, server_version: 5, expected_cash_total: '200', total_teorico_cloud: '200' },
      { ...staff, id, server_version: 5, expected_cash_total: '900', total_teorico_cloud: '900' }
    ];

    for (const rows of permutations(snapshots)) {
      expect(covered(rows, null)).toBe(false);
      expect(buildBusinessCashSummary(rows)).toMatchObject({
        openCount: 1,
        expectedCashTotal: null,
        expectedCashStatus: 'conflicting'
      });
    }
  });

  it('keeps contradictory version aliases visible even when a higher version exists', () => {
    const id = 'invalid-alias-before-maximum';
    const snapshots = [
      { ...staff, id, server_version: 4, expected_cash_total: '100' },
      { ...staff, id, server_version: 5, serverVersion: 3, expected_cash_total: '200' },
      { ...staff, id, server_version: 6, expected_cash_total: '900' }
    ];

    for (const rows of permutations(snapshots)) {
      expect(covered(rows, null)).toBe(false);
      expect(buildBusinessCashSummary(rows)).toMatchObject({
        openCount: 1,
        expectedCashTotal: null,
        expectedCashStatus: 'conflicting'
      });
    }
  });

  it.each([
    ['actor', (row) => ({ ...row, actor_key: 'staff:staff-2', staff_user_id: 'staff-2' })],
    ['station', (row) => ({ ...row, cash_station_id: 'cash_station_device_650e8400-e29b-41d4-a716-446655440001' })],
    ['license', (row) => ({ ...row, license_id: 'business-b' })],
    ['session ID alias', (row) => ({ ...row, cash_session_id: 'different-session' })]
  ])('does not let a later version hide a same-session %s conflict in any order', (_label, contradict) => {
    const id = `later-version-${_label}-conflict`;
    const snapshots = [
      { ...staff, id, server_version: 4, expected_cash_total: '100' },
      { ...contradict(staff), id, server_version: 4, expected_cash_total: '200' },
      { ...staff, id, server_version: 5, expected_cash_total: '900' }
    ];

    for (const rows of permutations(snapshots)) {
      expect(covered(rows, null)).toBe(false);
      expect(buildBusinessCashSummary(rows)).toMatchObject({ expectedCashTotal: null, expectedCashStatus: 'conflicting' });
    }
  });

  it('keeps absent-version decisions independent of order without inventing precedence', () => {
    const id = 'absent-version-order';
    const sameAmount = [
      { ...staff, id, expected_cash_total: '12', snapshot_marker: 'z' },
      { ...staff, id, server_version: null, expected_cash_total: '12', snapshot_marker: 'a' },
      { ...staff, id, serverVersion: '', expected_cash_total: '12', snapshot_marker: 'm' }
    ];
    const selectedMarkers = new Set();
    for (const rows of permutations(sameAmount)) {
      expect(covered(rows, null)).toBe(true);
      const summary = buildBusinessCashSummary(rows);
      expect(summary).toMatchObject({ expectedCashTotal: '12', expectedCashStatus: 'confirmed', openCount: 1 });
      selectedMarkers.add(summary.sessions[0].snapshot_marker);
    }
    expect(selectedMarkers.size).toBe(1);

    const noPrecedence = [
      { ...staff, id, expected_cash_total: '12' },
      { ...staff, id, server_version: 5, expected_cash_total: '13' }
    ];
    for (const rows of permutations(noPrecedence)) {
      expect(covered(rows, null)).toBe(false);
      expect(buildBusinessCashSummary(rows)).toMatchObject({ expectedCashTotal: null, expectedCashStatus: 'conflicting' });
    }

    const sameAmountAcrossPresence = [
      { ...staff, id, server_version: 4, expected_cash_total: '12', snapshot_marker: 'v4' },
      { ...staff, id, server_version: 5, expected_cash_total: '12', snapshot_marker: 'v5' },
      { ...staff, id, server_version: null, expected_cash_total: '12', snapshot_marker: 'absent' }
    ];
    for (const rows of permutations(sameAmountAcrossPresence)) {
      expect(covered(rows, null)).toBe(true);
      expect(buildBusinessCashSummary(rows).sessions[0]).toMatchObject({ server_version: 5, snapshot_marker: 'v5' });
    }

    const equivalentAliases = [
      { ...staff, id, server_version: 5, serverVersion: '5', expected_cash_total: '12', snapshot_marker: 'string-alias' },
      { ...staff, id, server_version: '5', serverVersion: 5, expected_cash_total: '12', snapshot_marker: 'number-alias' }
    ];
    for (const rows of permutations(equivalentAliases)) {
      expect(covered(rows, null)).toBe(true);
      expect(buildBusinessCashSummary(rows)).toMatchObject({ expectedCashTotal: '12', expectedCashStatus: 'confirmed' });
    }
  });

  it('keeps owner and staff cards, coverage, and total aligned across all staff snapshot orders', () => {
    const ownerSnapshot = { ...owner, server_version: 7, expected_cash_total: '385', total_teorico_cloud: '385' };
    const staffSnapshots = [
      { ...staff, server_version: 4, expected_cash_total: '100', total_teorico_cloud: '100' },
      { ...staff, server_version: 4, expected_cash_total: '200', total_teorico_cloud: '200' },
      { ...staff, server_version: 5, expected_cash_total: '12', total_teorico_cloud: '12' }
    ];

    for (const orderedStaff of permutations(staffSnapshots)) {
      const rows = [ownerSnapshot, ...orderedStaff];
      for (const current of [ownerSnapshot, ...staffSnapshots]) {
        expect(covered(rows, current)).toBe(true);
        const summary = buildBusinessCashSummary(rows, current);
        expect(summary).toMatchObject({ openCount: 2, expectedCashTotal: '397', expectedCashStatus: 'confirmed' });
        expect(summary.sessions.map((row) => String(row.id)).sort()).toEqual(['owner-session', 'staff-session']);
        expect(summary.sessions.find((row) => row.id === 'staff-session'))
          .toMatchObject({ server_version: 5, expected_cash_total: '12' });
      }
    }
  });

  it('accepts equivalent version aliases and comparable versions, while refusing unresolved amounts', () => {
    const aliasEquivalent = { ...owner, id: 'version-alias-equal', server_version: 5, serverVersion: '5' };
    expect(covered([aliasEquivalent])).toBe(true);
    expect(buildBusinessCashSummary([aliasEquivalent]).expectedCashTotal).toBe('385');

    const older = { ...owner, id: 'version-legitimate', server_version: 4, expected_cash_total: '100' };
    const newer = { ...owner, id: 'version-legitimate', server_version: 5, expected_cash_total: '900' };
    expect(covered([older, newer], null)).toBe(true);
    expect(buildBusinessCashSummary([older, newer]).expectedCashTotal).toBe('900');

    const noVersionSameAmount = { ...owner, id: 'without-version', server_version: null };
    const noVersionEquivalent = { ...noVersionSameAmount };
    expect(covered([noVersionSameAmount])).toBe(true);
    expect(covered([noVersionSameAmount, noVersionEquivalent], null)).toBe(true);
    expect(buildBusinessCashSummary([noVersionSameAmount]).expectedCashTotal).toBe('385');
    expect(buildBusinessCashSummary([noVersionSameAmount, noVersionEquivalent]).expectedCashTotal).toBe('385');
    const noVersionDifferentAmount = { ...noVersionSameAmount, expected_cash_total: '900' };
    expect(covered([noVersionSameAmount, noVersionDifferentAmount], null)).toBe(false);
    expect(buildBusinessCashSummary([noVersionSameAmount, noVersionDifferentAmount]).expectedCashTotal).toBeNull();
    expect(covered([{ ...owner, id: 'invalid-version', server_version: '5x' }])).toBe(false);
    expect(buildBusinessCashSummary([
      { ...owner, id: 'invalid-version', server_version: '5x' }
    ])).toMatchObject({ expectedCashTotal: null, sessions: [{ expected_cash_total: null, expectedCashStatus: 'conflicting' }] });

    const olderAmountConflict = {
      ...owner, id: 'version-resolves-source-amount-conflict', server_version: 4,
      expected_cash_total: '385', total_teorico_cloud: '400'
    };
    const newerAmount = {
      ...owner, id: 'version-resolves-source-amount-conflict', server_version: 5,
      expected_cash_total: '390', total_teorico_cloud: '390'
    };
    expect(covered([olderAmountConflict, newerAmount], null)).toBe(true);
    expect(buildBusinessCashSummary([olderAmountConflict, newerAmount]).expectedCashTotal).toBe('390');
  });

  it.each(['open', 'OPEN', ' open ', 'abierta', ' ABIERTA '])('uses the same open-state interpretation for %s', (status) => {
    const staffRow = { ...staff, status, estado: undefined };
    expect(isOpenBusinessCashSession(staffRow)).toBe(true);
    expect(covered([owner, staffRow], null)).toBe(true);
    expect(buildBusinessCashSummary([owner, staffRow]).expectedCashTotal).toBe('397');
  });

  it.each([
    ['unknown', { status: 'unknown' }],
    ['blank', { status: ' ' }],
    ['missing', { status: undefined, estado: undefined }],
    ['contradictory aliases', { status: 'open', estado: 'closed' }]
  ])('does not silently omit a %s state from coverage or totals', (_label, patch) => {
    const staffRow = { ...staff, ...patch };
    expect(isOpenBusinessCashSession(staffRow)).toBe(false);
    expect(covered([owner, staffRow], null)).toBe(false);
    expect(buildBusinessCashSummary([owner, staffRow]).expectedCashTotal).toBeNull();
  });

  it('keeps legitimate closed rows excluded for historical mixed-list consumers', () => {
    const closed = { ...staff, id: 'closed-staff', status: ' CLOSED ', estado: 'cerrada' };
    expect(isOpenBusinessCashSession(closed)).toBe(false);
    expect(buildBusinessCashSummary([owner, closed])).toMatchObject({
      openCount: 1, expectedCashTotal: '385'
    });
  });

  it('lets a newer comparable snapshot resolve an unavailable older amount', () => {
    const olderWithoutAmount = {
      ...owner, server_version: 4, expected_cash_total: null, total_teorico_cloud: null
    };
    const newer = { ...owner, server_version: 5, expected_cash_total: '385.00', total_teorico_cloud: '385.00' };

    expect(covered([olderWithoutAmount, newer], olderWithoutAmount)).toBe(true);
    expect(buildBusinessCashSummary([olderWithoutAmount, newer], olderWithoutAmount))
      .toMatchObject({ expectedCashStatus: 'confirmed', expectedCashTotal: '385' });
  });

  it('keeps different sessions on one canonical station and exact signed money', () => {
    const sameStation = [
      { ...owner, expected_cash_total: '0.10' },
      { ...staff, id: 'staff-session-2', expected_cash_total: '-0.01' }
    ];
    expect(covered(sameStation)).toBe(true);
    expect(buildBusinessCashSummary(sameStation).expectedCashTotal).toBe('0.09');
  });

  it('keeps valid individual details while withholding an incomplete total', () => {
    const partialStaff = { ...staff, expected_cash_total: null };
    const summary = buildBusinessCashSummary([owner, partialStaff]);
    expect(covered([owner, partialStaff])).toBe(false);
    expect(summary).toMatchObject({ expectedCashTotal: null, expectedCashUnavailableCount: 1 });
    expect(summary.sessions[0]).toMatchObject({ expected_cash_total: '385.00' });
    expect(summary.sessions[1]).toMatchObject({ expected_cash_total: null });
  });
});
