import { usePublishBotScreen } from '../hooks/useBotScreenContext';
// src/pages/CustomersPage.jsx
import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { AlertTriangle } from 'lucide-react';
import CustomerForm from '../components/customers/CustomerForm';
import CustomerList from '../components/customers/CustomerList';
import HistoricalCreditImport from '../components/customers/HistoricalCreditImport';
import CustomerMessageTemplatesSettings from '../components/settings/CustomerMessageTemplatesSettings';
import CustomerMessageAutomationSettings from '../components/settings/CustomerMessageAutomationSettings';
import CustomerMessagingProShowcase from '../components/customers/CustomerMessagingProShowcase';
import PurchaseHistoryModal from '../components/customers/PurchaseHistoryModal';
import AbonoModal from '../components/customers/AbonoModal';
import LayawayModal from '../components/customers/LayawayModal';
import { useCaja } from '../hooks/useCaja';
import { showConfirmModal, showMessageModal } from '../services/utils';
import { useAppStore } from '../store/useAppStore';
import { evaluatePharmacyLoyaltyAccess } from '../services/auth/pharmacyLoyaltyAccess';
import Logger from '../services/Logger';
import { useSearchParams } from 'react-router-dom';
import {
  customerCreditRepository,
  CUSTOMER_CREDIT_CLOUD_OFFLINE_MESSAGE,
  CUSTOMER_PAYMENT_PERMISSION_DENIED_MESSAGE
} from '../services/customerCredit/customerCreditRepository';
import { cashRepository } from '../services/cash/cashRepository';
import { db } from '../services/db/dexie';
import { loadData, STORES, DB_ERROR_CODES } from '../services/database';
import { customerRepository } from '../services/customers/customerRepository';
import { getSafeCustomerDebt } from '../utils/customerUtils';
import {
  buildAccountStatementMessagePayload,
  buildPaymentMessagePayload,
  createFinancialNotificationResult,
  formatMoneyValue,
  hasConfirmedPaymentReceipt,
  notificationNotRequested,
  prepareCustomerMessageOutbox,
  selectCreditNotes,
  showCustomerMessageOutboxModal
} from '../services/customerMessaging';
import {
  getCustomerMessageReminderErrorCopy,
  getCustomerMessagingLicenseEligibility,
  isCloudCustomerMessagingEnabled,
  listCustomerMessageReminders,
  cancelCustomerMessageReminder,
  rescheduleCustomerMessageReminder,
  scheduleCustomerMessageReminder
} from '../services/customerMessaging';
import {
  canPerformRefunds,
  getSalesActorIdentity
} from '../services/auth/salesPermissionPolicy';
import { useActorRuntimeSnapshot } from '../services/auth/useActorRuntimeSnapshot';
import { useSettingsAccess } from '../services/auth/useSettingsAccess';
import { assertLocalTransactionAllowed, isFreeLicense } from '../store/slices/license/licenseGuards';
import './CustomersPage.css';

const PAGE_SIZE = 50;

const CUSTOMER_TABS = Object.freeze([
  Object.freeze({ key: 'add', label: 'Agregar cliente' }),
  Object.freeze({ key: 'list', label: 'Lista de clientes' }),
  Object.freeze({ key: 'message-config', label: 'Configuración de mensajes', proFeature: true }),
  Object.freeze({ key: 'reminders', label: 'Recordatorios y sincronización', proFeature: true })
]);

const BLOCKED_LICENSE_LIFECYCLE_STATES = new Set([
  'expired',
  'administratively_blocked',
  'cancelled',
  'revoked',
  'suspended',
  'blocked'
]);

const getCustomerPlanCode = (licenseDetails = {}) => String(
  licenseDetails?.effective_plan_code
  || licenseDetails?.plan_code
  || licenseDetails?.details?.plan_code
  || licenseDetails?.plan?.code
  || licenseDetails?.subscription_plan
  || licenseDetails?.product_code
  || ''
).trim().toLowerCase();

const resolveCustomerTab = (requestedTab, customerMessagingTabsAvailable) => {
  const requested = requestedTab || 'list';
  const selectedTab = CUSTOMER_TABS.find((tab) => tab.key === requested);

  if (!selectedTab || (selectedTab.proFeature && !customerMessagingTabsAvailable)) return 'list';
  return requested;
};

const mergeUniqueCustomers = (currentCustomers, nextCustomers) => {
  const seenIds = new Set(currentCustomers.map(customer => customer.id));

  const uniqueNextCustomers = nextCustomers.filter(customer => {
    if (!customer?.id || seenIds.has(customer.id)) return false;
    seenIds.add(customer.id);
    return true;
  });

  return [...currentCustomers, ...uniqueNextCustomers];
};

const reminderBelongsToCustomer = (reminder, customerId) => (
  String(reminder?.customer_id || '') === String(customerId || '')
);

const isCurrentCustomerReminder = (reminder) => reminder?.status !== 'cancelado';

const selectCustomerReminder = (reminders, customerId) => {
  const customerReminders = (Array.isArray(reminders) ? reminders : [])
    .filter((reminder) => reminderBelongsToCustomer(reminder, customerId));

  return customerReminders.find(isCurrentCustomerReminder) || customerReminders[0] || null;
};

const upsertCustomerReminder = (reminders, nextReminder) => {
  if (!nextReminder?.id) return reminders;

  const withoutNextReminder = (Array.isArray(reminders) ? reminders : [])
    .filter((reminder) => reminder.id !== nextReminder.id);

  return [nextReminder, ...withoutNextReminder];
};

