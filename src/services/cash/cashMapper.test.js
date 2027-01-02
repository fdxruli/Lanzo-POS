import { describe, expect, it } from 'vitest';
import {
  cloudCashMovementToLocal,
  cloudCashSessionToLocal,
  localOpeningToCloudPayload
} from './cashMapper.js';
import { getCashSessionStationLabel } from './businessCashSummary.js';

describe('cashMapper cloud opening contract', () => {
  it('preserves a verified closing actor name from the durable close payload', () => {
    const local = cloudCashSessionToLocal({
      id: 'cash-closed',
      status: 'closed',
      actor_key: 'admin:owner',
      closed_by_actor_key: 'admin:owner',
      close_detail: { metadata: { closed_by_actor_name: 'Owner QA' } }
    });
    expect(local).toMatchObject({
      actorKey: 'admin:owner',
      closedByActorKey: 'admin:owner',
      closedByName: 'Owner QA'
    });
  });

  it('does not infer a closing name from the opening responsible name', () => {
    const local = cloudCashSessionToLocal({
      id: 'cash-legacy', status: 'closed', responsible_name: 'Opening staff'
    });
    expect(local.closedByName).toBeNull();
  });

  it('does not send local auto-opening flags to Supabase', () => {
    const payload = localOpeningToCloudPayload({
      montoInicial: '100',
      montoContado: '100',
      montoSugerido: '100',
      diferenciaApertura: '0',
      politicaApertura: 'automatic',
      esAutoApertura: true,
      origen: 'operation_requires_cash',
      responsable: 'Sistema'
    });

    expect(payload).toEqual({
      opening_amount: '100',
      opening_counted_amount: '100',
      opening_suggested_amount: '100',
      opening_difference: '0',
      opening_origin: 'operation_requires_cash',
      responsible_name: 'Sistema',
      metadata: {}
    });
    expect(payload).not.toHaveProperty('opening_policy');
    expect(payload).not.toHaveProperty('is_auto_opening');
  });

  it('maps cloud sessions as manual/audited local copies', () => {
    const local = cloudCashSessionToLocal({
      id: 'cash-1',
      status: 'open',
      opened_at: '2026-07-08T00:00:00.000Z',
      opening_amount: '100',
      opening_counted_amount: '100',
      opening_suggested_amount: '100',
      opening_difference: '0',
      opening_policy: 'automatic',
      is_auto_opening: true,
      opening_origin: 'manual',
      responsible_name: 'Cajero'
    });

    expect(local.politica_apertura).toBeNull();
    expect(local.es_auto_apertura).toBe(false);
    expect(local.apertura_origen).toBe('manual');
  });

  it('keeps wallet tenders visible separately from physical cash', () => {
    const local = cloudCashSessionToLocal({
      id: 'cash-wallet-total', status: 'open',
      cash_sales_total: '40.00', loyalty_wallet_sales_total: '10.00',
      expected_cash_total: '90.00'
    });

    expect(local).toMatchObject({
      ventas_efectivo: '40.00',
      loyalty_wallet_sales_total: '10.00',
      ventas_monedero: '10.00',
      expected_cash_total: '90.00',
      total_teorico_cloud: '90.00'
    });
  });

  it('keeps an absent server expected amount unavailable instead of manufacturing a zero', () => {
    const local = cloudCashSessionToLocal({
      id: 'cash-missing-expected',
      status: 'open',
      opening_amount: '500',
      cash_sales_total: '70',
      cash_entries_total: '5',
      cash_exits_total: '2'
    }, {
      id: 'cash-missing-expected',
      expected_cash_total: '573',
      total_teorico_cloud: '573',
      cloudCash: true
    });

    expect(local.expected_cash_total).toBeNull();
    expect(local.total_teorico_cloud).toBeNull();
  });

  it('does not map an older Cloud session over a newer cached server version', () => {
    const current = cloudCashSessionToLocal({
      id: 'cash-versioned', status: 'open', server_version: 8, expected_cash_total: '150.25'
    });
    const stale = cloudCashSessionToLocal({
      id: 'cash-versioned', status: 'open', server_version: 7, expected_cash_total: '7.00'
    }, current);

    expect(stale).toBe(current);
    expect(stale).toMatchObject({ expected_cash_total: '150.25', total_teorico_cloud: '150.25', serverVersion: 8 });
  });

  it('does not invent a Cloud update timestamp or server version when the response omits both', () => {
    const local = cloudCashSessionToLocal({
      id: 'cash-no-version', status: 'open', expected_cash_total: '0'
    });

    expect(local.expected_cash_total).toBe('0');
    expect(local.serverVersion).toBeNull();
    expect(local.cloudUpdatedAt).toBeNull();
  });

  it.each([
    ['first complete response', { sales_total: '300', sales_count: 3 }, { sales_total: '50', sales_count: 1 }, '300', 3],
    ['new complete response', { sales_total: '500', sales_count: 4 }, { sales_total: '300', sales_count: 3 }, '500', 4],
    ['zero total with tickets', { sales_total: '0', sales_count: 4 }, null, '0', 4],
    ['confirmed no sales', { sales_total: 0, sales_count: 0 }, null, '0', 0],
    ['same-response aliases', { salesTotal: '74.25', salesCount: '3' }, null, '74.25', 3]
  ])('maps a coherent Cloud sales aggregate pair for %s', (_label, source, existing, total, count) => {
    const local = cloudCashSessionToLocal({ id: 'cash-sales-pair', status: 'open', ...source }, existing);
    expect(local.sales_total).toBe(total);
    expect(local.sales_count).toBe(count);
  });

  it.each([
    ['a refreshed count without a total', { sales_count: 4 }, { sales_total: '300', sales_count: 3 }],
    ['an empty total', { sales_total: '', sales_count: 4 }, { sales_total: '300', sales_count: 3 }],
    ['a whitespace-only total', { sales_total: '  ', sales_count: 4 }, null],
    ['a total without a count', { sales_total: '300' }, null],
    ['an invalid total', { sales_total: 'NaN', sales_count: 3 }, null],
    ['a negative total', { sales_total: '-1', sales_count: 3 }, null],
    ['a fractional count', { sales_total: '300', sales_count: '3.5' }, null],
    ['a positive total with zero tickets', { sales_total: '300', sales_count: 0 }, null],
    ['an omitted current pair', {}, { sales_total: '300', sales_count: 3 }],
    ['mixed field aliases', { sales_total: '500', salesCount: 4 }, { sales_total: '300', sales_count: 3 }]
  ])('marks %s unavailable instead of mixing cached components', (_label, source, existing) => {
    const local = cloudCashSessionToLocal({ id: 'cash-sales-pair', status: 'open', ...source }, existing);
    expect(local.sales_total).toBeNull();
    expect(local.sales_count).toBeNull();
  });

  it('preserves server-provided station labels for Caja presentation', () => {
    const local = cloudCashSessionToLocal({
      id: 'cash-labeled',
      status: 'open',
      opened_by_device_name: 'Caja mostrador'
    });

    expect(local).toMatchObject({
      opened_by_device_name: 'Caja mostrador',
      openedByDeviceName: 'Caja mostrador'
    });
    expect(getCashSessionStationLabel(local)).toBe('Caja mostrador');
  });

  it('keeps device aliases and the canonical station identity separate', () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const local = cloudCashSessionToLocal({
      id: 'cash-device-label',
      status: 'open',
      cash_station_id: stationId,
      device_name: 'Terminal principal',
      opening_device_name: 'Terminal de apertura'
    });

    expect(local).toMatchObject({
      cashStationId: stationId,
      device_name: 'Terminal principal',
      deviceName: 'Terminal principal',
      opening_device_name: 'Terminal de apertura',
      openingDeviceName: 'Terminal de apertura'
    });
    expect(getCashSessionStationLabel(local)).toBe('Terminal principal');
  });

  it('projects the server station and separates a legacy local key when cloud data omits it', () => {
    const stationId = 'cash_station_device_550e8400-e29b-41d4-a716-446655440000';
    const canonical = cloudCashSessionToLocal({
      id: 'cash-canonical',
      status: 'open',
      metadata: { cash_station_id: stationId }
    });
    const legacy = cloudCashSessionToLocal({
      id: 'cash-legacy',
      status: 'open'
    }, {
      id: 'cash-legacy',
      cashStationId: null,
      localStationKey: 'local:device:fp-browser-a',
      cashIdentityState: 'deterministic-device-bound'
    });

    expect(canonical).toMatchObject({
      cashStationId: stationId,
      cashIdentityState: 'canonical'
    });
    expect(legacy).toMatchObject({
      cashStationId: null,
      localStationKey: 'local:device:fp-browser-a',
      cashIdentityState: 'deterministic-device-bound'
    });
  });

  it('preserves cloud sale and reference aliases used by Caja enrichment', () => {
    const local = cloudCashMovementToLocal({
      id: 'movement-1',
      cash_session_id: 'cash-1',
      type: 'venta',
      amount: '31',
      reference_type: 'sale',
      reference_id: 'sale-1',
      sale_id: 'sale-1',
      metadata: {
        sale_id: 'sale-1'
      }
    });

    expect(local).toMatchObject({
      saleId: 'sale-1',
      sale_id: 'sale-1',
      referenceType: 'sale',
      reference_type: 'sale',
      referenceId: 'sale-1',
      reference_id: 'sale-1'
    });
  });
});

it('preserves missing Cloud cash aggregates separately from confirmed zero', () => {
  const missing = cloudCashSessionToLocal({ id: 'partial', status: 'open', opening_amount: null, cash_sales_total: null, customer_payments_total: null, cash_entries_total: null, cash_exits_total: null });
  const zero = cloudCashSessionToLocal({ id: 'zero', status: 'open', opening_amount: 0, cash_sales_total: 0, customer_payments_total: 0, cash_entries_total: 0, cash_exits_total: 0 });
  for (const key of ['monto_inicial','ventas_efectivo','abonos_fiado','entradas_efectivo','salidas_efectivo']) {
    expect(missing[key]).toBeNull();
    expect(zero[key]).toBe('0');
  }
});
