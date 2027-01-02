import { describe, expect, it } from 'vitest';
import { buildCashCloseReceipt } from './cashCloseReceipt';

const localSession = (overrides = {}) => ({
  id: 'session-a',
  estado: 'cerrada',
  fecha_apertura: '2026-12-08T21:58:04.000Z',
  fecha_cierre: '2026-12-09T00:10:00.000Z',
  responsable_apertura: 'Ana',
  station_name: 'Caja principal',
  monto_inicial: '50',
  monto_cierre: '50',
  diferencia: '0',
  monto_fondo_siguiente_turno: '10',
  closingMode: 'normal',
  detalle_cierre: { total_teorico: '50' },
  comentarios_auditoria: 'Conteo listo',
  ...overrides
});

const cloudSession = (overrides = {}) => ({
  id: 'cloud-session-a',
  status: 'closed',
  opened_at: '2026-12-08T21:58:04.000Z',
  closed_at: '2026-12-09T00:10:00.000Z',
  responsible_name: 'Ana',
  station_name: 'Caja principal',
  opening_amount: '50',
  closing_counted_amount: '50',
  cash_difference: '0',
  next_shift_fund: '10',
  expected_cash_total: '50',
  total_teorico_cloud: '50',
  closing_mode: 'normal',
  audit_comments: 'Conteo listo',
  ...overrides
});

