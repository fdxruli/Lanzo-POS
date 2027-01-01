import { describe, expect, it } from 'vitest';
import { appliedCheckoutState, checkoutFolio, describeCheckoutRecoveryState } from '../checkoutRecoveryStatus';

describe('protected checkout recovery status', () => {
  it.each([
    ['FAILED', 'falló'],
    ['PENDING', 'sigue pendiente']
  ])('distinguishes a confirmed charge with a %s local projection', (projectionStatus, expectedText) => {
    const result = describeCheckoutRecoveryState({ status: 'COMPLETED', projectionStatus });
    expect(result).toMatchObject({ kind: 'projection', code: 'CHECKOUT_PROJECTION_PENDING' });
    expect(result.message).toContain('El cobro está confirmado en Cloud');
    expect(result.message).toContain(expectedText);
    expect(result.message).toContain('no cobres otra vez');
  });

  it('holds a prepared intent with no dispatch and exposes its manual review state', () => {
    expect(describeCheckoutRecoveryState({ status: 'PREPARED', dispatchAttemptCount: 0 }))
      .toMatchObject({ kind: 'prepared', code: 'CHECKOUT_PREPARED_REQUIRES_REVIEW' });
  });

  it('distinguishes a completed financial receipt from an unreconciled local sale', () => {
    expect(describeCheckoutRecoveryState({ status: 'COMPLETED', projectionStatus: 'APPLIED' }))
      .toMatchObject({ kind: 'view', code: 'CHECKOUT_VIEW_PENDING' });
  });

  it('keeps an APPLIED confirmation while describing a second related intent', () => {
    expect(appliedCheckoutState('related_conflict')).toMatchObject({
      kind: 'projection_mismatch', code: 'CHECKOUT_PROJECTION_RECONCILIATION_REQUIRED',
      financialStatus: 'COMPLETED', projectionStatus: 'APPLIED',
      message: 'Cobro confirmado, pero hay otro intento relacionado. Solicita revisión.'
    });
  });

  it('does not treat an attempted missing receipt as permission to resend', () => {
    const result = describeCheckoutRecoveryState(
      { status: 'PENDING_RECEIPT', dispatchAttemptCount: 1 },
      'receipt_not_found_no_resend'
    );
    expect(result).toMatchObject({ kind: 'receipt_pending', code: 'CHECKOUT_RECOVERY_PENDING' });
    expect(result.message).toContain('no repitas el pago');
  });
});

it.each(['sal_local', '0ddfafb8-2dcf-46bb-bf2d-789e76a2d403', 'financial:v1:private', 'a'.repeat(64), undefined])(
  'never substitutes a technical reference (%s) for a commercial folio',
  folio => expect(checkoutFolio({ id: 'sal_local', folio })).toBe('Folio no disponible')
);
