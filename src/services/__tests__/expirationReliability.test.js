import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  buildExpirationDateCorrection,
  buildExpirationDateCorrectionPatch
} from '../expirationDateCorrection';
import { getCloudExpirationReportRows, normalizeCloudExpirationReport } from '../expirationReport';
import { buildExpiringProductsReport } from '../inventoryAnalysis';
import {
  extractCalendarDate,
  getBatchExpiryStatus,
  parseStrictCalendarDate
} from '../../utils/dateUtils';
import { getBusinessDateKey } from '../../utils/businessTime';

const databaseMocks = vi.hoisted(() => ({
  getExpiringBatchesInRange: vi.fn(),
  getActiveBatchesNeedingExpiryReview: vi.fn(),
  loadData: vi.fn()
}));

vi.mock('../database', () => ({
  getExpiringBatchesInRange: databaseMocks.getExpiringBatchesInRange,
  getActiveBatchesNeedingExpiryReview: databaseMocks.getActiveBatchesNeedingExpiryReview,
  loadData: databaseMocks.loadData,
  STORES: { MENU: 'menu' }
}));

const cloudBatch = (overrides = {}) => ({
  id: 'batch:visual-1',
  alert_id: 'batch:visual-1',
  record_type: 'batch',
  type: 'Lote',
  batch_id: 'persistent-1',
  product_id: 'product-1',
  product_name: 'Producto de prueba',
  batch_sku: 'LOTE-1',
  expiry_date: null,
  alert_target_date: null,
  expiry_status: 'missing',
  operational_category: 'fecha_pendiente',
  expiration_mode: 'STRICT',
  stock: 8,
  available_stock: 8,
  days_remaining: null,
  server_version: 4,
  ...overrides
});

const cloudReport = (rows) => ({
  success: true,
  summary: { total_items: rows.length },
  business_date: '2026-12-15',
  business_timezone: 'America/Merida',
  items: rows,
  batches: rows
});