export default function CustomersPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [customers, setCustomers] = useState([]);
  const [editingCustomer, setEditingCustomer] = useState(null);
  const [latestEditingCustomer, setLatestEditingCustomer] = useState(null);
  const [loading, setLoading] = useState(true);
  const [directoryReadError, setDirectoryReadError] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [offset, setOffset] = useState(0);
  const [snapshotAt, setSnapshotAt] = useState(null);
  const [hasMore, setHasMore] = useState(true);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [isHistoryModalOpen, setIsHistoryModalOpen] = useState(false);
  const [isAbonoModalOpen, setIsAbonoModalOpen] = useState(false);
  const [isAbonoConfirmationPending, setIsAbonoConfirmationPending] = useState(false);
  const [pendingCloudPayment, setPendingCloudPayment] = useState(null);
  const [abonoCashSession, setAbonoCashSession] = useState(null);
  const isCloudCredit = customerCreditRepository.getMode().cloudEnabled;
  const [abonoPendingNotes, setAbonoPendingNotes] = useState(null);
  const [abonoAllocationStatus, setAbonoAllocationStatus] = useState('unavailable');
  const [imageShareLoading, setImageShareLoading] = useState(null);
  const [isLayawayModalOpen, setIsLayawayModalOpen] = useState(false);
  const [customerReminders, setCustomerReminders] = useState([]);
  const [customerReminderConfig, setCustomerReminderConfig] = useState(null);
  const [customerReminderError, setCustomerReminderError] = useState('');
  const [customerReminderLoading, setCustomerReminderLoading] = useState(false);
  const [customerReminderAction, setCustomerReminderAction] = useState('');
  const [customerReminderFeedback, setCustomerReminderFeedbackState] = useState({});
  const requestVersionRef = useRef(0);
  const requestInFlightRef = useRef(false);
  const abonoNotesRequestRef = useRef(0);
  const [localPendingCustomerIds, setLocalPendingCustomerIds] = useState([]);
  const abonoLocalScopeRef = useRef(null);
  const customerReminderActionRef = useRef('');

  const {
    cajaActual,
    sincronizarEstadoCaja,
    isCloudCash,
    cashActor,
    cashMode
  } = useCaja();
  const companyProfile = useAppStore((state) => state.companyProfile);
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const appStatus = useAppStore((state) => state.appStatus);
  const licenseStatus = useAppStore((state) => state.licenseStatus);
  const licenseValidation = useAppStore((state) => state.licenseValidation);
  const currentDeviceRole = useAppStore((state) => state.currentDeviceRole);
  const currentStaffUser = useAppStore((state) => state.currentStaffUser);
  const gracePeriodEnds = useAppStore((state) => state.gracePeriodEnds);
  const pharmacyLoyaltyAccess = useMemo(
    () => evaluatePharmacyLoyaltyAccess({
      licenseDetails,
      companyProfile,
      appStatus,
      licenseStatus,
      licenseValidation,
      gracePeriodEnds
    }),
    [appStatus, companyProfile, gracePeriodEnds, licenseDetails, licenseStatus, licenseValidation]
  );
  const actorRuntime = useActorRuntimeSnapshot();
  const settingsAccess = useSettingsAccess();
  const canManageRefunds = canPerformRefunds(actorRuntime);
  const salesActorIdentity = getSalesActorIdentity(actorRuntime);
  const companyName = companyProfile?.name || 'Tu Negocio';
  const globalCreditLimit = Number(companyProfile?.settings_default_credit_limit) || 0;
  const customerMessagingCloudEnabled = isCloudCustomerMessagingEnabled(licenseDetails);
  const customerMessagingLicenseEligibility = useMemo(
    () => getCustomerMessagingLicenseEligibility(licenseDetails),
    [licenseDetails]
  );
  const customerMessagingLicenseEligible = customerMessagingLicenseEligibility.ok;
  const reminderActorType = settingsAccess.actorType || actorRuntime?.actorType || null;
  const customerActorAuthorized = settingsAccess.isAuthorizedActor === true
    && settingsAccess.canAccessPermission?.('customers') === true;
  const canRegisterAbonos = settingsAccess.isAdmin
    || (!isCloudCredit && (actorRuntime?.actorType === 'admin' || currentDeviceRole === 'admin'))
    || (customerActorAuthorized && settingsAccess.canAccessPermission?.('customer_payments') === true);
  const localLicenseEligibility = useMemo(
    () => assertLocalTransactionAllowed(licenseDetails, {
      appStatus,
      licenseStatus,
      currentDeviceRole,
      currentStaffUser,
      gracePeriodEnds
    }),
    [appStatus, currentDeviceRole, currentStaffUser, gracePeriodEnds, licenseDetails, licenseStatus]
  );
  const localPlanCode = getCustomerPlanCode(licenseDetails);
  const isAuthorizedLocalCustomerPlan = Boolean(localPlanCode)
    && isFreeLicense({ ...licenseDetails, plan_code: localPlanCode })
    && licenseDetails?.is_entitled !== false
    && !BLOCKED_LICENSE_LIFECYCLE_STATES.has(String(licenseDetails?.lifecycle_state || '').trim().toLowerCase())
    && localLicenseEligibility.ok;
  const canDiscoverCustomerMessaging = !customerMessagingCloudEnabled
    && isAuthorizedLocalCustomerPlan
    && customerActorAuthorized;
  const canRenderCustomerMessagingCloud = customerMessagingCloudEnabled && customerActorAuthorized;
  const customerMessagingTabsAvailable = canRenderCustomerMessagingCloud || canDiscoverCustomerMessaging;
  const canManageCustomerReminders = customerMessagingCloudEnabled
    && customerMessagingLicenseEligible
    && customerActorAuthorized
    && settingsAccess.isAdmin;
  const activeTab = resolveCustomerTab(searchParams.get('tab'), customerMessagingTabsAvailable);
  usePublishBotScreen('/clientes', activeTab);
  const visibleCustomerTabs = CUSTOMER_TABS.filter((tab) => !tab.proFeature || customerMessagingTabsAvailable);
  const customerTabButtonsRef = useRef({});

  useEffect(() => {
    setIsLayawayModalOpen(false);
  }, [canManageRefunds, salesActorIdentity]);

  useEffect(() => {
    if (canRegisterAbonos || !isAbonoModalOpen || isAbonoConfirmationPending) return;
    abonoNotesRequestRef.current += 1;
    setIsAbonoModalOpen(false);
    setSelectedCustomer(null);
    setAbonoCashSession(null);
    setAbonoPendingNotes(null);
    showMessageModal(
      pendingCloudPayment
        ? 'Se retiró el permiso para registrar abonos. El abono sigue pendiente de confirmación y se conserva; no registres otro pago hasta resolverlo.'
        : 'Se retiró el permiso para registrar abonos. El formulario se cerró y no se confirmó ningún pago.',
      null,
      { type: 'warning' }
    );
  }, [canRegisterAbonos, isAbonoConfirmationPending, isAbonoModalOpen, pendingCloudPayment]);

  useEffect(() => {
    setLocalPendingCustomerIds([]);
    if (isCloudCredit || !canRegisterAbonos) return;
    let active = true;
    customerCreditRepository.captureLocalPaymentScope()
      .then(scope => customerCreditRepository.localPaymentConfirmation.listLocalPaymentConfirmations(scope))
      .then(ids => { if (active) setLocalPendingCustomerIds(ids); })
      .catch(error => Logger.warn('[CustomersPage] No se pudieron leer los abonos pendientes:', error));
    return () => { active = false; };
  }, [actorRuntime?.generation, canRegisterAbonos, isAbonoConfirmationPending, isCloudCredit]);

  const customerPortfolio = useMemo(() => {
    return customers.reduce((summary, customer) => {
      const debt = getSafeCustomerDebt(customer.debt);
      const hasCustomerLimit = customer.creditLimit !== undefined && customer.creditLimit !== null;
      const creditLimit = hasCustomerLimit
        ? Number(customer.creditLimit) || 0
        : globalCreditLimit;

      summary.totalDebt += debt;

      if (creditLimit > 0 && debt > creditLimit) {
        summary.overLimitCount += 1;
      }

      return summary;
    }, { totalDebt: 0, overLimitCount: 0 });
  }, [customers, globalCreditLimit]);

  const resolveOpenCaja = useCallback(async () => {
    if (isCloudCash) {
      if (cashMode?.online === false) {
        const offlineError = new Error(CUSTOMER_CREDIT_CLOUD_OFFLINE_MESSAGE);
        offlineError.code = 'CUSTOMER_CREDIT_CLOUD_OFFLINE';
        throw offlineError;
      }

      if (cajaActual?.estado === 'abierta') {
        return cajaActual;
      }

      // Evita falsos negativos cuando Clientes se renderiza antes de que useCaja hidrate cajaActual.
      const freshState = await cashRepository.getCurrentCashSession();
      if (freshState?.success === false) {
        throw new Error(freshState.message || 'No se pudo verificar la caja actual.');
      }

      const freshCaja = freshState?.cashSession || freshState?.cash_session || null;
      if (freshCaja?.estado === 'abierta') {
        return freshCaja;
      }

      await sincronizarEstadoCaja();
      return null;
    }

    if (cajaActual?.estado === 'abierta') {
      return cajaActual;
    }

    const cajasAbiertas = await db.table(STORES.CAJAS)
      .where('estado')
      .equals('abierta')
      .toArray();

    if (cajasAbiertas.length === 0) {
      return null;
    }

    return cajasAbiertas.reduce((masReciente, caja) => {
      if (!masReciente) return caja;

      const aperturaActual = new Date(caja.fecha_apertura || 0).getTime();
      const aperturaMasReciente = new Date(masReciente.fecha_apertura || 0).getTime();

      return aperturaActual > aperturaMasReciente ? caja : masReciente;
    }, null);
  }, [cashMode?.online, cajaActual, isCloudCash, sincronizarEstadoCaja]);

  useEffect(() => {
    if (activeTab === 'list') {
      setEditingCustomer(null);
      setLatestEditingCustomer(null);
    }
  }, [activeTab]);

  useEffect(() => {
    const requestedTab = searchParams.get('tab');
    if (requestedTab && requestedTab !== activeTab) {
      setSearchParams({ tab: activeTab }, { replace: true });
    }
  }, [activeTab, searchParams, setSearchParams]);

  const handleTabChange = (tabKey) => {
    if (!visibleCustomerTabs.some((tab) => tab.key === tabKey)) return;
    if (tabKey === 'list') {
      setEditingCustomer(null);
      setLatestEditingCustomer(null);
    }
    setSearchParams({ tab: tabKey });
  };

  const handleCustomerTabKeyDown = (event, tabIndex) => {
    let nextIndex = null;
    if (event.key === 'ArrowRight') nextIndex = (tabIndex + 1) % visibleCustomerTabs.length;
    if (event.key === 'ArrowLeft') nextIndex = (tabIndex - 1 + visibleCustomerTabs.length) % visibleCustomerTabs.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = visibleCustomerTabs.length - 1;
    if (nextIndex === null) return;

    event.preventDefault();
    const nextTab = visibleCustomerTabs[nextIndex];
    handleTabChange(nextTab.key);
    customerTabButtonsRef.current[nextTab.key]?.focus();
  };

  const loadCustomersPage = useCallback(async ({
    targetOffset = 0,
    replace = false,
    snapshotOverride = null
  } = {}) => {
    const requestVersion = ++requestVersionRef.current;
    requestInFlightRef.current = true;
    setDirectoryReadError(false);

    if (replace) {
      setLoading(true);
      setIsLoadingMore(false);
    } else {
      setIsLoadingMore(true);
    }

    try {
      const {
        data = [],
        hasMore: nextHasMore = false,
        snapshotAt: resolvedSnapshotAt = snapshotOverride
      } = await customerRepository.listCustomersPage({
        limit: PAGE_SIZE,
        offset: targetOffset,
        snapshotAt: snapshotOverride
      });

      if (requestVersionRef.current !== requestVersion) return;

      const safeData = Array.isArray(data) ? data : [];

      setCustomers(prevCustomers =>
        replace ? safeData : mergeUniqueCustomers(prevCustomers, safeData)
      );
      setOffset(replace ? safeData.length : targetOffset + safeData.length);
      setSnapshotAt(resolvedSnapshotAt || null);
      setHasMore(Boolean(nextHasMore));
    } catch (error) {
      if (requestVersionRef.current !== requestVersion) return;

      Logger.error(
        replace ? 'Error cargando clientes:' : 'Error paginando clientes por deuda:',
        error
      );

      if (replace) {
        setCustomers([]);
        setOffset(0);
        setSnapshotAt(null);
      }

      setDirectoryReadError(true);
      setHasMore(false);
    } finally {
      if (requestVersionRef.current === requestVersion) {
        requestInFlightRef.current = false;
        setLoading(false);
        setIsLoadingMore(false);
      }
    }
  }, []);

  const loadInitialCustomers = useCallback(async () => {
    const freshSnapshot = new Date().toISOString();

    await loadCustomersPage({
      targetOffset: 0,
      replace: true,
      snapshotOverride: freshSnapshot
    });
  }, [loadCustomersPage]);

  const refreshLatestEditingCustomer = useCallback(async () => {
    if (!editingCustomer?.id) return;
    const latest = await customerRepository.getCustomerById(editingCustomer.id);
    if (latest) setLatestEditingCustomer(latest);
  }, [editingCustomer?.id]);

  useEffect(() => {
    loadInitialCustomers();
  }, [loadInitialCustomers]);

  const loadCustomerMessageReminders = useCallback(async () => {
    if (!customerMessagingCloudEnabled || !reminderActorType) {
      setCustomerReminders([]);
      setCustomerReminderConfig(null);
      setCustomerReminderError(
        customerMessagingCloudEnabled && !customerMessagingLicenseEligible
          ? getCustomerMessageReminderErrorCopy(customerMessagingLicenseEligibility.code)
          : ''
      );
      setCustomerReminderLoading(false);
      return;
    }

    if (!customerMessagingLicenseEligible) {
      setCustomerReminders([]);
      setCustomerReminderConfig(null);
      setCustomerReminderError(getCustomerMessageReminderErrorCopy(customerMessagingLicenseEligibility.code));
      setCustomerReminderLoading(false);
      return;
    }

    setCustomerReminderLoading(true);

    try {
      const result = await listCustomerMessageReminders({
        licenseDetails,
        actorType: reminderActorType
      });

      if (result.ok) {
        setCustomerReminders(Array.isArray(result.reminders) ? result.reminders : []);
        setCustomerReminderConfig(result.config || null);
        setCustomerReminderError('');
      } else {
        setCustomerReminders([]);
        setCustomerReminderConfig(null);
        setCustomerReminderError(getCustomerMessageReminderErrorCopy(result.code));
      }

      return result;
    } catch (error) {
      Logger.warn('[CustomersPage] No se pudo cargar el historial de recordatorios:', error);
      setCustomerReminderError(getCustomerMessageReminderErrorCopy(error?.code));
      return { ok: false, code: error?.code || 'REMINDER_LIST_FAILED' };
    } finally {
      setCustomerReminderLoading(false);
    }
  }, [
    customerMessagingCloudEnabled,
    customerMessagingLicenseEligibility,
    customerMessagingLicenseEligible,
    licenseDetails,
    reminderActorType
  ]);

  useEffect(() => {
    if (activeTab !== 'list') return undefined;
    loadCustomerMessageReminders();
    return undefined;
  }, [activeTab, loadCustomerMessageReminders]);

  useEffect(() => {
    const refreshFromSync = () => {
      Promise.all([loadInitialCustomers(), refreshLatestEditingCustomer()]).catch((error) => {
        Logger.warn('[CustomersPage] No se pudo refrescar tras sync:', error);
      });
    };

    window.addEventListener('lanzo:customers-sync-updated', refreshFromSync);
    window.addEventListener('online', refreshFromSync);

    return () => {
      window.removeEventListener('lanzo:customers-sync-updated', refreshFromSync);
      window.removeEventListener('online', refreshFromSync);
    };
  }, [loadInitialCustomers, refreshLatestEditingCustomer]);

  const loadMoreCustomers = useCallback(async () => {
    if (loading || isLoadingMore || requestInFlightRef.current || !hasMore) return;

    await loadCustomersPage({
      targetOffset: offset,
      replace: false,
      snapshotOverride: snapshotAt
    });
  }, [hasMore, isLoadingMore, loadCustomersPage, loading, offset, snapshotAt]);

  const setCustomerReminderFeedback = useCallback((customerId, type, message) => {
    setCustomerReminderFeedbackState((current) => ({
      ...current,
      [customerId]: { type, message }
    }));
  }, []);

  const finishCustomerReminderAction = useCallback(() => {
    customerReminderActionRef.current = '';
    setCustomerReminderAction('');
  }, []);

  const handleScheduleReminder = useCallback(async (customer) => {
    const customerId = customer?.id;
    if (!customerId || customerReminderActionRef.current) return;

    if (getSafeCustomerDebt(customer.debt) <= 0) {
      setCustomerReminderFeedback(customerId, 'error', 'Este cliente no tiene saldo pendiente.');
      return;
    }

    if (!canManageCustomerReminders) {
      setCustomerReminderFeedback(customerId, 'error', 'Staff puede consultar el estado, pero no programar recordatorios.');
      return;
    }

    if (!customerMessagingLicenseEligible) {
      setCustomerReminderFeedback(
        customerId,
        'error',
        getCustomerMessageReminderErrorCopy(customerMessagingLicenseEligibility.code)
      );
      return;
    }

    if (customerReminderConfig?.enabled !== true) {
      setCustomerReminderFeedback(customerId, 'error', 'Activa primero los recordatorios cloud en Configuración.');
      return;
    }

    const existingReminder = selectCustomerReminder(customerReminders, customerId);
    if (existingReminder && isCurrentCustomerReminder(existingReminder)) {
      setCustomerReminderFeedback(customerId, 'success', 'Este cliente ya tiene un recordatorio programado.');
      return;
    }

    customerReminderActionRef.current = customerId;
    setCustomerReminderAction(customerId);
    setCustomerReminderFeedback(customerId, 'info', 'Programando recordatorio...');

    try {
      const result = await scheduleCustomerMessageReminder(customerId, {
        licenseDetails,
        actorType: reminderActorType
      });

      if (!result.ok) {
        setCustomerReminderFeedback(customerId, 'error', getCustomerMessageReminderErrorCopy(result.code));
        return;
      }

      if (result.reminder) {
        setCustomerReminders((current) => upsertCustomerReminder(current, result.reminder));
      }
      setCustomerReminderFeedback(
        customerId,
        'success',
        result.duplicate
          ? 'Este cliente ya tiene un recordatorio programado.'
          : 'Recordatorio programado correctamente.'
      );
      await loadCustomerMessageReminders();
      window.dispatchEvent(new CustomEvent('lanzo:customer-message-reminders-updated'));
    } catch (error) {
      Logger.warn('[CustomersPage] No se pudo programar el recordatorio:', error);
      setCustomerReminderFeedback(customerId, 'error', getCustomerMessageReminderErrorCopy(error?.code));
    } finally {
      finishCustomerReminderAction();
    }
  }, [
    canManageCustomerReminders,
    customerReminderConfig?.enabled,
    customerReminders,
    customerMessagingLicenseEligibility,
    customerMessagingLicenseEligible,
    finishCustomerReminderAction,
    licenseDetails,
    loadCustomerMessageReminders,
    reminderActorType,
    setCustomerReminderFeedback
  ]);

  const handleCancelReminder = useCallback(async (customer, reminder) => {
    const customerId = customer?.id;
    if (!customerId || !reminder?.id || customerReminderActionRef.current) return;

    if (!canManageCustomerReminders) {
      setCustomerReminderFeedback(customerId, 'error', 'Staff puede consultar el estado, pero no modificar este recordatorio.');
      return;
    }

    customerReminderActionRef.current = customerId;
    setCustomerReminderAction(customerId);
    setCustomerReminderFeedback(customerId, 'info', 'Cancelando recordatorio...');

    try {
      const result = await cancelCustomerMessageReminder(reminder.id, {
        licenseDetails,
        actorType: reminderActorType
      });

      if (!result.ok) {
        setCustomerReminderFeedback(customerId, 'error', getCustomerMessageReminderErrorCopy(result.code));
        return;
      }

      if (result.reminder) {
        setCustomerReminders((current) => upsertCustomerReminder(current, result.reminder));
      }
      setCustomerReminderFeedback(customerId, 'success', 'Recordatorio cancelado. El historial se conserva.');
      await loadCustomerMessageReminders();
      window.dispatchEvent(new CustomEvent('lanzo:customer-message-reminders-updated'));
    } catch (error) {
      Logger.warn('[CustomersPage] No se pudo cancelar el recordatorio:', error);
      setCustomerReminderFeedback(customerId, 'error', getCustomerMessageReminderErrorCopy(error?.code));
    } finally {
      finishCustomerReminderAction();
    }
  }, [
    canManageCustomerReminders,
    finishCustomerReminderAction,
    licenseDetails,
    loadCustomerMessageReminders,
    reminderActorType,
    setCustomerReminderFeedback
  ]);

  const handleRescheduleReminder = useCallback(async (customer, reminder, selectedDate) => {
    const customerId = customer?.id;
    if (!customerId || !reminder?.id || customerReminderActionRef.current) return;

    if (!canManageCustomerReminders) {
      setCustomerReminderFeedback(customerId, 'error', 'Staff puede consultar el estado, pero no modificar este recordatorio.');
      return;
    }

    if (customerReminderConfig?.enabled !== true) {
      setCustomerReminderFeedback(customerId, 'error', 'Activa primero los recordatorios cloud en Configuración.');
      return;
    }

    const scheduledFor = new Date(selectedDate || '');
    if (Number.isNaN(scheduledFor.getTime())) {
      setCustomerReminderFeedback(customerId, 'error', 'La fecha del recordatorio debe ser futura.');
      return;
    }

    customerReminderActionRef.current = customerId;
    setCustomerReminderAction(customerId);
    setCustomerReminderFeedback(customerId, 'info', 'Reprogramando recordatorio...');

    try {
      const result = await rescheduleCustomerMessageReminder(
        reminder.id,
        scheduledFor.toISOString(),
        { licenseDetails, actorType: reminderActorType }
      );

      if (!result.ok) {
        setCustomerReminderFeedback(customerId, 'error', getCustomerMessageReminderErrorCopy(result.code));
        return;
      }

      if (result.reminder) {
        setCustomerReminders((current) => upsertCustomerReminder(current, result.reminder));
      }
      setCustomerReminderFeedback(customerId, 'success', 'Recordatorio reprogramado. El historial se conserva.');
      await loadCustomerMessageReminders();
      window.dispatchEvent(new CustomEvent('lanzo:customer-message-reminders-updated'));
    } catch (error) {
      Logger.warn('[CustomersPage] No se pudo reprogramar el recordatorio:', error);
      setCustomerReminderFeedback(customerId, 'error', getCustomerMessageReminderErrorCopy(error?.code));
    } finally {
      finishCustomerReminderAction();
    }
  }, [
    canManageCustomerReminders,
    customerReminderConfig?.enabled,
    finishCustomerReminderAction,
    licenseDetails,
    loadCustomerMessageReminders,
    reminderActorType,
    setCustomerReminderFeedback
  ]);

  const getCustomerPhoneFieldError = (result) => {
    if (result?.fieldErrors?.phone) return result.fieldErrors.phone;

    const code = result?.error?.code || result?.code;
    const field = result?.error?.details?.field || result?.field;

    if ((code === DB_ERROR_CODES.CONSTRAINT_VIOLATION && field === 'phone') || code === 'DUPLICATE_PHONE') {
      return result?.error?.message || result?.message || 'El telefono ya esta registrado para otro cliente.';
    }

    return null;
  };

  const getCustomerCreditLimitFieldError = (result) => result?.fieldErrors?.creditLimit || null;

  const handleSaveCustomer = async (customerData, saveContext = {}) => {
    try {
      const result = await customerRepository.saveCustomer(customerData, {
        existingCustomer: saveContext.baseCustomer || editingCustomer,
        resolutionAcknowledged: saveContext.resolutionAcknowledged === true
      });

      if (!result.success) {
        const phoneFieldError = getCustomerPhoneFieldError(result);
        if (phoneFieldError) {
          return { ...result, success: false, fieldErrors: { ...(result.fieldErrors || {}), phone: phoneFieldError } };
        }

        const creditLimitFieldError = getCustomerCreditLimitFieldError(result);
        if (creditLimitFieldError) {
          return { ...result, success: false, fieldErrors: { ...(result.fieldErrors || {}), creditLimit: creditLimitFieldError } };
        }

        return result;
      }

      setEditingCustomer(null);
      setLatestEditingCustomer(null);
      setSearchParams({ tab: 'list' });
      await loadInitialCustomers();
      showMessageModal(result.pending
        ? 'Cambios guardados en este dispositivo. Sincronización pendiente.'
        : editingCustomer
          ? 'Cliente actualizado correctamente'
          : 'Cliente creado correctamente');

      return { success: true };
    } catch (error) {
      Logger.error('Error al guardar cliente:', error);
      showMessageModal('Error inesperado al guardar cliente.');
      return { success: false };
    }
  };

  const handleEditCustomer = (customer) => {
    setEditingCustomer(customer);
    setLatestEditingCustomer(customer);
    setSearchParams({ tab: 'add' });
  };

  const handleRetryCustomerMutation = async (customerId) => {
    try {
      const result = await customerRepository.retryCustomerMutation(customerId);
      await loadInitialCustomers();
      showMessageModal(result.success
        ? (result.pending ? 'El cambio sigue pendiente de confirmación en Cloud.' : 'Cambio confirmado en Cloud.')
        : result.message);
    } catch {
      showMessageModal('No se pudo reanudar la sincronización del cliente.');
    }
  };

  const handleDeleteCustomer = async (customerId) => {
    if (await showConfirmModal('¿Seguro que quieres eliminar este cliente?', {
      title: 'Eliminar cliente',
      confirmButtonText: 'Si, eliminar',
      cancelButtonText: 'Cancelar'
    })) {
      const customer = customers.find(c => c.id === customerId);

      if (customer && getSafeCustomerDebt(customer.debt) > 0) {
        showMessageModal('No se puede eliminar un cliente con deuda pendiente.', null, { type: 'error' });
        return;
      }

      setLoading(true);

      try {
        const result = await customerRepository.deleteCustomer(customerId);

        if (result.success) {
          await loadInitialCustomers();
          showMessageModal(result.pending
            ? 'Archivado pendiente de confirmación en Cloud.'
            : 'Cliente enviado a la papelera.');
        } else {
          showMessageModal(`No se pudo eliminar: ${result.message || 'Error desconocido'}`);
        }
      } catch (error) {
        Logger.error('Error eliminando cliente:', error);
        showMessageModal('Error inesperado al eliminar.');
      } finally {
        setLoading(false);
      }
    }
  };

  const historyTriggerRef = useRef(null);
  const historyWasOpenRef = useRef(false);
  const customersMainRef = useRef(null);
  useLayoutEffect(() => {
    if (historyWasOpenRef.current && !isHistoryModalOpen) {
      const trigger = historyTriggerRef.current;
      if (trigger?.isConnected && !trigger.disabled && !trigger.closest('[hidden], [inert], [aria-hidden="true"]') && [...function* () { for (let node = trigger; node; node = node.parentElement) yield node; }()].every((node) => getComputedStyle(node).display !== 'none' && getComputedStyle(node).visibility !== 'hidden')) trigger.focus();
      if (document.activeElement !== trigger) customersMainRef.current?.focus();
      historyTriggerRef.current = null;
    }
    historyWasOpenRef.current = isHistoryModalOpen;
  }, [isHistoryModalOpen]);

  const handleViewHistory = (customer, trigger) => {
    historyTriggerRef.current = trigger;
    setSelectedCustomer(customer);
    setIsHistoryModalOpen(true);
  };

  const loadAbonoPendingNotes = (customer) => {
    if (!customer?.id) return;
    // Read-only enrichment/retry. Cloud assignment never falls back to cached sales.
    setAbonoPendingNotes(null);
    setAbonoAllocationStatus('loading');
    const abonoNotesRequestId = ++abonoNotesRequestRef.current;
    Promise.all([
      customerCreditRepository.getCustomerCreditSummary(customer.id, { force: true }).catch((error) => {
        Logger.warn('[CustomersPage] No se pudo cargar el resumen cloud de crédito:', error);
        return null;
      }),
      (isCloudCredit ? Promise.resolve([]) : db.table(STORES.SALES).where('customerId').equals(customer.id).toArray()).catch((error) => {
        Logger.warn('[CustomersPage] No se pudieron leer las notas locales:', error);
        return [];
      })
    ]).then(([summary, localSales]) => {
      if (abonoNotesRequestId !== abonoNotesRequestRef.current) return;
      if (summary?.success === true && summary?.customer?.debt !== undefined) {
        setSelectedCustomer(current => current?.id === customer.id ? { ...current, debt: summary.customer.debt } : current);
      }
      const authoritative = summary?.sale_allocation_version === 1 && summary?.sale_balances_authoritative === true;
      setAbonoAllocationStatus(!summary || summary.success === false ? 'error' : (authoritative ? summary.sale_allocation_status : 'unavailable'));
      setAbonoPendingNotes(isCloudCredit && !authoritative ? [] : selectCreditNotes({
        customerId: customer.id, cloudSummary: summary, localSales
      }));
    }).catch((error) => {
      if (abonoNotesRequestId !== abonoNotesRequestRef.current) return;
      setAbonoAllocationStatus('error');
      setAbonoPendingNotes([]);
      Logger.warn('[CustomersPage] No se pudieron preparar notas para abono:', error);
    });
  };

  const handleOpenAbono = async (customer) => {
    if (!canRegisterAbonos) {
      showMessageModal(CUSTOMER_PAYMENT_PERMISSION_DENIED_MESSAGE, null, { type: 'warning' });
      return;
    }

    let localScope = null;
    try {
      if (!isCloudCredit) localScope = await customerCreditRepository.captureLocalPaymentScope();
      const pending = isCloudCredit
        ? await customerCreditRepository.getPendingCloudPayment(customer.id)
        : await customerCreditRepository.localPaymentConfirmation.getLocalPaymentConfirmation(
          localScope, customer.id
        );
      localScope?.assertCurrent();
      if (pending) {
        abonoLocalScopeRef.current = localScope;
        setPendingCloudPayment(pending);
        setSelectedCustomer(customer);
        setAbonoCashSession(pending.cashSessionId ? { id: pending.cashSessionId } : null);
        setIsAbonoModalOpen(true);
        return;
      }
      if (!isCloudCredit) {
        setLocalPendingCustomerIds(ids => ids.filter(id => id !== customer.id));
      }
    } catch {
      showMessageModal('No se pudo comprobar si hay un abono pendiente. Intenta de nuevo antes de registrar otro pago.', null, { type: 'warning' });
      return;
    }

    let cajaVigente = null;

    try {
      cajaVigente = await resolveOpenCaja();
      localScope?.assertCurrent();
    } catch (error) {
      showMessageModal(error.message || CUSTOMER_CREDIT_CLOUD_OFFLINE_MESSAGE, null, { type: 'error' });
      return;
    }

    if (!cajaVigente) {
      showMessageModal(
        isCloudCash ? 'Debes abrir tu caja antes de registrar abonos.' : 'Debes tener una caja abierta para registrar un abono.',
        null,
        { type: 'error' }
      );
      return;
    }

    setAbonoCashSession(cajaVigente);
    setPendingCloudPayment(null);
    if (!cajaActual || cajaActual.id !== cajaVigente.id || cajaActual.estado !== 'abierta') {
      await sincronizarEstadoCaja();
    }

    abonoLocalScopeRef.current = localScope;
    setSelectedCustomer(customer);
    setIsAbonoModalOpen(true);
    loadAbonoPendingNotes(customer);
  };

  const handleOpenLayaways = (customer) => {
    setSelectedCustomer(customer);
    setIsLayawayModalOpen(true);
  };

  const handleCloseModals = () => {
    abonoLocalScopeRef.current = null;
    abonoNotesRequestRef.current += 1;
    setSelectedCustomer(null);
    setAbonoCashSession(null);
    setPendingCloudPayment(null);
    setAbonoPendingNotes(null);
    setIsHistoryModalOpen(false);
    setIsAbonoModalOpen(false);
    setIsLayawayModalOpen(false);
  };

  const showNotificationStatus = (notificationResult, operationLabel) => {
    if (!notificationResult || [
      'not_requested',
      'opened',
      'ready',
      'shared',
      'downloaded',
      'cancelled',
      'preparado',
      'compartido',
      'descarga_generada',
      'cancelado_por_usuario',
      'reintento_pendiente'
    ].includes(notificationResult.status)) return;

    const messages = {
      missing_phone: 'El cliente no tiene un teléfono válido. Aún puedes descargar la imagen manualmente.',
      invalid_phone: 'El teléfono del cliente no es válido. Aún puedes descargar la imagen manualmente.',
      payload_invalid: 'No se pudo preparar el comprobante como imagen.',
      unsupported: 'El navegador no permite compartir el archivo directamente.',
      failed: 'No se pudo preparar el mensaje. La operación financiera se conservó correctamente.',
      error: 'No se pudo completar la acción de mensajería. La operación financiera se conservó correctamente.'
    };
    showMessageModal(
      messages[notificationResult.status] || `${operationLabel}: no se pudo preparar el comprobante como imagen.`,
      null,
      { type: 'warning' }
    );
  };

  const preparePayloadOutbox = async (payload, title = 'Mensaje al cliente') => {
    const prepared = await prepareCustomerMessageOutbox({ payload });
    if (!prepared?.ok || !prepared.record) {
      showMessageModal(
        'No se pudo guardar el estado del mensaje. La operación financiera se conservó correctamente.',
        null,
        { type: 'warning' }
      );
      return { status: 'failed', code: prepared?.code || 'OUTBOX_PERSISTENCE_FAILED' };
    }

    showCustomerMessageOutboxModal(prepared.record, { title });
    return {
      status: 'ready',
      code: 'IMAGE_SHARE_USER_ACTION_REQUIRED',
      outboxRecord: prepared.record,
      duplicate: prepared.duplicate === true
    };
  };

  const presentLocalPaymentResult = (scope, message) => {
    scope.assertCurrent();
    showMessageModal(message, null, { title: 'Resultado del abono', confirmButtonText: 'Entendido', showCancel: false });
  };

  const handleConfirmAbono = async (customer, amount, sendReceipt, allocations = null, paymentMethod = 'efectivo') => {
    const localScope = isCloudCredit ? null : abonoLocalScopeRef.current;
    let result = null;
    setIsAbonoConfirmationPending(true);

    // This block owns only the confirmed financial operation. Notification work
    // deliberately starts after it has completed and cannot enter this catch.
    try {
      if (!isCloudCredit && !localScope) throw new Error('Vuelve a abrir el formulario de abono.');
      localScope?.assertCurrent();
      const cajaVigente = await resolveOpenCaja();
      setAbonoCashSession(cajaVigente);

      if (!cajaVigente) {
        showMessageModal(
          isCloudCash ? 'Debes abrir tu caja antes de registrar abonos.' : 'Debes tener una caja abierta para registrar un abono.',
          null,
          { type: 'error' }
        );
        setIsAbonoConfirmationPending(false);
        handleCloseModals();
        return createFinancialNotificationResult({
          financialResult: { status: 'failed', code: 'CASH_SESSION_REQUIRED' }
        });
      }

      result = await customerCreditRepository.processPayment(
        customer.id,
        amount,
        paymentMethod,
        cajaVigente.id,
        `Abono de cliente: ${customer.name}`,
        allocations,
        ...(localScope ? [{ scope: localScope }] : [])
      );

      localScope?.assertCurrent();
      if (!result?.success) {
        if (result?.code === 'CUSTOMER_PAYMENT_RESULT_PENDING') {
          const pending = await (localScope
            ? customerCreditRepository.localPaymentConfirmation.getLocalPaymentConfirmation(localScope, customer.id)
            : customerCreditRepository.getPendingCloudPayment(customer.id)).catch(() => null);
          setPendingCloudPayment(pending || { blocked: true, canRecover: false });
          setIsAbonoConfirmationPending(false);
          showMessageModal(result.message, null, { type: 'warning' });
          return result;
        }
        setIsAbonoConfirmationPending(false);
        const resultNeedsReview = result?.code === 'CUSTOMER_PAYMENT_RESULT_REQUIRES_REVIEW';
        if (resultNeedsReview || result?.code === 'CUSTOMER_PAYMENT_PERMISSION_DENIED') {
          handleCloseModals();
        }
        showMessageModal(
          result?.message || 'No se pudo registrar el abono.',
          null,
          { type: resultNeedsReview || result?.code === 'CUSTOMER_PAYMENT_PERMISSION_DENIED' ? 'warning' : 'error' }
        );
        return result;
      }

    } catch (error) {
      setIsAbonoConfirmationPending(false);
      Logger.error('Error crítico en abono:', error);
      showMessageModal(`Transacción abortada: ${error.message || 'Error desconocido al procesar la transacción.'}`, null, { type: 'error' });
      handleCloseModals();
      return createFinancialNotificationResult({
        financialResult: { status: 'failed', code: error?.code || 'CUSTOMER_PAYMENT_EXCEPTION' }
      });
    }

    setIsAbonoConfirmationPending(false);

    // Refreshing UI state happens after the payment is committed. A refresh
    // failure must never make a successful financial operation look aborted.
    const unallocated = isCloudCredit && result.allocationStatus !== 'applied';
    const paymentLabel = ({ efectivo: 'efectivo', tarjeta: 'tarjeta', transferencia: 'transferencia' })[paymentMethod]
      || 'efectivo';
    const cashEffect = paymentLabel === 'efectivo'
      ? 'El efectivo recibido se registró como ingreso en Caja.'
      : `El pago por ${paymentLabel} no incrementó el efectivo en Caja.`;
    const confirmationMessage = unallocated
      ? `Abono general confirmado. La deuda se redujo; la conciliación por nota no está confirmada. ${cashEffect}`
      : `Abono confirmado por ${paymentLabel}. ${cashEffect}`;
    if (localScope && result.requestId) {
      let confirmationCleared = result.confirmationCleared === true;
      if (!confirmationCleared) {
        try {
          confirmationCleared = await customerCreditRepository.localPaymentConfirmation
            .acknowledgeLocalPayment(localScope, customer.id, result.requestId);
        } catch (error) {
          Logger.warn('[CustomersPage] El abono quedó confirmado; la marca se conserva para recuperación:', error);
        }
      }
      if (confirmationCleared) {
        setLocalPendingCustomerIds(ids => ids.filter(id => id !== customer.id));
      } else {
        setLocalPendingCustomerIds(ids => ids.includes(customer.id) ? ids : [...ids, customer.id]);
      }
      presentLocalPaymentResult(localScope, confirmationMessage);
    } else {
      showMessageModal(confirmationMessage);
    }
    handleCloseModals();
    try {
      await Promise.all([loadInitialCustomers(), sincronizarEstadoCaja()]);
    } catch (error) {
      Logger.warn('[CustomersPage] El abono fue confirmado, pero no se pudo actualizar la vista:', error);
    }

    const confirmedReceipt = hasConfirmedPaymentReceipt(result.receipt) ? result.receipt : null;
    const financialResult = {
      status: 'success',
      paymentId: result.ledgerId || confirmedReceipt?.ledgerId || null,
      newBalance: confirmedReceipt?.newDebt ?? result.newDebt ?? null
    };
    let notificationResult = notificationNotRequested();

    if (sendReceipt) {
      try {
        // Cloud receipts include their durable timestamp. Local payments expose
        // the ledger id, so read that committed record rather than inventing a
        // browser timestamp for the receipt.
        const localLedger = confirmedReceipt || !result.ledgerId
          ? null
          : await db.table(STORES.CUSTOMER_LEDGER).get(result.ledgerId);
        const payloadResult = buildPaymentMessagePayload({
          customer,
          business: { ...(companyProfile || {}), name: companyProfile?.name || companyName },
          financialResult: { ...financialResult, amount },
          receipt: confirmedReceipt,
          previousBalance: customer.debt,
          occurredAt: localLedger?.timestamp || null,
          allocations: isCloudCredit ? (result.confirmedAllocations || []) : (allocations || [])
        });
        notificationResult = payloadResult.ok
          ? await preparePayloadOutbox(
              payloadResult.payload,
              payloadResult.payload.eventType === 'account_settled'
                ? 'Cuenta saldada'
                : 'Comprobante de abono'
            )
          : { status: 'payload_invalid', code: payloadResult.code || 'MESSAGE_PAYLOAD_INVALID' };
      } catch (error) {
        Logger.error('[CustomersPage] El abono fue confirmado, pero falló el comprobante:', error);
        notificationResult = { status: 'failed', code: error?.code || 'IMAGE_PREPARATION_FAILED' };
      }
      showNotificationStatus(notificationResult, 'El abono');
    }

    return createFinancialNotificationResult({ financialResult, notificationResult });
  };

  const handleRecoverPendingAbono = async (intentId) => {
    if (!intentId) return;
    setIsAbonoConfirmationPending(true);
    if (pendingCloudPayment?.local) {
      try {
        const scope = abonoLocalScopeRef.current;
        if (!scope) throw new Error('Vuelve a abrir el formulario de abono.');
        const confirmations = customerCreditRepository.localPaymentConfirmation;
        const result = await confirmations.recoverLocalPayment(scope, selectedCustomer.id, intentId);
        if (!result.success) throw new Error(result.message);
        setLocalPendingCustomerIds(ids => ids.filter(id => id !== selectedCustomer.id));
        presentLocalPaymentResult(scope, result.applied
          ? 'Abono confirmado. Se recuperó el resultado original.'
          : 'El intento original no se aplicó. Puedes confirmar un nuevo abono después de cerrar este resultado.');
        handleCloseModals();
        await Promise.all([loadInitialCustomers(), sincronizarEstadoCaja()]);
      } catch (error) {
        showMessageModal(error.message || 'No se pudo verificar el abono.', null, { type: 'warning' });
      } finally {
        setIsAbonoConfirmationPending(false);
      }
      return;
    }
    const result = await customerCreditRepository.recoverCloudPayment(intentId);
    if (!result?.success) {
      if (result?.code === 'CUSTOMER_PAYMENT_RESULT_PENDING') {
        const pending = await customerCreditRepository.getPendingCloudPayment(selectedCustomer?.id).catch(() => null);
        setPendingCloudPayment(pending || { blocked: true, canRecover: false });
        setIsAbonoConfirmationPending(false);
        showMessageModal(result.message, null, { type: 'warning' });
        return;
      }
      setIsAbonoConfirmationPending(false);
      if (result?.code === 'CUSTOMER_PAYMENT_RESULT_REQUIRES_REVIEW'
        || result?.code === 'CUSTOMER_PAYMENT_PERMISSION_DENIED') {
        handleCloseModals();
      } else {
        setPendingCloudPayment(null);
        handleCloseModals();
      }
      showMessageModal(result?.message || 'No se pudo recuperar el abono.', null, { type: 'warning' });
      return;
    }

    setIsAbonoConfirmationPending(false);

    showMessageModal(result.allocationStatus === 'applied'
      ? '¡Abono registrado exitosamente!'
      : 'Abono general registrado. La deuda del cliente se redujo; la conciliación por nota no está confirmada.');
    handleCloseModals();
    try {
      await Promise.all([loadInitialCustomers(), sincronizarEstadoCaja()]);
    } catch (error) {
      Logger.warn('[CustomersPage] El abono recuperado fue confirmado, pero no se pudo actualizar la vista:', error);
    }
  };

  const handleShareStatementImage = async (customer) => {
    setImageShareLoading(customer.id);

    try {
      const [summaryResult, localSales] = await Promise.all([
        customerCreditRepository.getCustomerCreditSummary(customer.id).catch((error) => {
          Logger.warn('[CustomersPage] No se pudo obtener el resumen cloud para la imagen:', error);
          return null;
        }),
        loadData(STORES.SALES)
      ]);
      const customerSales = (localSales || []).filter((sale) => (sale.customerId ?? sale.customer_id) === customer.id);
      const summary = summaryResult?.success === false ? null : summaryResult;
      const cloudLedgerEntries = Array.isArray(summary?.ledger_entries)
        ? summary.ledger_entries
        : (Array.isArray(summary?.ledgerEntries) ? summary.ledgerEntries : []);
      const cloudLedgerTimestamps = cloudLedgerEntries
        .map((entry) => entry?.created_at || entry?.createdAt || entry?.timestamp)
        .filter(Boolean)
        .sort();
      const latestDurableTimestamp = summary?.cutoffAt
        || summary?.cutoff_at
        || summary?.generatedAt
        || summary?.generated_at
        || summary?.asOf
        || summary?.as_of
        || summary?.customer?.updatedAt
        || summary?.customer?.updated_at
        || cloudLedgerTimestamps.at(-1)
        || customerSales.map((sale) => sale.timestamp).filter(Boolean).sort().at(-1)
        || null;
      const payloadResult = buildAccountStatementMessagePayload({
        customer,
        business: { ...(companyProfile || {}), name: companyProfile?.name || companyName },
        cloudSummary: summary,
        localSales: customerSales,
        occurredAt: latestDurableTimestamp
      });
      const notificationResult = payloadResult.ok
        ? await preparePayloadOutbox(payloadResult.payload, 'Estado de cuenta')
        : { status: 'payload_invalid', code: payloadResult.code || 'MESSAGE_PAYLOAD_INVALID' };
      showNotificationStatus(notificationResult, 'El estado de cuenta');
      return createFinancialNotificationResult({
        financialResult: { status: 'not_applicable' },
        notificationResult
      });
    } catch (error) {
      Logger.error('Error al generar estado de cuenta como imagen:', error);
      showMessageModal('No se pudo preparar el estado de cuenta como imagen.', null, { type: 'warning' });
      return createFinancialNotificationResult({
        financialResult: { status: 'not_applicable' },
        notificationResult: { status: 'failed', code: 'MESSAGE_PREPARATION_FAILED' }
      });
    } finally {
      setImageShareLoading(null);
    }
  };

  const effectiveAbonoCashSession = abonoCashSession || cajaActual;
  const isAbonoBlocked = Boolean(isCloudCash && (cashMode?.online === false || !effectiveAbonoCashSession));
  const abonoBlockedReason = cashMode?.online === false
    ? CUSTOMER_CREDIT_CLOUD_OFFLINE_MESSAGE
    : (isCloudCash && !effectiveAbonoCashSession ? 'Debes abrir tu caja antes de registrar abonos.' : '');

  return (
    <>
      <main ref={customersMainRef} tabIndex={-1} className="ui-page customers-page" aria-label="Clientes">
        <section className="ui-section customers-tabs-section" aria-label="Secciones de clientes">
          <div className="tabs-container customers-tabs" role="tablist" aria-label="Navegación de clientes" aria-orientation="horizontal">
            {visibleCustomerTabs.map(({ key, label, proFeature }, index) => (
              <button
                key={key}
                type="button"
                role="tab"
                className={`tab-btn ${activeTab === key ? 'active' : ''}`}
                aria-selected={activeTab === key}
                aria-controls={`customers-panel-${key}`}
                id={`customers-tab-${key}`}
                aria-label={proFeature ? `${label}, función disponible con Lanzo Nube PRO` : undefined}
                tabIndex={activeTab === key ? 0 : -1}
                ref={(node) => { customerTabButtonsRef.current[key] = node; }}
                onClick={() => handleTabChange(key)}
                onKeyDown={(event) => handleCustomerTabKeyDown(event, index)}
              >
                <span className="customers-tab-label">
                  <span>{label}</span>
                  {proFeature && <span className="customers-tab-pro-badge" aria-hidden="true">PRO</span>}
                </span>
              </button>
            ))}
          </div>
        </section>

        <div
          id="customers-panel-list"
          className="customers-page__tab-panel"
          role="tabpanel"
          aria-labelledby="customers-tab-list"
          tabIndex={activeTab === 'list' ? 0 : -1}
          hidden={activeTab !== 'list'}
        >
          {activeTab === 'list' && (
            <>
            {actorRuntime?.actorType === 'admin' && <HistoricalCreditImport key={`${actorRuntime.actorKey}:${actorRuntime.generation}`} />}
            {!directoryReadError && (!loading || customers.length > 0) && <section className="ui-section customers-overview" aria-label="Resumen de crédito">
              <article className="ui-card customers-metric">
                <span>Fiado total</span>
                <strong>{formatMoneyValue(customerPortfolio.totalDebt)}</strong>
              </article>
              <article className="ui-card customers-metric customers-metric--alert">
                <span>Clientes excedidos</span>
                <div>
                  <strong>{customerPortfolio.overLimitCount}</strong>
                  {customerPortfolio.overLimitCount > 0 && (
                    <span className="ui-badge ui-badge--warning customers-alert-badge">
                      <AlertTriangle size={14} aria-hidden="true" />
                      Limite excedido
                    </span>
                  )}
                </div>
              </article>
            </section>}

            <section
              className="ui-section customers-page__content"
            >
              {directoryReadError && (
                <div className="ui-alert ui-alert--warning" role="alert">
                  {customers.length > 0
                    ? 'El directorio está incompleto. Conservamos los clientes cargados.'
                    : 'No se pudo cargar el directorio de clientes.'}
                  <button type="button" className="ui-button ui-button--secondary" onClick={loadInitialCustomers}>
                    Volver a cargar
                  </button>
                </div>
              )}
              {(!directoryReadError || customers.length > 0) && <CustomerList
                customers={customers}
                isLoading={loading && customers.length === 0}
                isLoadingMore={isLoadingMore}
                hasMore={hasMore}
                onLoadMore={loadMoreCustomers}
                onRefreshList={loadInitialCustomers}
                onEdit={handleEditCustomer}
                onDelete={handleDeleteCustomer}
                onRetryMutation={handleRetryCustomerMutation}
                onViewHistory={handleViewHistory}
                onAbonar={handleOpenAbono}
                localPendingCustomerIds={localPendingCustomerIds}
                canRegisterAbonos={canRegisterAbonos}
                onViewLayaways={handleOpenLayaways}
                onWhatsApp={handleShareStatementImage}
                onWhatsAppLoading={imageShareLoading}
                reminders={customerReminders}
                reminderCloudEnabled={customerMessagingCloudEnabled}
                reminderConfigEnabled={customerReminderConfig?.enabled === true}
                reminderConfigError={customerReminderLoading ? 'Cargando historial de recordatorios...' : customerReminderError}
                canManageReminders={canManageCustomerReminders}
                reminderLoadingAction={customerReminderAction}
                reminderFeedbackByCustomer={customerReminderFeedback}
                onScheduleReminder={handleScheduleReminder}
                onCancelReminder={handleCancelReminder}
                onRescheduleReminder={handleRescheduleReminder}
              />}
            </section>
            </>
          )}
        </div>

        <section
          id="customers-panel-add"
          className="ui-section customers-page__content customers-page__tab-panel"
          role="tabpanel"
          aria-labelledby="customers-tab-add"
          tabIndex={activeTab === 'add' ? 0 : -1}
          hidden={activeTab !== 'add'}
        >
          {activeTab === 'add' && (
            <CustomerForm
              onSave={handleSaveCustomer}
              onCancel={() => handleTabChange('list')}
              customerToEdit={editingCustomer}
              latestCustomer={latestEditingCustomer}
              globalCreditLimit={globalCreditLimit}
            />
          )}
        </section>

        <section
          id="customers-panel-message-config"
          className="ui-section customers-page__content customers-page__cloud-panel customers-page__tab-panel"
          role="tabpanel"
          aria-labelledby="customers-tab-message-config"
          tabIndex={activeTab === 'message-config' ? 0 : -1}
          hidden={activeTab !== 'message-config'}
        >
          {activeTab === 'message-config' && canRenderCustomerMessagingCloud && (
            <CustomerMessageTemplatesSettings />
          )}
          {activeTab === 'message-config' && canDiscoverCustomerMessaging && (
            <CustomerMessagingProShowcase feature="message-config" />
          )}
        </section>

        <section
          id="customers-panel-reminders"
          className="ui-section customers-page__content customers-page__cloud-panel customers-page__tab-panel"
          role="tabpanel"
          aria-labelledby="customers-tab-reminders"
          tabIndex={activeTab === 'reminders' ? 0 : -1}
          hidden={activeTab !== 'reminders'}
        >
          {activeTab === 'reminders' && canRenderCustomerMessagingCloud && (
            <CustomerMessageAutomationSettings />
          )}
          {activeTab === 'reminders' && canDiscoverCustomerMessaging && (
            <CustomerMessagingProShowcase feature="reminders" />
          )}
        </section>
      </main>

      <PurchaseHistoryModal
        show={isHistoryModalOpen}
        onClose={handleCloseModals}
        customer={selectedCustomer}
        isCloudCredit={customerCreditRepository.getMode().cloudEnabled}
      />

      <AbonoModal
        show={isAbonoModalOpen && (canRegisterAbonos || isAbonoConfirmationPending)}
        onClose={handleCloseModals}
        onConfirmAbono={handleConfirmAbono}
        customer={selectedCustomer}
        isCloudCredit={customerCreditRepository.getMode().cloudEnabled}
        isBlocked={isAbonoBlocked}
        blockedReason={abonoBlockedReason}
        cashSession={effectiveAbonoCashSession}
        cashActor={cashActor}
        authoritativePendingSales={abonoPendingNotes}
        cloudAllocationStatus={abonoAllocationStatus}
        onReloadPendingSales={() => loadAbonoPendingNotes(selectedCustomer)}
        pendingCloudPayment={pendingCloudPayment}
        onRecoverPending={handleRecoverPendingAbono}
        showLoyaltyNotice={Boolean(isCloudCredit && pharmacyLoyaltyAccess.isEligible)}
      />

      <LayawayModal
        show={isLayawayModalOpen}
        onClose={handleCloseModals}
        customer={selectedCustomer}
        canManageRefunds={canManageRefunds}
        actorIdentity={salesActorIdentity}
        onUpdate={() => {
          // Apartados siguen fuera del alcance cloud Fase 1.
        }}
      />
    </>
  );
}