describe('buildCashCloseReceipt', () => {
  it('shows the captured actor who closed the session', () => {
    const receipt = buildCashCloseReceipt({ session: localSession({
      closedByActorKey: 'admin:owner', closedByName: 'Owner QA'
    }) });
    expect(receipt.closingResponsible).toBe('Owner QA');
  });

  it('keeps legacy sessions without a closing-name snapshot unattributed', () => {
    const receipt = buildCashCloseReceipt({ session: localSession({
      closedByActorKey: 'admin:owner', responsable_apertura: 'Opening staff'
    }) });
    expect(receipt.closingResponsible).toBe('Responsable de cierre no disponible');
  });

  it('builds a deterministic normal Local receipt from one closed session without mutating it', () => {
    const session = Object.freeze(localSession());
    const receipt = buildCashCloseReceipt({ session, source: 'history_local', businessTimezone: 'America/Merida' });
    const repeated = buildCashCloseReceipt({ session, source: 'history_local', businessTimezone: 'America/Merida' });

    expect(receipt).toEqual(repeated);
    expect(receipt).toMatchObject({
      sessionId: 'session-a',
      cashType: 'Caja Local',
      closingModeLabel: 'Cierre ordinario',
      operationStatus: 'local_history_copy',
      operationStatusLabel: 'Cierre registrado localmente',
      sourceLabel: 'Copia local histórica; puede estar incompleta',
      openedAtLabel: '08/12/2026, 15:58',
      closedAtLabel: '08/12/2026, 18:10'
    });
    expect(receipt.amounts.expected.label).toBe('$50.00');
    expect(receipt.amounts.counted.label).toBe('$50.00');
    expect(receipt.amounts.difference.label).toBe('Caja cuadrada · $0.00');
    expect(receipt.amounts.nextShiftFund.label).toBe('$10.00');
  });

  it('keeps a real zero separate from missing expected cash and missing difference', () => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession({
        expected_cash_total: null,
        total_teorico_cloud: null,
        closing_counted_amount: '0',
        cash_difference: null,
        next_shift_fund: '0'
      }),
      source: 'history_cloud'
    });

    expect(receipt.amounts.expected.label).toBe('Dato no disponible');
    expect(receipt.amounts.counted.label).toBe('$0.00');
    expect(receipt.amounts.difference.label).toBe('Dato no disponible');
    expect(receipt.amounts.nextShiftFund.label).toBe('$0.00');
    expect(receipt.amounts.difference.status).toBe('missing');
  });

  it('shows a recorded zero difference without claiming the cash is balanced when no count is present', () => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession({ closing_counted_amount: null, cash_difference: '0' }),
      source: 'history_cloud'
    });
    expect(receipt.amounts.counted.label).toBe('Dato no disponible');
    expect(receipt.amounts.difference.label).toBe('Diferencia registrada · $0.00');
    expect(receipt.amounts.difference.label).not.toContain('Caja cuadrada');
  });

  it('shows the administrative audited mode with its recorded financial values', () => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession({ closing_mode: 'admin_audited', closing_counted_amount: '45', cash_difference: '-5' }),
      source: 'history_cloud'
    });

    expect(receipt.closingModeLabel).toBe('Cierre administrativo auditado');
    expect(receipt.amounts.counted.label).toBe('$45.00');
    expect(receipt.amounts.difference.label).toBe('Faltante · $5.00');
  });

  it('marks an administrative unverified close as uncounted with no determined difference', () => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession({
        closing_mode: 'admin_unverified',
        closing_counted_amount: '0',
        cash_difference: '0',
        next_shift_fund: '0'
      }),
      source: 'history_cloud'
    });

    expect(receipt.closingModeLabel).toBe('Cierre administrativo sin conteo');
    expect(receipt.amounts.counted.label).toBe('Cierre sin conteo');
    expect(receipt.amounts.difference.label).toBe('Diferencia no determinada');
    expect(receipt.amounts.nextShiftFund.label).toBe('No declarado');
    expect(receipt.warnings).toContain('Cierre sin conteo. Diferencia no determinada.');
    expect(receipt.amounts.difference.label).not.toContain('Caja cuadrada');
  });

  it('does not produce a historical receipt for an open session', () => {
    expect(buildCashCloseReceipt({
      session: localSession({ estado: 'abierta', fecha_cierre: null }),
      source: 'history_local'
    })).toBeNull();
  });

  it('uses only matching confirmed-operation summary data when the backend returns no closed snapshot', () => {
    const receipt = buildCashCloseReceipt({
      session: null,
      confirmedSessionId: 'session-a',
      operationConfirmed: true,
      operationClosingMode: 'normal',
      source: 'close_local',
      summary: {
        cashSessionId: 'session-a',
        responsable: 'Ana',
        estacion: 'Caja principal',
        teorico: '50',
        contado: '50',
        diferencia: '0',
        fondoSiguiente: '10',
        comentarios: 'Cierre confirmado'
      }
    });

    expect(receipt).toMatchObject({
      sessionId: 'session-a',
      operationStatusLabel: 'Corte confirmado',
      closingModeLabel: 'Cierre ordinario',
      openingResponsible: 'Ana',
      station: 'Caja principal',
      sourceLabel: 'Conciliación Local'
    });
    expect(receipt.amounts.expected.label).toBe('$50.00');
    expect(receipt.amounts.counted.label).toBe('$50.00');
    expect(receipt.amounts.difference.label).toBe('Caja cuadrada · $0.00');
    expect(receipt.warnings).toContain('El cierre fue confirmado, pero la respuesta no incluyó una sesión cerrada completa. Este comprobante es parcial.');
  });

  it('uses the known close mode when an exact confirmed snapshot omits the mode', () => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession({ closing_mode: null }),
      confirmedSessionId: 'cloud-session-a',
      operationConfirmed: true,
      operationClosingMode: 'normal',
      source: 'close_cloud'
    });
    expect(receipt.closingModeLabel).toBe('Cierre ordinario');
  });

  it.each([
    ['normal Local', {
      session: localSession(),
      confirmedSessionId: 'session-a',
      operationClosingMode: 'normal',
      source: 'close_local',
      cashAuthority: 'local'
    }],
    ['administrative Cloud', {
      session: cloudSession({ closing_mode: 'admin_audited' }),
      confirmedSessionId: 'cloud-session-a',
      operationClosingMode: 'admin_audited',
      source: 'close_cloud',
      cashAuthority: 'cloud'
    }]
  ])('does not invent a latest verification for a %s close confirmation', (_, input) => {
    const receipt = buildCashCloseReceipt({ ...input, operationConfirmed: true });

    expect(receipt.operationStatus).toBe('confirmed');
    expect(receipt.latestVerificationLabel).toBeNull();
  });

  it('does not infer a verification result for history without an explicit verification state', () => {
    const receipt = buildCashCloseReceipt({ session: cloudSession(), source: 'history_cloud' });

    expect(receipt.latestVerificationLabel).toBeNull();
  });

  it.each([
    ['verified', 'Consulta Cloud actual verificada'],
    ['failed', 'Consulta más reciente fallida; última copia disponible'],
    ['pending', 'Consulta actual en curso'],
    ['unverified', 'No confirmada en esta sesión']
  ])('retains the explicit %s verification indicator', (verificationStatus, label) => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession(),
      source: 'history_cloud',
      verificationStatus
    });

    expect(receipt.latestVerificationLabel).toBe(label);
  });

  it('marks a deferred Cloud snapshot as partial without changing financial authority', () => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession(),
      source: 'history_cloud',
      cashAuthority: 'cloud',
      verificationStatus: 'partial',
      syncDeferred: true,
      omittedCount: 2,
      historyCoverage: { complete: false, syncDeferred: true, omittedCount: 2 }
    });

    expect(receipt.cashType).toBe('Caja Cloud');
    expect(receipt.sourceLabel).toContain('Historial Cloud');
    expect(receipt.latestVerificationLabel).toBe('Consulta Cloud parcial; cobertura incompleta');
    expect(receipt.warnings).toContain('La consulta Cloud fue parcial; la cobertura completa del historial no está confirmada. Se omitieron 2 registros.');
    expect(receipt.operationStatus).toBe('confirmed');
  });

  it('does not mix summary values from a different session', () => {
    const receipt = buildCashCloseReceipt({
      session: null,
      confirmedSessionId: 'session-a',
      operationConfirmed: true,
      source: 'close_local',
      summary: { cashSessionId: 'session-b', teorico: '50', contado: '50', diferencia: '0' }
    });

    expect(receipt.amounts.expected.label).toBe('Dato no disponible');
    expect(receipt.amounts.counted.label).toBe('Dato no disponible');
    expect(receipt.amounts.difference.label).toBe('Dato no disponible');
    expect(receipt.openingResponsible).toBe('Responsable de apertura no disponible');
  });

  it('omits a closed snapshot that belongs to a different confirmed session', () => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession({ id: 'another-session' }),
      confirmedSessionId: 'session-a',
      operationConfirmed: true,
      summary: { cashSessionId: 'session-a', contado: '0', teorico: '0', diferencia: '0' },
      source: 'close_cloud'
    });

    expect(receipt.sessionId).toBe('session-a');
    expect(receipt.amounts.expected.label).toBe('Dato no disponible');
    expect(receipt.amounts.counted.label).toBe('Dato no disponible');
    expect(receipt.warnings).toContain('La respuesta incluyó una sesión distinta de la que se confirmó. Se omitieron sus datos para no mezclar cortes.');
  });

  it('ignores an open response snapshot after confirmation and marks the receipt partial', () => {
    const receipt = buildCashCloseReceipt({
      session: localSession({ estado: 'abierta', fecha_cierre: null, monto_cierre: '900' }),
      confirmedSessionId: 'session-a',
      operationConfirmed: true,
      operationClosingMode: 'normal',
      source: 'close_local',
      summary: { cashSessionId: 'session-a', contado: '0', teorico: '0', diferencia: '0' }
    });

    expect(receipt.amounts.counted.label).toBe('$0.00');
    expect(receipt.amounts.expected.label).toBe('$0.00');
    expect(receipt.warnings).toContain('La respuesta no acredita un estado cerrado; se omitieron los datos de esa sesión y se muestran solo los del resultado confirmado.');
    expect(receipt.warnings).not.toContain('Esta copia local puede estar incompleta y no confirma una sincronización reciente.');
  });

  it('marks conflicting Cloud expected snapshots instead of choosing one', () => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession({ expected_cash_total: '50', total_teorico_cloud: '60' }),
      source: 'history_cloud'
    });
    expect(receipt.amounts.expected.label).toBe('Dato contradictorio');
    expect(receipt.amounts.expected.status).toBe('conflicting');
    expect(receipt).toMatchObject({
      hasContradictoryEvidence: true,
      hasUnresolvedFinancialEvidence: true,
      operationStatus: 'conflicting',
      operationStatusLabel: 'Datos contradictorios; cierre no confirmado'
    });
  });

  it('retains Cloud authority and cash type for a local historical copy', () => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession(),
      source: 'history_local',
      cashAuthority: 'cloud'
    });

    expect(receipt.cashType).toBe('Caja Cloud');
    expect(receipt.sourceLabel).toBe('Copia local histórica; puede estar incompleta');
    expect(receipt.amounts.expected.label).toBe('$50.00');
  });

  it('uses explicit safe fallbacks for missing identities and dates', () => {
    const receipt = buildCashCloseReceipt({
      session: localSession({
        id: null,
        fecha_apertura: 'not-a-date',
        fecha_cierre: null,
        responsable_apertura: null,
        station_name: null,
        device_name: null,
        cashStationId: null,
        localStationKey: null
      }),
      source: 'history_local'
    });

    expect(receipt.sessionId).toBeNull();
    expect(receipt.openedAtLabel).toBe('Fecha de apertura inválida');
    expect(receipt.closedAtLabel).toBe('Fecha de cierre no disponible');
    expect(receipt.openingResponsible).toBe('Responsable de apertura no disponible');
    expect(receipt.station).toBe('Estación no verificada');
  });

  it('preserves comments as text for a safe React renderer', () => {
    const comments = '<script>alert("caja")</script>,\nConteo & resguardo';
    const receipt = buildCashCloseReceipt({
      session: localSession({ comentarios_auditoria: comments }),
      source: 'history_local'
    });
    expect(receipt.comments).toBe(comments);
  });
});

