import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { canCreateCreditSale } from '../../services/auth/salesPermissionPolicy';
import { useAppStore } from '../../store/useAppStore';
import { showMessageModal } from '../../services/utils';
import { Money } from '../../utils/moneyMath';
import { handlePosActorAuthorityError } from './posActorAuthorityUi';
import { buildStaleCheckoutAttemptResult, ownsCheckoutSnapshot } from './checkoutTargetIdentity';

export async function prepareEcommercePaymentCashSession({
  paymentData,
  expectedOwner,
  getSnapshot,
  validateLiveCheckoutSnapshot,
  verifySessionIntegrity,
  getPaymentCashSessionRequirement,
  asegurarCajaAbierta,
  canPresentPrepayment,
  closeModalIfOwned,
  modal,
  setCheckoutPresentation,
  samePresentationOwner,
  checkoutIntegrityOptions,
  hasOpenCashSession,
  buildCashNeedsOpeningError,
  getStaleSnapshotResult,
  actionContext,
  isActionCurrent = () => true,
  buildObsoleteResult = getStaleSnapshotResult
}) {
  if (!isActionCurrent()) return buildObsoleteResult();
  const snapshot = getSnapshot();
  if (expectedOwner && !ownsCheckoutSnapshot({
    snapshot,
    expectedOrderId: expectedOwner.expectedOrderId,
    expectedCheckoutAttemptId: expectedOwner.expectedCheckoutAttemptId
  })) return buildStaleCheckoutAttemptResult();

  const initialSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
  if (!isActionCurrent()) return buildObsoleteResult();
  if (initialSnapshotError) return initialSnapshotError;

  let isSessionValid = false;
  try {
    isSessionValid = await verifySessionIntegrity(checkoutIntegrityOptions);
  } catch (error) {
    const authorityResult = handlePosActorAuthorityError(error, 'checkout');
    if (authorityResult) return authorityResult;
  }
  if (!isActionCurrent()) return buildObsoleteResult();
  if (!isSessionValid) {
    const integrityFailure = useAppStore.getState().lastIntegrityFailure;
    const message = integrityFailure?.message || 'No se pudo validar la sesión para completar la venta.';
    showMessageModal(message, null, { type: 'warning' });
    return { success: false, code: integrityFailure?.code || 'SESSION_INVALID', message };
  }

  const afterSessionSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
  if (!isActionCurrent()) return buildObsoleteResult();
  if (afterSessionSnapshotError) return afterSessionSnapshotError;

  const licenseDetails = useAppStore.getState().licenseDetails;
  const { paymentMethod, requiresOpenCashSession } = getPaymentCashSessionRequirement(paymentData, licenseDetails);
  if (paymentMethod === 'credit') {
    if (!paymentData.dueDate) {
      const message = '⚠️ Fecha de vencimiento es requerida para ventas a crédito.';
      showMessageModal(message);
      return { success: false, code: 'CREDIT_DUE_DATE_REQUIRED', message };
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const dueDateStr = String(paymentData.dueDate).split('T')[0];
    if (dueDateStr < todayStr) {
      const message = '⚠️ La fecha de vencimiento no puede ser en el pasado.';
      showMessageModal(message);
      return { success: false, code: 'CREDIT_DUE_DATE_INVALID', message };
    }
  }

  const reportedBalanceDue = paymentData.saldoPendiente ?? paymentData.balanceDue ?? paymentData.balance_due;
  const reportedAmountPaid = paymentData.amountPaid ?? paymentData.amount_paid ?? paymentData.abono;
  const createsNewDebt = reportedBalanceDue !== undefined && reportedBalanceDue !== null
    ? Money.init(reportedBalanceDue).gt(0)
    : reportedAmountPaid !== undefined && reportedAmountPaid !== null
      ? Money.init(snapshot.total).gt(Money.init(reportedAmountPaid))
      : paymentMethod === 'credit';
  if (createsNewDebt && !canCreateCreditSale(actorRuntimeController.getState())) {
    const message = 'Tu usuario no tiene autorización para generar saldos pendientes mediante ventas.';
    showMessageModal(message, null, { type: 'warning' });
    return { success: false, code: 'POS_PERMISSION_DENIED:pos_credit_sales', message };
  }

  if (!requiresOpenCashSession) return { success: true, required: false, cashSession: null };

  try {
    const cashSession = await asegurarCajaAbierta?.({
      requireExplicitOpening: snapshot.origin === 'ecommerce'
    });
    if (!isActionCurrent()) return buildObsoleteResult();
    if (!hasOpenCashSession(cashSession)) throw buildCashNeedsOpeningError();
    const finalSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
    if (!isActionCurrent()) return buildObsoleteResult();
    if (finalSnapshotError) return finalSnapshotError;
    return { success: true, required: true, cashSession };
  } catch (cashError) {
    const authorityResult = handlePosActorAuthorityError(cashError, 'checkout');
    if (authorityResult) return authorityResult;

    if (cashError?.code === 'CAJA_NEEDS_OPENING') {
      if (!await canPresentPrepayment(snapshot)) return getStaleSnapshotResult();
      if (!isActionCurrent()) return buildObsoleteResult();
      const beforeQuickCajaSnapshotError = await validateLiveCheckoutSnapshot(snapshot, actionContext);
      if (!isActionCurrent()) return buildObsoleteResult();
      if (beforeQuickCajaSnapshotError) return beforeQuickCajaSnapshotError;

      const closeResult = closeModalIfOwned('payment', snapshot);
      if (closeResult.staleAttempt) return closeResult;
      modal.openModal('quickCaja');
      setCheckoutPresentation(current => samePresentationOwner(current, snapshot.presentationOwner)
        ? { ...current, phase: 'quickCaja' } : current);
      return {
        success: false,
        code: 'CAJA_NEEDS_OPENING',
        message: 'Abre la caja de esta estación antes de confirmar el pago.'
      };
    }

    const message = cashError?.message
      || 'No se pudo verificar la autoridad de caja para esta estación. No se confirmó el pago.';
    showMessageModal(message, null, {
      title: 'No se pudo verificar la caja',
      type: 'warning',
      confirmButtonText: 'Entendido'
    });
    return { success: false, code: cashError?.code || 'CASH_SESSION_UNVERIFIED', message };
  }
}