describe('CAD-RELIABILITY-01 date and report contracts', () => {
  it('queries missing-date local batches and keeps only strict missing lots outside the date horizon', async () => {
    databaseMocks.getExpiringBatchesInRange.mockResolvedValue([]);
    databaseMocks.getActiveBatchesNeedingExpiryReview.mockResolvedValue([
      { id: 'strict-batch', productId: 'strict-product', stock: 3, alertTargetDate: '2099-12-15T00:00:00.000Z' },
      { id: 'regular-batch', productId: 'regular-product', stock: 4 }
    ]);
    databaseMocks.loadData.mockResolvedValue([
      { id: 'strict-product', name: 'Estricto', expirationMode: 'STRICT' },
      { id: 'regular-product', name: 'Regular', expirationMode: 'NONE' }
    ]);

    const report = await (await import('../inventoryAnalysis')).getExpiringProductsReport({
      daysThreshold: 45,
      throwOnError: true,
      businessTimeZone: 'America/Merida'
    });

    expect(databaseMocks.getActiveBatchesNeedingExpiryReview).toHaveBeenCalledOnce();
    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({
      batchId: 'strict-batch',
      expiryDate: null,
      expiryStatus: 'missing',
      daysRemaining: null
    });
  });

  it('keeps the production migration additive and limited to expiry contracts', () => {
    const migration = readFileSync(new URL(
      '../../../supabase/migrations/20261207232757_20261207120000_cad_reliability_01.sql',
      import.meta.url
    ), 'utf8');
    expect(migration).toContain("'public.pos_get_expiring_batches_report_unlimited(text,text,text,text,integer,boolean)'");
    expect(migration).toContain("'private.resolve_sale_inventory_allocations_direct_rest_inv5(uuid,jsonb,text)'");
    expect(migration).toContain('b.server_version::integer as server_version');
    expect(migration).toContain("'business_timezone', v_timezone");
    expect(migration).toMatch(/revoke all on function private\.pos_cad_business_timezone\(uuid\)[\s\S]*?from public, anon, authenticated, service_role/);
    expect(migration).not.toMatch(/\b(drop\s+function|update\s+public\.pos_product_batches|update\s+public\.pos_products|insert\s+into\s+public\.pos_inventory_movements)\b/i);
    expect(migration).not.toContain('public.pos_get_expiring_batches_report(text,text,text,text,integer,boolean)');
  });

  it('defines a date-only atomic Cloud update for existing batches', () => {
    const migration = readFileSync(new URL(
      '../../../supabase/migrations/20261208003433_cad_reliability_01_expiration_date_update.sql',
      import.meta.url
    ), 'utf8');
    const updateFields = migration.match(/update public\.pos_product_batches\s+set([\s\S]*?)where license_id[\s\S]*?returning \* into v_saved;/i)?.[1];

    expect(migration).toContain('public.pos_update_product_batch_expiration');
    expect(migration).toContain('private.validate_product_inventory_actor');
    expect(migration).toContain('private.assert_inventory_actor_authority');
    expect(migration).toContain('private.pharmacy_stage2_guard_batch_upsert');
    expect(migration).toContain('server_version = p_expected_version');
    expect(migration).toContain('for update');
    expect(migration).toMatch(/grant execute on function public\.pos_update_product_batch_expiration[\s\S]*?to anon, authenticated, service_role/i);
    expect(updateFields).toMatch(/expiry_date[\s\S]*alert_target_date[\s\S]*updated_at[\s\S]*server_version[\s\S]*updated_by_device_id[\s\S]*updated_by_staff_user_id[\s\S]*last_idempotency_key/i);
    expect(updateFields).not.toMatch(/\b(stock|committed_stock|cost|price|update_global_price|product_id|id|metadata)\s*=/i);
    expect(migration).not.toMatch(/insert\s+into\s+public\.pos_product_batches|update\s+public\.pos_products/i);
  });

  it('preserves calendar dates and rejects impossible dates', () => {
    expect(parseStrictCalendarDate('2026-12-15')).toBe('2026-12-15T00:00:00.000Z');
    expect(extractCalendarDate('2026-12-15T00:00:00.000Z')).toBe('2026-12-15');
    expect(() => parseStrictCalendarDate('2026-02-31')).toThrow();
    expect(extractCalendarDate('2026-02-31')).toBeNull();
  });

  it('uses the business calendar day across UTC and Mexican zones', () => {
    const instant = new Date('2026-12-15T01:00:00.000Z');
    expect(getBusinessDateKey(instant, 'UTC')).toBe('2026-12-15');
    expect(getBusinessDateKey(instant, 'America/Merida')).toBe('2026-12-14');
    expect(getBusinessDateKey(instant, 'America/Mexico_City')).toBe('2026-12-14');
    expect(getBatchExpiryStatus({ expiryDate: '2026-12-15' }, instant, 'UTC')).toBe('expires_today');
    expect(getBatchExpiryStatus({ expiryDate: '2026-12-15' }, instant, 'America/Merida')).toBe('valid');
  });

  it('rejects incomplete cloud results and separates visual and persistent batch identity', () => {
    const report = cloudReport([cloudBatch()]);
    expect(getCloudExpirationReportRows(report)).toHaveLength(1);
    const [alert] = normalizeCloudExpirationReport(report);
    expect(alert).toMatchObject({
      id: 'batch:visual-1',
      alertId: 'batch:visual-1',
      batchId: 'persistent-1',
      serverVersion: 4,
      expiryDate: null,
      expiryStatus: 'missing',
      daysRemaining: null,
      statusLabel: 'Fecha de caducidad pendiente'
    });
    expect(() => getCloudExpirationReportRows(null)).toThrow('CLOUD_EXPIRATION_REPORT_INVALID_RESPONSE');
    expect(() => getCloudExpirationReportRows({ ...report, summary: null })).toThrow('CLOUD_EXPIRATION_REPORT_INCOMPLETE');
    const missingVersion = cloudBatch();
    delete missingVersion.server_version;
    expect(() => getCloudExpirationReportRows(cloudReport([missingVersion])))
      .toThrow('CLOUD_EXPIRATION_REPORT_INVALID_BATCH_SNAPSHOT');
  });

  it('keeps valid strict lots with missing dates in the local report without inventing a date', () => {
    const report = buildExpiringProductsReport({
      products: [
        { id: 'strict-product', name: 'Estricto', expirationMode: 'STRICT' },
        { id: 'regular-product', name: 'Regular', expirationMode: 'NONE' }
      ],
      riskBatches: [
        {
          id: 'strict-batch', productId: 'strict-product', stock: 3,
          alertTargetDate: '2027-12-15T00:00:00.000Z'
        },
        { id: 'regular-batch', productId: 'regular-product', stock: 4 }
      ],
      now: new Date('2026-12-15T01:00:00.000Z'),
      businessTimeZone: 'America/Merida'
    });
    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({
      id: 'batch:strict-batch',
      batchId: 'strict-batch',
      expiryDate: null,
      alertTargetDate: '2027-12-15T00:00:00.000Z',
      expiryStatus: 'missing',
      daysRemaining: null
    });
  });

  it('surfaces invalid active local dates for correction without assigning a replacement date', () => {
    const report = buildExpiringProductsReport({
      products: [{ id: 'strict-product', name: 'Estricto', expirationMode: 'STRICT' }],
      riskBatches: [{
        id: 'invalid-batch', productId: 'strict-product', stock: 3,
        expiryDate: '2026-02-31', alertTargetDate: '2026-02-31'
      }],
      now: new Date('2026-12-15T01:00:00.000Z'),
      businessTimeZone: 'America/Merida'
    });
    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({
      expiryDate: '2026-02-31',
      alertTargetDate: '2026-02-31',
      expiryStatus: 'invalid',
      daysRemaining: null
    });
  });

  it('updates only the relevant calendar fields and preserves inventory identity and values', () => {
    const original = {
      id: 'persistent-1', productId: 'product-1', stock: 8, committedStock: 2,
      cost: 4.5, price: 9, expiryDate: '2026-12-15T00:00:00.000Z',
      alertTargetDate: '2026-12-15T00:00:00.000Z', alertType: 'CADUCIDAD_LEGAL'
    };
    const legal = buildExpirationDateCorrection({ batch: original, calendarDate: '2026-12-20' });
    const datePatch = buildExpirationDateCorrectionPatch(original, legal);
    expect(legal).toMatchObject({
      id: original.id,
      productId: original.productId,
      stock: original.stock,
      committedStock: original.committedStock,
      cost: original.cost,
      price: original.price,
      expiryDate: '2026-12-20T00:00:00.000Z',
      alertTargetDate: '2026-12-20T00:00:00.000Z'
    });
    expect(datePatch).toEqual({
      expiryDate: '2026-12-20T00:00:00.000Z',
      alertTargetDate: '2026-12-20T00:00:00.000Z'
    });
    expect(datePatch).not.toHaveProperty('updateGlobalPrice');

    const shelfLife = buildExpirationDateCorrection({
      batch: original,
      calendarDate: '2026-12-22',
      independentTarget: true
    });
    expect(shelfLife.expiryDate).toBe(original.expiryDate);
    expect(shelfLife.alertTargetDate).toBe('2026-12-22T00:00:00.000Z');

    const strictMissing = buildExpirationDateCorrection({
      batch: { ...original, expiryDate: null, alertTargetDate: '2026-12-10T00:00:00.000Z' },
      calendarDate: '2026-12-25',
      strictMissingDate: true,
      independentTarget: true
    });
    expect(strictMissing.expiryDate).toBe('2026-12-25T00:00:00.000Z');
    expect(strictMissing.alertTargetDate).toBe('2026-12-10T00:00:00.000Z');
    expect(() => buildExpirationDateCorrection({ batch: original, calendarDate: '2026-02-31' })).toThrow();
  });
});
