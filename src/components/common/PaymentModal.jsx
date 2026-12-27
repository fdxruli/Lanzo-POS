import { Suspense, lazy, useState, useEffect, useCallback, useRef } from 'react';
import { Info } from 'lucide-react';
import { loadData, STORES, db } from '../../services/database';
import QuickAddCustomerModal from './QuickAddCustomerModal';
import './PaymentModal.css';
import Logger from '../../services/Logger';
import { Money } from '../../utils/moneyMath';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { orderTotals } from '../../services/sales/orderTotals';
import { isCreditPaymentMethod, isOverdueCreditNote } from '../../services/customerMessaging';
import { isMoneyInputDraft, normalizeMoneyInputDraft, parseMoneyInputDraft } from '../../utils/moneyInputDraft';
import { useAppStore } from '../../store/useAppStore';
import { FINANCIAL_DATA_AUTHORITY } from '../../services/auth/financialDataAuthority';
import { evaluatePharmacyLoyaltyAccess } from '../../services/auth/pharmacyLoyaltyAccess';
import { useActorRuntimeSnapshot } from '../../services/auth/useActorRuntimeSnapshot';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { hasSalesActorPermission } from '../../services/auth/salesPermissionPolicy';
import { getLicenseKeyFromDetails, isCloudSalesCashierEnabled } from '../../services/sync/syncConstants';
import { salesCloudCashierService } from '../../services/salesCloud/salesCloudCashierService';
import { readCashierRollbackCode } from '../../services/financial/checkoutRollbackEvidence';

const MIXED_METHODS = [['cash', 'Efectivo aplicado'], ['card', 'Tarjeta'], ['transfer', 'Transferencia']];
const EMPTY_MIXED_AMOUNTS = { cash: '', card: '', transfer: '', loyalty_wallet: '', received: '' };

const CASH_DENOMINATIONS = [20, 50, 100, 200, 500, 1000];
const LoyaltyWalletTender = lazy(() => import('./LoyaltyWalletTender').catch(() => ({ default: () => null })));
const selectCurrentOrder = (state) => (state.currentOrderId ? state.activeOrders.get(state.currentOrderId) || null : null);
const getCheckoutResultMessage = (result) => {
  if (result?.staleAttempt || result?.ignored) {
    return 'Este resultado pertenece a otro intento de cobro. Verifica el pedido activo antes de continuar.';
  }
  if (result?.success === false) {
    return result.message || result.reason || 'No se completó el cobro. Revisa el estado del pedido antes de volver a intentarlo.';
  }
  return null;
};