describe('cash close evidence boundaries', () => {
  it('keeps counted, difference, and next-shift conflicts unconfirmed instead of certifying an outcome', () => {
    const countedConflict = buildCashCloseReceipt({
      session: cloudSession({
        expected_cash_total: '100', total_teorico_cloud: '100',
        closing_counted_amount: '90', cash_difference: '0'
      }),
      source: 'history_cloud'
    });
    expect(countedConflict).toMatchObject({
      hasContradictoryEvidence: true,
      operationStatus: 'conflicting',
      operationStatusLabel: 'Datos contradictorios; cierre no confirmado'
    });
    expect(countedConflict.amounts.difference).toMatchObject({ status: 'conflicting', label: 'Dato contradictorio' });
    expect(countedConflict.amounts.difference.label).not.toContain('Caja cuadrada');

    const nextFundConflict = buildCashCloseReceipt({
      session: cloudSession({
        expected_cash_total: '100', total_teorico_cloud: '100',
        closing_counted_amount: '100', cash_difference: '0', next_shift_fund: '101'
      }),
      source: 'history_cloud'
    });
    expect(nextFundConflict.hasContradictoryEvidence).toBe(true);
    expect(nextFundConflict.operationStatus).toBe('conflicting');
    expect(nextFundConflict.amounts.difference.label).not.toContain('Caja cuadrada');
  });

  it('does not equate an evidenced zero with a missing field across snapshots', () => {
    const receipt = buildCashCloseReceipt({
      session: {
        ...cloudSession(),
        cashCloseReceiptEvidenceStatus: 'incomplete',
        cashCloseReceiptUnresolved: true,
        cashCloseReceiptIncompleteFields: ['counted', 'difference']
      },
      source: 'history_cloud'
    });

    expect(receipt).toMatchObject({
      hasContradictoryEvidence: false,
      hasUnresolvedFinancialEvidence: true,
      operationStatus: 'unverified',
      operationStatusLabel: 'Evidencia incompleta; cierre no confirmado'
    });
    expect(receipt.amounts.difference.label).not.toContain('Caja cuadrada');
  });

  it.each(['history_cloud', 'history_local'])('refuses false balanced cash in %s', (source) => {
    const session = source === 'history_cloud'
      ? cloudSession({ expected_cash_total: '125', total_teorico_cloud: '125', closing_counted_amount: '120', cash_difference: '0' })
      : localSession({ detalle_cierre: { total_teorico: '125' }, monto_cierre: '120', diferencia: '0' });
    const receipt = buildCashCloseReceipt({ session, source });
    expect(receipt.amounts.difference).toMatchObject({ status: 'conflicting', amount: null, label: 'Dato contradictorio' });
    expect(receipt.isPartial).toBe(true);
  });

  it('marks invalid negative physical count and impossible next shift fund as unavailable or contradictory', () => {
    const negative = buildCashCloseReceipt({ session: cloudSession({ closing_counted_amount: '-1', cash_difference: '-51' }), source: 'history_cloud' });
    expect(negative.amounts.counted.status).toBe('invalid');
    const impossible = buildCashCloseReceipt({ session: cloudSession({ closing_counted_amount: '0', cash_difference: '-50' }), source: 'history_cloud' });
    expect(impossible.amounts.nextShiftFund.status).toBe('conflicting');
  });

  it('does not certify a recorded zero without expected cash evidence', () => {
    const receipt = buildCashCloseReceipt({ session: cloudSession({ expected_cash_total: null, total_teorico_cloud: null }), source: 'history_cloud' });
    expect(receipt.amounts.difference.label).toBe('Diferencia registrada · $0.00');
  });

  it.each([{ id: null }, { cash_session_id: 'different-id' }])('omits unverified confirmed snapshot identity %o', (patch) => {
    const receipt = buildCashCloseReceipt({
      session: cloudSession(patch), operationConfirmed: true, confirmedSessionId: 'cloud-session-a',
      summary: { cashSessionId: 'cloud-session-a', contado: '50' }, source: 'close_cloud'
    });
    expect(receipt.sessionId).toBe('cloud-session-a');
    expect(receipt.amounts.counted.status).toBe('missing');
    expect(receipt.amounts.expected.status).toBe('missing');
    expect(receipt.isPartial).toBe(true);
  });

  it('does not accept contradictory closed and open status aliases', () => {
    expect(buildCashCloseReceipt({ session: cloudSession({ estado: 'abierta' }), source: 'history_cloud' })).toBeNull();
  });
});
