import { describe, expect, it } from 'vitest';
import {
  FINANCIAL_DIAGNOSTIC_HEALTH,
  FINANCIAL_DIAGNOSTIC_PENDING_THRESHOLD_MS,
  FINANCIAL_OPERATION_LABELS,
  buildFinancialDiagnosticText,
  buildFinancialSupportTicketSummary,
  classifyFinancialIntentHealth,
  getFinancialDiagnosticActionGuidance,
  getFinancialIntentOperationalGuidance,
  maskFinancialFingerprint,
  toFinancialIntentDiagnostic
} from '../financialIntentDiagnostics';

const NOW = Date.parse('2026-08-22T20:00:00.000Z');
const row = (changes = {}) => ({
  id: 'intent-1', ledgerVersion: 1, operationType: 'cash.open',
  idempotencyKey: 'financial:v1:0123456789abcdef0123456789abcdef01234567',
  requestHash: 'a'.repeat(64), requestContractVersion: 1,
  status: 'COMPLETED', projectionStatus: 'APPLIED', dispatchAttemptCount: 1,
  recoveryAttemptCount: 0, createdAt: '2026-08-22T19:00:00.000Z', updatedAt: '2026-08-22T19:10:00.000Z',
  originActorType: 'admin', originActorKey: 'admin:a', originDeviceRef: 'device-a',
  requestPayload: { licenseKey: 'secret', customer: { phone: 'sensitive' } },
  responsePayload: { authorization: 'secret-response' }, canonicalRequest: { accessToken: 'secret-token' },
  ...changes
});

const recursivelyHas = (value, forbidden) => {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, nested]) => (
    forbidden.has(key.toLowerCase()) || recursivelyHas(nested, forbidden)
  ));
};