export default function PaymentModal({ show, onClose, onConfirm, total, checkoutOwner = null, allowMixed = false }) {
  const currentOrder = useActiveOrders(selectCurrentOrder);
  const [mixedAmounts, setMixedAmounts] = useState(EMPTY_MIXED_AMOUNTS);
  const [amountPaid, setAmountPaid] = useState('');
  const [customers, setCustomers] = useState([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState(null);
  const selectedCustomerIdRef = useRef(null);
  const mixedAmountsRef = useRef(mixedAmounts);
  selectedCustomerIdRef.current = selectedCustomerId;
  mixedAmountsRef.current = mixedAmounts;
  const [paymentMethod, setPaymentMethod] = useState('efectivo');
  const [initialPaymentMethod, setInitialPaymentMethod] = useState('efectivo');
  const [isQuickAddOpen, setIsQuickAddOpen] = useState(false);
  const [customerSearch, setCustomerSearch] = useState('');
  const [filteredCustomers, setFilteredCustomers] = useState([]);
  const [sendReceipt, setSendReceipt] = useState(true);
  const [dueDate, setDueDate] = useState('');
  const [hasOverdueCredit, setHasOverdueCredit] = useState(false);
  const [loyaltyWalletState, setLoyaltyWalletState] = useState({ loading: false, summary: null, error: false, contextKey: null });
  const [knownWalletProgramState, setKnownWalletProgramState] = useState({ status: null, contextKey: null });
  const [walletCatalog, setWalletCatalog] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [checkoutMessage, setCheckoutMessage] = useState(null);
  const activeTotals = orderTotals(currentOrder || {});
  const isEcommerceOrder = currentOrder?.origin === 'ecommerce';
  const ecommerceExpectedTotal = Number(
    currentOrder?.ecommerceCheckoutSnapshot?.expectedTotal ?? currentOrder?.expectedTotal
  );
  const ecommerceExpectedSubtotal = Number(
    currentOrder?.ecommerceCheckoutSnapshot?.expectedSubtotal ?? currentOrder?.expectedSubtotal
  );
  const ecommerceExpectedDiscount = Number(
    currentOrder?.ecommerceCheckoutSnapshot?.discountTotal ?? currentOrder?.expectedDiscountTotal
  );
  const effectiveTotal = isEcommerceOrder && Number.isFinite(ecommerceExpectedTotal)
    ? ecommerceExpectedTotal
    : Number(activeTotals.total || total || 0);
  const effectiveSubtotal = isEcommerceOrder && Number.isFinite(ecommerceExpectedSubtotal)
    ? ecommerceExpectedSubtotal
    : (activeTotals.subtotal || effectiveTotal);
  const effectiveDiscountTotal = isEcommerceOrder && Number.isFinite(ecommerceExpectedDiscount)
    ? ecommerceExpectedDiscount
    : Number(activeTotals.discountTotal || 0);
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const companyProfile = useAppStore((state) => state.companyProfile);
  const appStatus = useAppStore((state) => state.appStatus);
  const licenseStatus = useAppStore((state) => state.licenseStatus);
  const licenseValidation = useAppStore((state) => state.licenseValidation);
  const gracePeriodEnds = useAppStore((state) => state.gracePeriodEnds);
  const actor = useActorRuntimeSnapshot();
  const licenseKey = getLicenseKeyFromDetails(licenseDetails);
  const cashierAuthority = salesCloudCashierService.captureCashierAuthoritySnapshot();
  const pharmacyLoyaltyAccess = evaluatePharmacyLoyaltyAccess({
    licenseDetails,
    companyProfile,
    appStatus,
    licenseStatus,
    licenseValidation,
    gracePeriodEnds
  });
  const isOrdinaryCheckout = !isEcommerceOrder
    && !currentOrder?.ecommerceOrderId
    && !currentOrder?.layawayId
    && !currentOrder?.layaway_id
    && !currentOrder?.metadata?.layawayId
    && !currentOrder?.metadata?.layaway_id
    && !currentOrder?.directPartialInventoryAuthorization
    && !currentOrder?.direct_partial_inventory_authorization
    && !currentOrder?.tableData
    && !['table', 'restaurant', 'dine_in'].includes(String(currentOrder?.orderType || '').toLowerCase());
  const isStandardCashier = allowMixed && isOrdinaryCheckout;
  const canQueryLoyaltyWallet = Boolean(
    show && selectedCustomerId && isStandardCashier
    && cashierAuthority?.dataAuthority === FINANCIAL_DATA_AUTHORITY.CLOUD
    && isCloudSalesCashierEnabled(licenseDetails)
    && hasSalesActorPermission(actor, 'pos')
  );
  const walletContextKey = JSON.stringify([
    licenseDetails?.license_id || licenseDetails?.licenseId || licenseKey,
    licenseKey,
    licenseDetails?.plan_code || licenseDetails?.plan?.code || null,
    canQueryLoyaltyWallet,
    selectedCustomerId,
    actor.status,
    actor.actorKey,
    actor.sessionId,
    actor.generation,
    actor.tenant?.opaqueId,
    actor.tenant?.databaseName,
    [...(actor.permissions || [])].sort()
  ]);
  const loyaltyWallet = loyaltyWalletState.contextKey === walletContextKey
    ? loyaltyWalletState
    : { loading: canQueryLoyaltyWallet, summary: null, error: false };
  // Wallet eligibility is Cloud-only. Do not put this module in the offline
  // POS startup closure; a failed download disables wallet, not external tender.
  const walletCartFingerprint = walletCatalog?.api?.getLoyaltyCartFingerprint(currentOrder) ?? null;
  const walletCatalogScope = JSON.stringify([walletContextKey, walletCartFingerprint]);
  const readWalletCatalog = (order, handle, api) => api.readLoyaltyCartCatalogEvidence({
    order,
    readProduct: id => loadData(STORES.MENU, id),
    readBatch: id => loadData(STORES.PRODUCT_BATCHES, id),
    assertCurrent: () => handle.assertCurrent('pos')
  });
  useEffect(() => {
    if (!canQueryLoyaltyWallet || paymentMethod !== 'mixed' || walletCatalog?.scope === walletCatalogScope) return undefined;
    let current = true;
    let api;
    let scope = walletCatalogScope;
    import('../../services/salesCloud/loyaltyWalletEligibility').then(module => {
      if (!current) return null;
      api = module;
      scope = JSON.stringify([walletContextKey, api.getLoyaltyCartFingerprint(currentOrder)]);
      const handle = actorRuntimeController.capture('pos');
      return readWalletCatalog(currentOrder, handle, api);
    }).then(evidence => {
      if (current) setWalletCatalog({ scope, api, evidence });
    }).catch(() => {
      if (current) setWalletCatalog({ scope, api, evidence: null });
    });
    return () => { current = false; };
    // Scope binds actor, customer, license and cart eligibility fields.
  }, [canQueryLoyaltyWallet, paymentMethod, walletContextKey, walletCatalogScope]); // eslint-disable-line react-hooks/exhaustive-deps
  const catalogCurrent = walletCatalog?.scope === walletCatalogScope;
  const walletEligibility = catalogCurrent && walletCatalog.api
    ? walletCatalog.api.calculateLoyaltyWalletEligibility({
      order: currentOrder, summary: loyaltyWallet.summary, catalogEvidence: walletCatalog.evidence
    })
    : { allowed: false, maximumCents: 0, message: catalogCurrent
      ? 'No se pudo cargar el monedero. Los demás medios siguen disponibles.'
      : 'Verificando productos del carrito para el monedero…' };
  const reportLoyaltyWallet = useCallback((next) => {
    setLoyaltyWalletState({ ...next, contextKey: walletContextKey });
    if (next?.summary?.success === true) {
      const rawStatus = String(next.summary.program_status || '').toLowerCase();
      const status = next.summary.available === false || rawStatus === 'draft' || rawStatus === 'closed'
        ? 'disabled'
        : rawStatus === 'active'
          ? 'active'
          : rawStatus === 'suspended'
            ? 'suspended'
            : null;
      setKnownWalletProgramState({ status, contextKey: walletContextKey });
    } else if (next?.error === true) {
      setKnownWalletProgramState({ status: null, contextKey: walletContextKey });
    }
  }, [walletContextKey]);

  useEffect(() => {
    if (!canQueryLoyaltyWallet) {
      setLoyaltyWalletState({ loading: false, summary: null, error: false, contextKey: walletContextKey });
    }
    setMixedAmounts((previous) => previous.loyalty_wallet
      ? { ...previous, loyalty_wallet: '' }
      : previous);
  }, [canQueryLoyaltyWallet, walletContextKey]);

  useEffect(() => {
    if (!walletEligibility.allowed && mixedAmounts.loyalty_wallet) {
      setMixedAmounts((previous) => previous.loyalty_wallet
        ? { ...previous, loyalty_wallet: '' }
        : previous);
    }
  }, [mixedAmounts.loyalty_wallet, walletEligibility.allowed]);

  useEffect(() => {
    if (show) {
      loadData(STORES.CUSTOMERS).then((customerData) => setCustomers(customerData || []));
      if (!isCreditPaymentMethod(paymentMethod)) setAmountPaid(Money.toNumber(Money.init(effectiveTotal)).toFixed(2).toString());
      else setAmountPaid('');
    } else {
      setAmountPaid('');
      setMixedAmounts(EMPTY_MIXED_AMOUNTS);
      setSelectedCustomerId(null);
      selectedCustomerIdRef.current = null;
      setCustomerSearch('');
      setFilteredCustomers([]);
      setPaymentMethod('efectivo');
      setInitialPaymentMethod('efectivo');
      setSendReceipt(true);
      setIsSubmitting(false);
      setDueDate('');
      setHasOverdueCredit(false);
      setLoyaltyWalletState({ loading: false, summary: null, error: false, contextKey: null });
      setKnownWalletProgramState({ status: null, contextKey: null });
      setWalletCatalog(null);
      setIsQuickAddOpen(false);
      setCheckoutMessage(null);
    }
  }, [show, effectiveTotal, paymentMethod]);

  const handleRequestClose = useCallback(async () => {
    if (isSubmitting) return;
    try {
      const result = checkoutOwner ? await onClose(checkoutOwner) : await onClose();
      setCheckoutMessage(getCheckoutResultMessage(result));
    } catch (error) {
      Logger.error('Error al cerrar intento de pago:', error);
      setCheckoutMessage(error?.message || 'No se pudo cerrar este intento. Verifica su estado antes de continuar.');
    }
  }, [checkoutOwner, isSubmitting, onClose]);

  useEffect(() => {
    if (typeof window === 'undefined' || !show || isSubmitting || isQuickAddOpen) return undefined;
    const handleEscape = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      void handleRequestClose();
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [show, isSubmitting, isQuickAddOpen, handleRequestClose]);

  useEffect(() => {
    if (show && isCreditPaymentMethod(paymentMethod) && selectedCustomerId) {
      const checkOverdue = async () => {
        try {
          const customerSales = await db.table(STORES.SALES).where('customerId').equals(selectedCustomerId).toArray();
          const todayStr = new Date().toISOString().split('T')[0];
          setHasOverdueCredit(customerSales.some((sale) => isOverdueCreditNote(sale, todayStr)));
        } catch (error) {
          Logger.error('Error al verificar morosidad:', error);
          setHasOverdueCredit(false);
        }
      };
      checkOverdue();
    } else {
      setHasOverdueCredit(false);
    }
  }, [show, paymentMethod, selectedCustomerId]);

  const safeTotal = Money.init(effectiveTotal);
  const canUseMixed = allowMixed && currentOrder?.origin !== 'ecommerce' && !currentOrder?.ecommerceOrderId;
  const isMixed = paymentMethod === 'mixed';
  const canRedeemWallet = canQueryLoyaltyWallet && walletEligibility.allowed;
  const mixedDrafts = MIXED_METHODS.map(([method]) => ({
    method, ...parseMoneyInputDraft(mixedAmounts[method], { allowEmpty: true })
  }));
  const walletDraft = parseMoneyInputDraft(mixedAmounts.loyalty_wallet, { allowEmpty: true });
  const mixedWallet = walletDraft.cents ?? 0;
  const mixedApplied = mixedDrafts.reduce((sum, draft) => sum + (draft.cents ?? 0), mixedWallet);
  const mixedCash = mixedDrafts.find((draft) => draft.method === 'cash')?.cents ?? 0;
  const mixedReceivedDraft = parseMoneyInputDraft(mixedAmounts.received, { allowEmpty: true });
  const mixedReceived = mixedAmounts.received.trim() ? mixedReceivedDraft.cents : mixedCash;
  const mixedChange = mixedCash > 0 && mixedReceived !== null ? Math.max(0, mixedReceived - mixedCash) : 0;
  const validMixed = canUseMixed && mixedApplied === Money.toCents(safeTotal)
    && mixedDrafts.every(draft => draft.status === 'valid')
    && mixedDrafts.filter(draft => draft.cents > 0).length + Number(mixedWallet > 0) >= 2
    && (!mixedAmounts.loyalty_wallet.trim() || walletDraft.status === 'valid')
    && (mixedWallet === 0 || (canRedeemWallet && mixedWallet <= walletEligibility.maximumCents))
    && (mixedCash === 0 || (mixedReceivedDraft.status === 'valid' && mixedReceived !== null && mixedReceived >= mixedCash));
  const isEfectivo = paymentMethod === 'efectivo';
  const isFiado = isCreditPaymentMethod(paymentMethod);
  const isTarjeta = paymentMethod === 'tarjeta';
  const isTransferencia = paymentMethod === 'transferencia';
  const isDirectNonCash = isTarjeta || isTransferencia;
  const paidDraft = parseMoneyInputDraft(amountPaid, { allowEmpty: isFiado });
  const isAmountValid = paidDraft.status !== 'invalid' && paidDraft.cents !== null;
  const safePaid = Money.fromCents(paidDraft.cents ?? 0);
  const hasInitialCreditPayment = isFiado && safePaid.gt(0);
  const change = isEfectivo ? Money.subtract(safePaid, safeTotal) : Money.init('0');
  const safeChange = change.gte(0) ? change : Money.init('0');
  const saldoPendiente = isFiado ? Money.subtract(safeTotal, safePaid) : Money.init('0');
  const knownWalletProgramStatus = knownWalletProgramState.contextKey === walletContextKey
    ? knownWalletProgramState.status
    : null;
  const showFiadoLoyaltyNotice = Boolean(
    show
    && isFiado
    && saldoPendiente.gt(0)
    && isOrdinaryCheckout
    && pharmacyLoyaltyAccess.isEligible
    && cashierAuthority?.dataAuthority === FINANCIAL_DATA_AUTHORITY.CLOUD
    && hasSalesActorPermission(actor, 'pos')
    && knownWalletProgramStatus !== 'disabled'
  );
  const fiadoLoyaltyNoticeText = knownWalletProgramStatus === 'active'
    ? 'Esta venta no acumula puntos del monedero.'
    : 'Si utilizas el monedero, las ventas fiadas no acumulan puntos.';
  const currentCustomer = customers.find((customer) => customer.id === selectedCustomerId);
  const limit = Money.init(currentCustomer?.creditLimit || 0);
  const currentDebt = Money.init(currentCustomer?.debt || 0);
  const projectedDebt = Money.add(currentDebt, saldoPendiente);
  const isOverLimit = isFiado && saldoPendiente.gt(0) && currentCustomer && (limit.eq(0) || projectedDebt.gt(limit));
  const limitMessage = limit.eq(0) ? 'Este cliente no tiene crédito autorizado.' : `Excede el límite de crédito ($${Money.toNumber(limit)}). Deuda final $${Money.toNumber(projectedDebt)}.`;
  const todayStr = new Date().toISOString().split('T')[0];
  const requiresDueDate = isFiado && saldoPendiente.gt(0);
  const isDueDateValid = !requiresDueDate || Boolean(dueDate && dueDate >= todayStr);
  const canConfirm = isMixed ? validMixed : isAmountValid && (
    isEfectivo
      ? safePaid.gte(safeTotal)
      : isDirectNonCash
        ? safePaid.eq(safeTotal)
        : selectedCustomerId !== null && safePaid.lte(safeTotal) && !isOverLimit && isDueDateValid
  );

  const handleAmountChange = (event) => {
    const val = event.target.value;
    if (isMoneyInputDraft(val)) setAmountPaid(val);
  };

  const handleDenominationClick = (amount) => {
    const added = Money.init(amount);
    setAmountPaid(Money.toExactString(safePaid.eq(safeTotal) ? added : Money.add(safePaid, added)));
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!canConfirm || isSubmitting || submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);

    try {
      let walletActorHandle = null;
      if (isMixed && mixedWallet > 0) {
        if (!catalogCurrent || !walletCatalog?.api) throw new Error('No se pudo validar el carrito para el monedero.');
        const { calculateLoyaltyWalletEligibility, getLoyaltyCartFingerprint } = walletCatalog.api;
        const customerIdAtStart = selectedCustomerId;
        const cartAtStart = currentOrder;
        const cartFingerprintAtStart = getLoyaltyCartFingerprint(cartAtStart);
        const walletAmountAtStart = mixedWallet;
        const readLiveOrder = () => {
          const latestOrderState = typeof useActiveOrders.getState === 'function'
            ? useActiveOrders.getState()
            : null;
          return latestOrderState
            ? (latestOrderState.currentOrderId
              ? latestOrderState.activeOrders?.get(latestOrderState.currentOrderId) || null
              : null)
            : currentOrder;
        };
        const latestLicenseDetails = typeof useAppStore.getState === 'function'
          ? (useAppStore.getState()?.licenseDetails || licenseDetails)
          : licenseDetails;
        const latestLicenseKey = getLicenseKeyFromDetails(latestLicenseDetails);
        const latestCashierAuthority = salesCloudCashierService.captureCashierAuthoritySnapshot({
          licenseDetails: latestLicenseDetails
        });
        if (!customerIdAtStart || !latestLicenseKey || latestLicenseKey !== licenseKey
            || !isCloudSalesCashierEnabled(latestLicenseDetails)
            || latestCashierAuthority?.dataAuthority !== FINANCIAL_DATA_AUTHORITY.CLOUD) {
          throw new Error('No se pudo validar la autoridad Cloud del monedero. El pedido no se envió; conserva efectivo, tarjeta o transferencia.');
        }
        walletActorHandle = actorRuntimeController.capture('pos');
        const currentWalletActor = walletActorHandle.assertCurrent('pos');
        if (!hasSalesActorPermission(currentWalletActor, 'pos')) {
          throw new Error('La autorización POS cambió. El pedido no se envió; vuelve a validar el medio de pago.');
        }

        const liveOrder = readLiveOrder();
        if (!liveOrder || getLoyaltyCartFingerprint(liveOrder) !== cartFingerprintAtStart) {
          throw new Error('El carrito cambió mientras se validaba el monedero. Revisa los importes y vuelve a confirmar.');
        }
        const liveCustomerId = selectedCustomerIdRef.current;
        const liveWalletAmount = parseMoneyInputDraft(mixedAmountsRef.current.loyalty_wallet, { allowEmpty: true }).cents ?? 0;
        if (liveCustomerId !== customerIdAtStart || liveWalletAmount !== walletAmountAtStart) {
          throw new Error('El cliente o el monto del monedero cambió durante la validación. Revisa el pago y vuelve a confirmar.');
        }

        const { getLoyaltyCustomerSummary } = await import('../../services/salesCloud/loyaltyWalletRepository');
        walletActorHandle.assertCurrent('pos');
        const currentSummary = await getLoyaltyCustomerSummary({
          licenseKey: latestLicenseKey,
          customerId: customerIdAtStart,
          actorHandle: walletActorHandle
        });
        walletActorHandle.assertCurrent('pos');
        const currentCatalog = await readWalletCatalog(cartAtStart, walletActorHandle, walletCatalog.api);
        walletActorHandle.assertCurrent('pos');
        const orderAfterSummary = readLiveOrder();
        const latestLicenseAfterSummary = typeof useAppStore.getState === 'function'
          ? (useAppStore.getState()?.licenseDetails || licenseDetails)
          : licenseDetails;
        const latestAuthorityAfterSummary = salesCloudCashierService.captureCashierAuthoritySnapshot({
          licenseDetails: latestLicenseAfterSummary
        });
        const finalWalletAmount = parseMoneyInputDraft(mixedAmountsRef.current.loyalty_wallet, { allowEmpty: true }).cents ?? 0;
        if (selectedCustomerIdRef.current !== customerIdAtStart || finalWalletAmount !== walletAmountAtStart
            || getLicenseKeyFromDetails(latestLicenseAfterSummary) !== latestLicenseKey
            || !isCloudSalesCashierEnabled(latestLicenseAfterSummary)
            || latestAuthorityAfterSummary?.dataAuthority !== FINANCIAL_DATA_AUTHORITY.CLOUD
            || !orderAfterSummary
            || getLoyaltyCartFingerprint(orderAfterSummary) !== cartFingerprintAtStart) {
          throw new Error('El carrito o el cliente cambió durante la validación. Revisa el pago y vuelve a confirmar.');
        }
        const currentEligibility = calculateLoyaltyWalletEligibility({ order: orderAfterSummary, summary: currentSummary, catalogEvidence: currentCatalog });
        if (!currentEligibility.allowed || walletAmountAtStart > currentEligibility.maximumCents) {
          throw new Error(currentEligibility.message
            || `El canje supera el máximo actualizado de $${Money.toExactString(Money.fromCents(currentEligibility.maximumCents))} MXN. Reduce el monto o usa otro medio de pago.`);
        }
      }
      const amountToRecord = isDirectNonCash || isMixed ? safeTotal : safePaid;
      const asAmount = cents => Money.toExactString(Money.fromCents(cents));
      const mixedPayments = isMixed ? [...mixedDrafts, { method: 'loyalty_wallet', cents: mixedWallet }].filter(draft => draft.cents > 0).map(({ method, cents }) => ({
        method,
        amount: asAmount(cents),
        receivedAmount: asAmount(method === 'cash' ? mixedReceived : cents),
        changeAmount: asAmount(method === 'cash' ? mixedChange : 0)
      })) : null;
      const paymentData = {
        amountPaid: Money.toExactString(amountToRecord),
        receivedAmount: isEfectivo || (hasInitialCreditPayment && initialPaymentMethod === 'efectivo') ? Money.toExactString(safePaid) : null,
        changeAmount: isMixed ? asAmount(mixedChange) : isEfectivo ? Money.toExactString(safeChange) : '0',
        ...(mixedPayments ? { payments: mixedPayments, ordinaryCloudMixed: true } : {}),
        customerId: selectedCustomerId,
        paymentMethod: isFiado && saldoPendiente.eq(0) ? initialPaymentMethod : paymentMethod,
        initialPaymentMethod: hasInitialCreditPayment && saldoPendiente.gt(0) ? initialPaymentMethod : null,
        saldoPendiente: Money.toExactString(saldoPendiente),
        sendReceipt,
        dueDate: requiresDueDate && dueDate ? new Date(dueDate).toISOString() : null,
        subtotal: effectiveSubtotal,
        discountTotal: effectiveDiscountTotal,
        discount_total: effectiveDiscountTotal,
        saleDiscount: activeTotals.saleDiscount || null,
        discount: activeTotals.saleDiscount || null
      };
      walletActorHandle?.assertCurrent('pos');
      const result = checkoutOwner
        ? await onConfirm(paymentData, checkoutOwner)
        : await onConfirm(paymentData);
      setCheckoutMessage(getCheckoutResultMessage(result));
    } catch (error) {
      Logger.error('Error al procesar pago:', error);
      if (readCashierRollbackCode(error) === 'LOYALTY_REDEMPTION_LIMIT_EXCEEDED') {
        setCheckoutMessage('Cloud rechazó y revirtió el canje. El pedido sigue protegido por FIN01; recupera el intento y luego reduce el monto del monedero o usa efectivo, tarjeta o transferencia.');
      } else {
        setCheckoutMessage(error?.message || 'No se pudo confirmar el pago. Verifica su estado antes de continuar.');
      }
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleCustomerSearch = (event) => {
    const query = event.target.value;
    setCustomerSearch(query);
    setSelectedCustomerId(null);
    selectedCustomerIdRef.current = null;
    setMixedAmounts((previous) => ({ ...previous, loyalty_wallet: '' }));
    setLoyaltyWalletState({ loading: false, summary: null, error: false, contextKey: null });
    setKnownWalletProgramState({ status: null, contextKey: null });
    if (query.trim().length > 2) {
      setFilteredCustomers(customers.filter((customer) => customer.name.toLowerCase().includes(query.toLowerCase()) || customer.phone.includes(query)));
    } else {
      setFilteredCustomers([]);
    }
  };

  const handleCustomerClick = (customer) => {
    if (selectedCustomerId !== customer.id) {
      setMixedAmounts((previous) => ({ ...previous, loyalty_wallet: '' }));
      setLoyaltyWalletState({ loading: false, summary: null, error: false, contextKey: null });
      setKnownWalletProgramState({ status: null, contextKey: null });
    }
    selectedCustomerIdRef.current = customer.id;
    setSelectedCustomerId(customer.id);
    setCustomerSearch(`${customer.name} - ${customer.phone}`);
    setFilteredCustomers([]);
  };

  const handleQuickCustomerSaved = (newCustomer) => {
    setCustomers((prev) => [...prev.filter((customer) => customer.id !== newCustomer.id), newCustomer]);
    handleCustomerClick(newCustomer);
    setIsQuickAddOpen(false);
  };

  const handlePaymentMethodChange = (method) => {
    setPaymentMethod(method);
    if (method !== 'mixed') setMixedAmounts(EMPTY_MIXED_AMOUNTS);
    if (method !== 'mixed') setLoyaltyWalletState({ loading: false, summary: null, error: false, contextKey: null });
    setInitialPaymentMethod('efectivo');
    if (method === 'fiado') {
      setAmountPaid('');
      const defaultDate = new Date();
      defaultDate.setDate(defaultDate.getDate() + 15);
      setDueDate(defaultDate.toISOString().split('T')[0]);
    } else {
      setAmountPaid(Money.toNumber(safeTotal).toFixed(2).toString());
      setDueDate('');
      setHasOverdueCredit(false);
    }
  };

  if (!show) return null;

  return (
    <>
      <div id="payment-modal" className="modal" style={{ display: 'flex' }}>
        <div className="modal-content">
          <h2 className="modal-title">Procesar Pago</h2>
          <form onSubmit={handleSubmit}>
            <div className="payment-grid">
              <div className="payment-col-left">
                <div className="payment-details">
                  <p className="payment-label">Total a Pagar:</p>
                  <p id="payment-total" className="payment-total">${Money.toNumber(safeTotal)}</p>
                  {effectiveDiscountTotal > 0 && <p className="payment-label">Incluye descuento: -${effectiveDiscountTotal.toFixed(2)}</p>}
                  {checkoutMessage && <p className="ui-inline-error payment-inline-message" role="alert" aria-live="assertive">{checkoutMessage}</p>}

                  <div className="form-group">
                    <div id="payment-method-label" className="form-label">Método de Pago:</div>
                    <div className="payment-method-selector" role="group" aria-labelledby="payment-method-label">
                      <button type="button" className={`btn-method ${isEfectivo ? 'active' : ''}`} aria-pressed={isEfectivo} disabled={isSubmitting} onClick={() => handlePaymentMethodChange('efectivo')}>Efectivo</button>
                      {canUseMixed && <button type="button" className={`btn-method ${isMixed ? 'active' : ''}`} aria-pressed={isMixed} disabled={isSubmitting} onClick={() => handlePaymentMethodChange('mixed')}>Mixto</button>}
                      <button type="button" className={`btn-method ${isTarjeta ? 'active' : ''}`} aria-pressed={isTarjeta} disabled={isSubmitting} onClick={() => handlePaymentMethodChange('tarjeta')}>Tarjeta</button>
                      <button type="button" className={`btn-method ${isTransferencia ? 'active' : ''}`} aria-pressed={isTransferencia} disabled={isSubmitting} onClick={() => handlePaymentMethodChange('transferencia')}>Transferencia</button>
                      <button type="button" className={`btn-method ${isFiado ? 'active' : ''}`} aria-pressed={isFiado} disabled={isSubmitting} onClick={() => handlePaymentMethodChange('fiado')}>Fiado</button>
                    </div>
                  </div>

                  {isFiado && (
                    <div className="form-group payment-form-group-spaced">
                      <label className="form-label" htmlFor="due-date-input">Fecha de Vencimiento:</label>
                      <input id="due-date-input" type="date" className="form-input payment-date-input" value={dueDate} min={requiresDueDate ? todayStr : undefined} onChange={(event) => setDueDate(event.target.value)} required={requiresDueDate} />
                      {requiresDueDate && dueDate && dueDate < todayStr && <p className="ui-inline-error payment-inline-message">La fecha de vencimiento no puede ser menor a la actual.</p>}
                    </div>
                  )}

                  {isFiado && hasOverdueCredit && <div className="ui-alert ui-alert--warning payment-alert"><span>Atención: este cliente tiene saldos vencidos anteriores.</span></div>}

                  <div className="form-group customer-search-wrapper payment-form-group-spaced">
                    <label className="form-label" htmlFor="sale-customer-input">{isFiado ? 'Asignar a Cliente (Obligatorio):' : 'Asignar a Cliente (Opcional):'}</label>
                    <input className="form-input" id="sale-customer-input" type="text" placeholder="Buscar por nombre o teléfono. Introduce minumo 3 letras" value={customerSearch} onChange={handleCustomerSearch} autoComplete="off" />
                    {filteredCustomers.length > 0 && <div className="customer-search-results">{filteredCustomers.slice(0, 5).map((customer) => <div key={customer.id} className="customer-result-item" onClick={() => handleCustomerClick(customer)}>{customer.name} ({customer.phone})</div>)}</div>}
                    <button type="button" className="btn-quick-add" onClick={() => setIsQuickAddOpen(true)}>+ Nuevo Cliente</button>
                  </div>

                  <div className="form-group-checkbox payment-form-group-spaced"><input id="send-receipt-ticket" type="checkbox" checked={sendReceipt} onChange={(event) => setSendReceipt(event.target.checked)} /><label htmlFor="send-receipt-ticket">Ofrecer comprobante como imagen al terminar</label></div>
                </div>
              </div>

              <div className="payment-col-right">
                {isDirectNonCash && (
                  <div className="payment-method-summary" role="status" aria-live="polite">
                    <strong>Pago con {isTarjeta ? 'Tarjeta' : 'Transferencia'}</strong>
                    <span>Total a cobrar: ${Money.toNumber(safeTotal).toFixed(2)}</span>
                    <span>Saldo pendiente: $0.00</span>
                    <p>Registra el pago externo que confirmas recibido. LANZO POS no procesa cargos bancarios.</p>
                  </div>
                )}
                <div className="payment-details">
                  {isMixed && (
                    <fieldset disabled={isSubmitting}>
                      <legend>Importes por medio de pago</legend>
                      {MIXED_METHODS.map(([method, label]) => (
                        <label key={method} className="payment-input-label">
                          {label}
                          <input className="payment-input" inputMode="decimal" value={mixedAmounts[method]}
                            onChange={event => setMixedAmounts(previous => ({ ...previous, [method]: event.target.value }))} />
                        </label>
                      ))}
                      {canQueryLoyaltyWallet && <Suspense fallback={<p role="status">Consultando monedero…</p>}>
                        <LoyaltyWalletTender
                          key={walletContextKey}
                          licenseKey={licenseKey}
                          customerId={selectedCustomerId}
                          customerName={currentCustomer?.name}
                          eligibility={walletEligibility}
                          value={mixedAmounts.loyalty_wallet}
                          onChange={(value) => setMixedAmounts((previous) => ({ ...previous, loyalty_wallet: value }))}
                          onSummaryChange={reportLoyaltyWallet}
                        />
                      </Suspense>}
                      {mixedCash > 0 && (
                        <label className="payment-input-label">
                          Efectivo recibido
                          <input className="payment-input" inputMode="decimal" value={mixedAmounts.received}
                            onChange={event => setMixedAmounts(previous => ({ ...previous, received: event.target.value }))} />
                        </label>
                      )}
                      <p>Aplica el total en dos o más medios. Confirma los pagos electrónicos recibidos.</p>
                      <p>Aplicado: ${Money.toExactString(Money.fromCents(mixedApplied))} · Cambio: ${Money.toExactString(Money.fromCents(mixedChange))}</p>
                    </fieldset>
                  )}
                  {!isMixed && !isDirectNonCash && <>
                    <label className="payment-input-label" htmlFor="payment-amount">{isEfectivo ? 'Monto Recibido:' : 'Abono (Opcional):'}</label>
                    <input className="payment-input" id="payment-amount" type="text" inputMode="decimal" value={amountPaid} onChange={handleAmountChange} onBlur={() => { const normalized = normalizeMoneyInputDraft(amountPaid, { allowEmpty: isFiado }); if (normalized !== null) setAmountPaid(normalized); }} onFocus={(event) => event.target.select()} required={isEfectivo} autoFocus={isEfectivo} aria-invalid={(amountPaid !== '' && !isAmountValid) || (isFiado && safePaid.gt(safeTotal))} aria-describedby={amountPaid !== '' && !isAmountValid ? 'payment-amount-error' : isFiado && safePaid.gt(safeTotal) ? 'payment-advance-error' : undefined} />
                    {amountPaid !== '' && !isAmountValid && <p id="payment-amount-error" className="ui-inline-error payment-inline-message" role="alert">Escribe un monto válido con hasta dos decimales.</p>}
                  </>}

                  {hasInitialCreditPayment && <div className="form-group payment-initial-payment-method"><label className="form-label" htmlFor="initial-payment-method">Método del abono inicial:</label><select id="initial-payment-method" className="form-input" value={initialPaymentMethod} onChange={(event) => setInitialPaymentMethod(event.target.value)}><option value="efectivo">Efectivo</option><option value="tarjeta">Tarjeta</option><option value="transferencia">Transferencia</option></select><p className="ui-inline-help payment-inline-message payment-inline-message--helper">Solo efectivo se reflejará en caja.</p></div>}

                  {isEfectivo && <div className="quick-cash-options">{CASH_DENOMINATIONS.map((amount) => <button key={amount} type="button" className="btn-cash-option" onClick={() => handleDenominationClick(amount)}>${amount}</button>)}<button type="button" className="btn-cash-option btn-cash-option-exact" onClick={() => setAmountPaid(Money.toNumber(safeTotal).toFixed(2).toString())}>Exacto (${Money.toNumber(safeTotal).toFixed(2)})</button></div>}

                  {isMixed ? null : isEfectivo ? <><p className="payment-label">Cambio:</p><p id="payment-change" className="payment-change">${Money.toNumber(safeChange).toFixed(2)}</p></> : <><p className="payment-label">Saldo Pendiente:</p><p id="payment-change" className="payment-saldo">${Money.toNumber(saldoPendiente).toFixed(2)}</p>{showFiadoLoyaltyNotice && <div className="ui-alert ui-alert--info payment-alert payment-loyalty-credit-notice" role="note"><Info size={16} className="ui-alert__icon" aria-hidden="true" /><p className="ui-alert__text">{fiadoLoyaltyNoticeText}</p></div>}{isFiado && currentCustomer && <div className={`ui-alert ${isOverLimit ? 'ui-alert--danger' : 'ui-alert--success'} payment-alert ${!isOverLimit ? 'payment-credit-available' : ''}`}>{isOverLimit ? <><span>Crédito insuficiente</span><p className="ui-alert__text">{limitMessage}</p></> : saldoPendiente.eq(0) ? <span>Pago completo: no genera deuda nueva.</span> : <><span>Crédito disponible:</span><strong>${Money.toNumber(Money.subtract(limit, projectedDebt)).toFixed(2)}</strong></>}</div>}{isFiado && safePaid.gt(safeTotal) && <p id="payment-advance-error" className="ui-inline-error payment-inline-message">El abono inicial no puede ser mayor al total.</p>}</>}
                </div>

                <div className="payment-actions">
                  <button id="confirm-payment-btn" className="ui-button ui-button--success payment-confirm-button" type="submit" disabled={!canConfirm || isSubmitting}>{isSubmitting ? 'Procesando...' : 'Confirmar Pago'}</button>
                  <button id="cancel-payment-btn" className="ui-button ui-button--ghost payment-cancel-button" type="button" onClick={handleRequestClose} disabled={isSubmitting}>Cancelar</button>
                </div>
              </div>
            </div>
          </form>
        </div>
      </div>
      {isQuickAddOpen && <QuickAddCustomerModal show={true} creditMode={isFiado} minimumCreditLimit={Money.toNumber(saldoPendiente.gt(0) ? saldoPendiente : Money.init(0))} onClose={() => setIsQuickAddOpen(false)} onCustomerSaved={handleQuickCustomerSaved} />}
    </>
  );
}