describe('financial intent diagnostics', () => {
  it('explains disabled recovery actions using only the diagnostic state and allowed action flags', () => {
    expect(getFinancialDiagnosticActionGuidance({
      financialStatus: 'PENDING_RECEIPT', recoveryLeaseState: 'ACTIVE',
      allowedActions: { refreshReceipt: false }
    }, 'receipt')).toContain('verificación en curso');
    expect(getFinancialDiagnosticActionGuidance({
      financialStatus: 'BLOCKED', allowedActions: { refreshReceipt: false }
    }, 'receipt')).toContain('requiere revisión financiera');
    expect(getFinancialDiagnosticActionGuidance({
      financialStatus: 'COMPLETED', projectionStatus: 'APPLIED',
      allowedActions: { retryProjection: false }
    }, 'projection')).toContain('ya está aplicada');
    expect(getFinancialDiagnosticActionGuidance({
      financialStatus: 'PENDING_RECEIPT', allowedActions: { refreshReceipt: true }
    }, 'receipt', { busy: true })).toContain('Espera a que termine');
  });

  it('derives a safe next step from status and only the authorized actions', () => {
    expect(getFinancialIntentOperationalGuidance({
      financialStatus: 'PENDING_RECEIPT',
      allowedActions: { refreshReceipt: true }
    })).toContain('Consulta su estado con la acción habilitada');
    expect(getFinancialIntentOperationalGuidance({
      financialStatus: 'PENDING_RECEIPT',
      allowedActions: { refreshReceipt: false, requiresOriginActorLogin: true }
    })).toContain('actor de origen');
    expect(getFinancialIntentOperationalGuidance({
      financialStatus: 'COMPLETED', projectionStatus: 'FAILED',
      allowedActions: { retryProjection: false }
    })).toContain('No repitas el movimiento');
    expect(getFinancialIntentOperationalGuidance({
      financialStatus: 'BLOCKED', allowedActions: { refreshReceipt: true }
    })).toContain('requiere revisión financiera');
  });

  it.each([
    ['COMPLETED', 'APPLIED', FINANCIAL_DIAGNOSTIC_HEALTH.HEALTHY],
    ['COMPLETED', 'NOT_REQUIRED', FINANCIAL_DIAGNOSTIC_HEALTH.HEALTHY],
    ['COMPLETED', 'PENDING', FINANCIAL_DIAGNOSTIC_HEALTH.PROJECTION_ATTENTION],
    ['COMPLETED', 'FAILED', FINANCIAL_DIAGNOSTIC_HEALTH.PROJECTION_ATTENTION],
    ['DISPATCHING', 'PENDING', FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING],
    ['PENDING_RECEIPT', 'PENDING', FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING],
    ['CONFLICT', 'PENDING', FINANCIAL_DIAGNOSTIC_HEALTH.CONFLICT],
    ['BLOCKED', 'PENDING', FINANCIAL_DIAGNOSTIC_HEALTH.BLOCKED],
    ['ABORTED', 'NOT_REQUIRED', FINANCIAL_DIAGNOSTIC_HEALTH.HEALTHY]
  ])('classifies %s / %s as %s without mutation', (status, projectionStatus, expected) => {
    const source = row({
      status,
      projectionStatus,
      ...(['DISPATCHING', 'PENDING_RECEIPT'].includes(status) ? { lastDispatchAt: new Date(NOW - 1).toISOString() } : {})
    });
    const before = structuredClone(source);
    expect(classifyFinancialIntentHealth(source, { currentTime: NOW })).toBe(expected);
    expect(source).toEqual(before);
  });

  it('distinguishes zero-attempt PREPARED and only makes pending prolonged observationally', () => {
    const prepared = row({ status: 'PREPARED', projectionStatus: 'PENDING', dispatchAttemptCount: 0 });
    expect(classifyFinancialIntentHealth(prepared, { currentTime: NOW })).toBe(FINANCIAL_DIAGNOSTIC_HEALTH.PREPARED_NOT_DISPATCHED);

    const pending = row({ status: 'PENDING_RECEIPT', createdAt: new Date(NOW - FINANCIAL_DIAGNOSTIC_PENDING_THRESHOLD_MS - 1).toISOString() });
    expect(classifyFinancialIntentHealth(pending, { currentTime: NOW })).toBe(FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_PENDING_PROLONGED);
    expect(pending.status).toBe('PENDING_RECEIPT');
  });

  it('keeps a locally aborted, never-dispatched intent visible without receipt actions', () => {
    const diagnostic = toFinancialIntentDiagnostic(row({ status: 'ABORTED', dispatchAttemptCount: 0 }));
    expect(diagnostic.financialStatus).toBe('ABORTED');
    expect(diagnostic.healthStatus).toBe(FINANCIAL_DIAGNOSTIC_HEALTH.HEALTHY);
    expect(diagnostic.actionCandidates.refreshReceipt).toBe(false);
  });

  it('sanitizes only a real receipt mismatch and keeps completed projection actions scoped', () => {
    const source = row({ operationType: 'sale.cashier', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH' });
    const diagnostic = toFinancialIntentDiagnostic(source, { currentTime: NOW });
    expect(diagnostic).toMatchObject({
      receiptDiscrepancy: true,
      healthStatus: FINANCIAL_DIAGNOSTIC_HEALTH.RECEIPT_DISCREPANCY,
      financialStatus: 'COMPLETED', projectionStatus: 'APPLIED',
      actionCandidates: { refreshReceipt: false, retryProjection: false }
    });
    expect(getFinancialIntentOperationalGuidance(diagnostic)).toBe(
      'Venta confirmada. Se detectó una discrepancia en una verificación posterior. Requiere revisión.'
    );
    const text = buildFinancialDiagnosticText(diagnostic);
    expect(text).toContain('Venta confirmada. Se detectó una discrepancia en una verificación posterior. Requiere revisión.');
    expect(text).not.toContain('FINANCIAL_RECEIPT_MISMATCH');

    const pendingProjection = toFinancialIntentDiagnostic(row({
      operationType: 'sale.cashier', projectionStatus: 'PENDING', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
    }), { currentTime: NOW });
    expect(pendingProjection).toMatchObject({
      healthStatus: FINANCIAL_DIAGNOSTIC_HEALTH.PROJECTION_ATTENTION,
      receiptDiscrepancy: true,
      actionCandidates: { refreshReceipt: false, retryProjection: true }
    });
  });

  it('labels cash receipt discrepancies as confirmed operations', () => {
    const cash = toFinancialIntentDiagnostic(row({
      operationType: 'cash.movement', receiptDiscrepancy: 'FINANCIAL_RECEIPT_MISMATCH'
    }), { currentTime: NOW });
    const expected = 'Operación confirmada. Se detectó una discrepancia en una verificación posterior. Requiere revisión.';
    expect(getFinancialIntentOperationalGuidance(cash)).toBe(expected);
    expect(buildFinancialDiagnosticText(cash)).toContain(expected);
  });

  it('does not recognize arbitrary receipt discrepancy values or expose them in the DTO', () => {
    const diagnostic = toFinancialIntentDiagnostic(row({ receiptDiscrepancy: 'private arbitrary payload' }), { currentTime: NOW });
    expect(diagnostic.receiptDiscrepancy).toBe(false);
    expect(diagnostic.healthStatus).toBe(FINANCIAL_DIAGNOSTIC_HEALTH.HEALTHY);
    expect(JSON.stringify(diagnostic)).not.toContain('private arbitrary payload');
  });

  it('only exposes its allowlisted DTO and masks K/H without changing durable values', () => {
    const source = row();
    const diagnostic = toFinancialIntentDiagnostic(source, { currentTime: NOW });
    const serialized = JSON.stringify(diagnostic);
    const forbidden = new Set(['requestpayload', 'responsepayload', 'canonicalrequest', 'licensekey', 'securitytoken', 'staffsessiontoken', 'accesstoken', 'refreshtoken', 'authorization', 'jwt']);
    expect(recursivelyHas(diagnostic, forbidden)).toBe(false);
    expect(serialized).not.toContain(source.idempotencyKey);
    expect(serialized).not.toContain(source.requestHash);
    expect(diagnostic.idempotencyKeyFingerprint).toBe(maskFinancialFingerprint(source.idempotencyKey));
    expect(diagnostic.requestHashFingerprint).toBe(maskFinancialFingerprint(source.requestHash));
    expect(source.idempotencyKey).toContain('financial:v1:');
    expect(source.requestHash).toBe('a'.repeat(64));
  });

  it('renders active and expired leases strictly as non-mutating overlays', () => {
    const active = toFinancialIntentDiagnostic(row({ recoveryLeaseId: 'lease', recoveryLeaseUntil: new Date(NOW + 1000).toISOString() }), { currentTime: NOW });
    const expired = toFinancialIntentDiagnostic(row({ recoveryLeaseId: 'lease', recoveryLeaseUntil: new Date(NOW - 1000).toISOString() }), { currentTime: NOW });
    expect(active.recoveryLeaseState).toBe('ACTIVE');
    expect(active.actionCandidates.refreshReceipt).toBe(false);
    expect(expired.recoveryLeaseState).toBe('EXPIRED');
  });

  it('provides stable Spanish labels for exactly the nine supported operations', () => {
    expect(Object.keys(FINANCIAL_OPERATION_LABELS)).toHaveLength(9);
    expect(FINANCIAL_OPERATION_LABELS['customer.payment']).toBeUndefined();
    expect(Object.values(FINANCIAL_OPERATION_LABELS).every((label) => typeof label === 'string' && label.length > 0)).toBe(true);
  });

  it('builds a useful sanitized copy text without raw payload or secrets', () => {
    const source = row();
    const text = buildFinancialDiagnosticText(toFinancialIntentDiagnostic(source, { currentTime: NOW }), {
      tenantOpaqueId: 'tenant-opaque', viewerActorKey: 'admin:a', appVersion: '1.2.3'
    });
    expect(text).toContain('Estado financiero: COMPLETED');
    expect(text).toContain('tenant-opaque');
    expect(text).not.toContain('secret-response');
    expect(text).not.toContain('secret-token');
    expect(text).not.toContain(source.idempotencyKey);
    expect(text).not.toContain(source.requestHash);
  });

  it('builds a ticket summary from an allowlist and excludes financial payloads and credentials', () => {
    const source = row({
      id: 'financial:v1:0123456789abcdef0123456789abcdef01234567',
      idempotencyKey: `financial:v1:${'b'.repeat(40)}`,
      operationType: 'sale.cashier',
      status: 'PENDING_RECEIPT',
      projectionStatus: 'FAILED',
      lastProtocolCode: 'IDEMPOTENCY_PROCESSING',
      lastRecoveryCode: 'FINANCIAL_RECOVERY_RECEIPT_PENDING',
      projectionErrorCode: 'SALE_LOCAL_PROJECTION_FAILED'
    });
    const diagnostic = toFinancialIntentDiagnostic(source, { currentTime: NOW });
    const summary = buildFinancialSupportTicketSummary(diagnostic, { appVersion: '4.0.1' });

    expect(summary.subject).toContain(summary.correlationId);
    expect(summary.message).toContain('Tipo de operación: sale.cashier');
    expect(summary.message).toContain('Estado financiero: PENDING_RECEIPT');
    expect(summary.message).toContain('Estado de proyección: FAILED');
    expect(summary.message).toContain('IDEMPOTENCY_PROCESSING');
    expect(summary.message).toContain('Versión de aplicación: 4.0.1');
    expect(buildFinancialSupportTicketSummary({
      ...diagnostic,
      lastProtocolCode: 'JWT_SECRET_REFRESH_TOKEN'
    }).message).not.toContain('JWT_SECRET_REFRESH_TOKEN');
    expect(summary.message).not.toContain(source.idempotencyKey);
    expect(summary.message).not.toContain(source.requestHash);
    expect(summary.message).not.toContain('secret');
    expect(summary.message).not.toContain('sensitive');
    expect(summary.message).not.toContain('tenant-opaque');
    expect(summary.message).not.toContain('admin:a');
  });

  it('refuses to create a support summary without the generated opaque correlation format', () => {
    expect(buildFinancialSupportTicketSummary({
      intentId: 'customer@email.test',
      operationType: 'sale.cashier'
    })).toBeNull();
  });
});
