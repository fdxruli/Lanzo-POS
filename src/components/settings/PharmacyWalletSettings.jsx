import { operationalSurface } from '../../pwa/bootSurface';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  getLoyaltyProgramPolicy,
  getLoyaltyFin01Compatibility,
  saveLoyaltyProgramPolicy,
  transitionLoyaltyProgram
} from '../../services/salesCloud/loyaltyWalletRepository';
import {
  copyStoredExclusionIds,
  LOYALTY_EXCLUSION_POLICY_FIELDS,
  validateStoredExclusionIds
} from '../../services/salesCloud/loyaltyWalletExclusionDraft';
import { classifySettingsAuthorityLoss } from '../../services/auth/settingsAuthorityLoss';
import { useNavigationGuard } from '../../hooks/useNavigationGuard';
import './PharmacyWalletSettings.css';

const LoyaltyExclusionManager = lazy(() => import('./LoyaltyExclusionManager'));

const DEFAULT_POLICY = {
  reference_reward_rate_percent: 2,
  margin_tiers: [
    { minimum_margin_percent: 15, reward_rate_percent: 1 },
    { minimum_margin_percent: 25, reward_rate_percent: 2 },
    { minimum_margin_percent: 40, reward_rate_percent: 3 }
  ],
  expiry_days: 180,
  minimum_available_balance: 10,
  maximum_redemption_percent: 20,
  monthly_budget: 0,
  maximum_reward_per_sale: 500,
  issuance_enabled: false,
  redemption_enabled: false,
  excluded_product_ids: [],
  excluded_category_ids: [],
  excluded_laboratory_ids: []
};

const toForm = (policy = {}, { strictExclusions = false } = {}) => ({
  ...DEFAULT_POLICY,
  ...policy,
  margin_tiers: Array.isArray(policy.margin_tiers) ? policy.margin_tiers : DEFAULT_POLICY.margin_tiers,
  ...copyStoredExclusionIds(policy, { strict: strictExclusions })
});

const parseDecimal = (value, { maxDecimals, min = 0, max }) => {
  const text = String(value ?? '').trim();
  const match = /^(?:(\d+)(?:\.(\d+))?|\.(\d+))$/.exec(text);
  if (!match) return null;

  const whole = (match[1] || '0').replace(/^0+(?=\d)/, '');
  const fraction = match[2] ?? match[3] ?? '';
  if (fraction.length > maxDecimals) return null;

  const normalized = `${whole}${fraction ? `.${fraction}` : ''}`;
  const number = Number(normalized);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return { normalized, number };
};

const MAX_MONEY = 999999999999;
const DECIMAL_RULES = Object.freeze({
  percent: { maxDecimals: 4, min: 0, max: 100 },
  money: { maxDecimals: 2, min: 0, max: MAX_MONEY },
  expiry: { maxDecimals: 0, min: 1, max: 3650 }
});
const NUMBER_FIELD_RULES = Object.freeze({
  reference_reward_rate_percent: { rule: 'percent', message: 'Tasa de referencia: usa un porcentaje de 0 a 100 con hasta 4 decimales.' },
  expiry_days: { rule: 'expiry', message: 'La vigencia debe ser un número entero entre 1 y 3650 días.' },
  minimum_available_balance: { rule: 'money', message: 'Saldo mínimo: usa un importe de 0 a 999,999,999,999 con hasta 2 decimales.' },
  maximum_redemption_percent: { rule: 'percent', message: 'Canje máximo por venta: usa un porcentaje de 0 a 100 con hasta 4 decimales.' },
  monthly_budget: { rule: 'money', message: 'Presupuesto mensual: usa un importe de 0 a 999,999,999,999 con hasta 2 decimales.' },
  maximum_reward_per_sale: { rule: 'money', message: 'Recompensa máxima por venta: usa un importe de 0 a 999,999,999,999 con hasta 2 decimales.' }
});
const normalizedNumber = (key, value) => parseDecimal(value, DECIMAL_RULES[NUMBER_FIELD_RULES[key].rule])?.number;
const numberValue = (value) => Number(value);
const validatePolicy = (policy = {}) => {
  const errors = {};
  const validateNumber = (key, value, label) => {
    const field = NUMBER_FIELD_RULES[key];
    const parsed = parseDecimal(value, DECIMAL_RULES[field.rule]);
    if (!parsed) {
      errors[key] = label ? field.message.replace(/^[^:]+:/, `${label}:`) : field.message;
      return null;
    }
    return parsed.number;
  };

  Object.entries(NUMBER_FIELD_RULES).forEach(([key]) => validateNumber(key, policy[key]));

  if (!Array.isArray(policy.margin_tiers) || policy.margin_tiers.length !== 3) {
    errors.margin_tiers = 'Se requieren exactamente tres tramos de margen.';
  } else {
    let previousMargin = null;
    policy.margin_tiers.forEach((tier, index) => {
      const minimumKey = `margin_tiers.${index}.minimum_margin_percent`;
      const rewardKey = `margin_tiers.${index}.reward_rate_percent`;
      const margin = parseDecimal(tier?.minimum_margin_percent, DECIMAL_RULES.percent)?.number;
      if (margin === undefined) {
        errors[minimumKey] = `Margen mínimo del tramo ${index + 1}: usa un porcentaje de 0 a 100 con hasta 4 decimales.`;
      }
      if (!parseDecimal(tier?.reward_rate_percent, DECIMAL_RULES.percent)) {
        errors[rewardKey] = `Acumulación del tramo ${index + 1}: usa un porcentaje de 0 a 100 con hasta 4 decimales.`;
      }
      if (margin !== undefined && previousMargin !== null && margin <= previousMargin) {
        errors[minimumKey] = 'El margen mínimo debe ser mayor que el del tramo anterior.';
      }
      if (margin !== undefined) previousMargin = margin;
    });
  }

  const exclusionValidation = validateStoredExclusionIds(Object.fromEntries(
    Object.entries(LOYALTY_EXCLUSION_POLICY_FIELDS).map(([type, field]) => [type, policy[field]])
  ));
  Object.entries(LOYALTY_EXCLUSION_POLICY_FIELDS).forEach(([type, field]) => {
    if (!exclusionValidation[type].valid) errors[field] = exclusionValidation[type].message;
  });

  return errors;
};
const activationConfirmation = 'ACTIVAR MONEDERO';
const closureConfirmation = 'CERRAR MONEDERO';
const activationBlockersFor = (policy = {}, version = 0, metrics = {}, fin01Compatibility = null) => {
  if (Number(version) <= 0) return ['Guarda una política versionada antes de activar el monedero.'];

  const blockers = [];
  const issuanceEnabled = policy.issuance_enabled === true;
  const redemptionEnabled = policy.redemption_enabled === true;
  if (!issuanceEnabled && !redemptionEnabled) {
    blockers.push('Activa y guarda la acumulación o el canje en la política.');
  }
  if (issuanceEnabled) {
    const monthlyBudget = numberValue(policy.monthly_budget);
    const maximumReward = numberValue(policy.maximum_reward_per_sale);
    const expiryDays = numberValue(policy.expiry_days);
    if (!Number.isFinite(monthlyBudget) || monthlyBudget <= 0) blockers.push('La acumulación requiere un presupuesto mensual mayor que cero.');
    if (!Number.isFinite(maximumReward) || maximumReward <= 0) blockers.push('Define una recompensa máxima por venta mayor que cero.');
    if (!Number.isInteger(expiryDays) || expiryDays < 1 || expiryDays > 3650) blockers.push('Define una vigencia de recompensa de 1 a 3650 días.');
    if (policy.margin_tiers?.length !== 3 || !policy.margin_tiers?.some((tier) => numberValue(tier.reward_rate_percent) > 0)) {
      blockers.push('Define tres niveles de margen y al menos una tasa de acumulación mayor que cero.');
    }
    const monthlyUsed = numberValue(metrics.monthly_budget_used);
    if (Number.isFinite(monthlyBudget) && Number.isFinite(monthlyUsed) && monthlyBudget < monthlyUsed) {
      blockers.push('El presupuesto mensual es menor que lo ya utilizado.');
    }
  }
  const maximumRedemption = numberValue(policy.maximum_redemption_percent);
  if (redemptionEnabled && (!Number.isFinite(maximumRedemption)
    || maximumRedemption <= 0 || maximumRedemption > 100)) {
    blockers.push('El canje requiere un porcentaje máximo mayor que 0 y hasta 100.');
  }
  if (fin01Compatibility?.effective !== true) {
    if (fin01Compatibility?.mode === 'RECOVERY_ONLY') {
      blockers.push('FIN01 está en modo de solo recuperación; esta licencia no puede procesar ventas nuevas con el monedero.');
    } else if (fin01Compatibility?.reason === 'QA_PILOT_NOT_ENABLED' || fin01Compatibility?.activeProtocol === 1) {
      blockers.push('FIN01 v2 no está habilitado para esta licencia; la ruta efectiva sigue en FIN01 v1.');
    } else if (fin01Compatibility?.capabilityAdvertised === false) {
      blockers.push('El servidor no anuncia la capacidad loyalty_wallet_v1 para esta licencia.');
    } else if (fin01Compatibility) {
      blockers.push('La respuesta FIN01 no acredita el contrato v2, sus endpoints y la capacidad loyalty_wallet_v1.');
    } else {
      blockers.push('No se pudo verificar la compatibilidad FIN01 de esta licencia.');
    }
  }
  return blockers;
};
const friendlyError = (error, action = 'guardar') => {
  const signals = errorSignals(error);
  const matches = (token) => signals.some((signal) => signal.includes(token));
  if (matches('LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED') || matches('PHARMACY_PRO_CLOUD_REQUIRED')) {
    return 'La configuración requiere una licencia Farmacia Pro Cloud activa.';
  }
  if (matches('LOYALTY_POLICY_VERSION_CONFLICT') || matches('VERSION_CONFLICT')) {
    return 'La configuración cambió en otra sesión. Recarga antes de guardar.';
  }
  if (matches('LOYALTY_PROGRAM_CLOSED')) {
    return 'Otro administrador cerró el programa. El borrador se conserva para revisión y ya no puede guardarse.';
  }
  if (matches('LOYALTY_POLICY_NUMBER_INVALID')) return 'Revisa los campos numéricos: hay un valor que no coincide con el formato admitido.';
  if (matches('LOYALTY_POLICY_VALUE_OUT_OF_RANGE')) return 'La política contiene un porcentaje, importe o vigencia fuera de los límites permitidos.';
  if (matches('LOYALTY_POLICY_TIER_INVALID')) return 'Los tres márgenes deben ser estrictamente ascendentes y las tasas deben estar dentro de sus límites.';
  if (matches('LOYALTY_POLICY_EXCLUSIONS_INVALID')) return 'Revisa las listas de exclusión: cada una admite hasta 500 elementos.';
  if (matches('LOYALTY_POLICY_EXCLUSIONS_RESPONSE_INVALID')) return 'Cloud devolvió una política de exclusiones que no se pudo confirmar. Recarga la política antes de guardar.';
  if (matches('LOYALTY_EXCLUSION_REFERENCE_INVALID')) return 'Cloud rechazó una referencia nueva. Revisa las selecciones y vuelve a consultar el catálogo.';
  if (matches('LOYALTY_EXCLUSION_DUPLICATE')) return 'Cloud rechazó una referencia duplicada. El borrador se conserva para revisión.';
  if (matches('ACTIVATION_CONFIRMATION_REQUIRED')) return 'Confirma la activación con la frase solicitada.';
  if (matches('CLOSURE_CONFIRMATION_REQUIRED')) return 'Confirma el cierre con la frase solicitada.';
  if (matches('MONTHLY_BUDGET_BELOW_USAGE')) return 'El presupuesto mensual es menor que el monto ya utilizado.';
  if (matches('CUSTOMER_BALANCES_OUTSTANDING')) return 'No se puede cerrar mientras existan saldos de clientes o recuperaciones pendientes.';
  if (matches('RESTORABLE_REDEMPTIONS_OUTSTANDING')) return 'No se puede cerrar mientras haya ventas con canjes cuya cancelación aún pueda restituir derechos.';
  if (matches('POLICY_FEATURES_DISABLED')) return 'Activa explícitamente la acumulación o el canje y guarda la política antes de continuar.';
  if (matches('POLICY_COMMERCIAL_LIMITS_INVALID')) return 'La política requiere límites comerciales válidos antes de activar el monedero.';
  if (matches('LOYALTY_FIN01_V2_REQUIRED')) return 'No se puede activar el monedero: FIN01 v2 efectivo y loyalty_wallet_v1 son requisitos para esta licencia.';
  if (matches('STATUS_CONFLICT') || matches('TRANSITION_INVALID')) return 'El estado cambió en otra sesión. Se actualizará la información antes de reintentar.';
  if (matches('IDEMPOTENCY_CONFLICT')) return 'La operación ya existe con otros datos. Recarga el estado antes de continuar.';
  if (matches('POLICY_NOT_PERSISTED') || matches('POLICY_UNAVAILABLE')) return 'Guarda una política versionada antes de cambiar el estado del programa.';
  if (matches('POLICY_')) return 'Revisa los porcentajes, importes y listas de exclusión.';
  if (matches('LOYALTY_PROGRAM_UNAVAILABLE')) return 'El servidor indica que el programa de fidelización no está disponible para esta licencia.';
  if (matches('LIFECYCLE')) return 'No se pudo cambiar el estado del programa. Recarga la configuración e inténtalo de nuevo.';
  if (isStructuredDomainRejection(error)) return 'El servidor rechazó la solicitud. Revisa la configuración e inténtalo de nuevo.';
  if (isNetworkFailure(error)) {
    const actionLabel = action === 'consultar' ? 'consultar el monedero' : action === 'cambiar estado' ? 'cambiar el estado del monedero' : 'guardar la configuración';
    return `No se pudo ${actionLabel}. Verifica tu conexión e inténtalo de nuevo.`;
  }
  return 'No se pudo validar la respuesta del servidor. Inténtalo de nuevo.';
};
const errorSignals = (error) => [error?.code, error?.message, error?.details, error?.hint, typeof error === 'string' ? error : null]
  .filter((signal) => signal !== undefined && signal !== null)
  .map((signal) => String(signal).toUpperCase());
const isStructuredDomainRejection = (error) => errorSignals(error).some((signal) => (
  signal === 'P0001' || signal.includes('LOYALTY_')
));
const isNetworkFailure = (error) => {
  const signals = errorSignals(error);
  return error?.name === 'AbortError'
    || error?.name === 'TypeError'
    || signals.some((signal) => /NETWORK|FETCH|CONNECTION|TIMEOUT|ECONN|ENOTFOUND|OFFLINE/.test(signal));
};
const isPharmacyLicenseRequired = (error) => errorSignals(error).some((signal) => (
  signal.includes('LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED') || signal.includes('PHARMACY_PRO_CLOUD_REQUIRED')
));

const createInitialState = (contextKey) => ({
  loading: true,
  saving: false,
  transitioning: false,
  unavailable: false,
  unavailableMessage: null,
  version: 0,
  status: 'draft',
  metrics: null,
  policy: toForm(),
  fin01Compatibility: null,
  error: null,
  loadError: null,
  saved: false,
  dirty: false,
  versionConflict: false,
  contextKey
});

const settingsAuthoritySignature = (actorHandle, contextKey, licenseKey) => JSON.stringify({
  contextKey,
  licenseKey: licenseKey || null,
  actorKey: actorHandle?.actorKey || null,
  sessionId: actorHandle?.sessionId || null,
  generation: actorHandle?.generation ?? null,
  permissions: Array.isArray(actorHandle?.permissions)
    ? [...actorHandle.permissions].sort()
    : null,
  tenant: {
    opaqueId: actorHandle?.tenant?.opaqueId || null,
    databaseName: actorHandle?.tenant?.databaseName || null,
    generation: actorHandle?.tenant?.generation ?? null
  },
  deviceRef: actorHandle?.deviceRef || null
});

export default function PharmacyWalletSettings({ licenseKey, contextKey = licenseKey, captureSettingsAction }) {
  const requestContextKey = contextKey || licenseKey || 'unknown';
  const requestContextKeyRef = useRef(requestContextKey);
  requestContextKeyRef.current = requestContextKey;
  const captureSettingsActionRef = useRef(captureSettingsAction);
  captureSettingsActionRef.current = captureSettingsAction;
  const [rawState, setState] = useState(() => createInitialState(requestContextKey));
  // A context change is visible during render, before effects run. Hide the old
  // tenant's data immediately instead of waiting for the load effect to clear it.
  const state = rawState.contextKey === requestContextKey ? rawState : createInitialState(requestContextKey);
  const validationErrors = validatePolicy(state.policy);
  const hasValidationErrors = Object.keys(validationErrors).length > 0;
  const [retryCount, setRetryCount] = useState(0);
  const [authorityRevision, setAuthorityRevision] = useState(0);
  const startedRetryCountRef = useRef(retryCount);
  const [pendingTransition, setPendingTransition] = useState(null);
  const [confirmationText, setConfirmationText] = useState('');
  const transitionOperationRef = useRef(null);
  const confirmationInputRef = useRef(null);
  const authorityEpochRef = useRef(0);
  const authorityLostContextRef = useRef(null);
  const operationGenerationRef = useRef(0);
  const generationContextKeyRef = useRef(requestContextKey);
  const generationLicenseKeyRef = useRef(licenseKey);
  const settingsAuthorityRef = useRef(null);
  const createOperationToken = useCallback(() => ({
    contextKey: requestContextKey,
    generation: operationGenerationRef.current,
    authorityEpoch: authorityEpochRef.current
  }), [requestContextKey]);
  const isOperationCurrent = useCallback((operation) => Boolean(operation)
    && requestContextKeyRef.current === operation.contextKey
    && generationContextKeyRef.current === operation.contextKey
    && operationGenerationRef.current === operation.generation
    && authorityEpochRef.current === operation.authorityEpoch, []);
  const setOperationState = useCallback((operation, updater) => setState((current) => (
    isOperationCurrent(operation) ? updater(current) : current
  )), [isOperationCurrent]);

  // Invalidate requests synchronously at commit time, before passive effects or
  // promise continuations can observe a reused A → B → A context key.
  useLayoutEffect(() => {
    if (generationContextKeyRef.current === requestContextKey
      && generationLicenseKeyRef.current === licenseKey) return;
    generationContextKeyRef.current = requestContextKey;
    generationLicenseKeyRef.current = licenseKey;
    operationGenerationRef.current += 1;
    authorityEpochRef.current += 1;
    authorityLostContextRef.current = null;
    settingsAuthorityRef.current = null;
    transitionOperationRef.current = null;
  }, [licenseKey, requestContextKey]);

  const closedDraftPending = state.status === 'closed' && state.dirty;
  const closedDraftNavigationMessage = 'El programa está cerrado. El borrador se conserva para revisión, pero no puede guardarse. Salir descartará el borrador.';
  const exclusionIdsByType = useMemo(() => ({
    product: state.policy.excluded_product_ids,
    category: state.policy.excluded_category_ids,
    laboratory: state.policy.excluded_laboratory_ids
  }), [state.policy.excluded_product_ids, state.policy.excluded_category_ids, state.policy.excluded_laboratory_ids]);

  const handleAuthorityLost = useCallback((expectedContextKey, reason, expectedGeneration = operationGenerationRef.current) => {
    if (expectedContextKey !== requestContextKey) return;
    if (generationContextKeyRef.current !== expectedContextKey
      || operationGenerationRef.current !== expectedGeneration) return;
    if (authorityLostContextRef.current === expectedContextKey) return;
    authorityEpochRef.current += 1;
    authorityLostContextRef.current = expectedContextKey;
    settingsAuthorityRef.current = null;
    transitionOperationRef.current = null;
    setPendingTransition(null);
    setConfirmationText('');
    setState((current) => {
      if (current.contextKey !== expectedContextKey
        || generationContextKeyRef.current !== expectedContextKey
        || operationGenerationRef.current !== expectedGeneration) return current;
      if (reason === 'license') {
        return {
          ...createInitialState(requestContextKey),
          loading: false,
          unavailable: true,
          unavailableMessage: 'La licencia actual ya no cumple los requisitos de Farmacia Pro Cloud.'
        };
      }
      const message = reason === 'permission'
        ? 'El actor ya no tiene permiso para controlar esta configuración. Vuelve a verificar tu acceso.'
        : reason === 'session'
          ? 'La sesión cambió o venció. Vuelve a validar tu acceso antes de editar el monedero.'
          : 'El contexto del negocio cambió. Vuelve a verificar la autoridad y la generación del tenant.';
      return { ...createInitialState(requestContextKey), loading: false, loadError: message };
    });
  }, [requestContextKey]);

  // A refreshed React callback is not itself an authority change. Capture and
  // validate the effective actor/tenant/license binding before deciding whether
  // an in-flight policy operation must be invalidated and reloaded.
  useLayoutEffect(() => {
    const previousAuthority = settingsAuthorityRef.current;
    let actorHandle;
    try {
      actorHandle = captureSettingsActionRef.current?.('settings_controls');
      if (typeof actorHandle?.assertCurrent !== 'function') {
        throw new Error('SETTINGS_AUTHORITY_HANDLE_UNAVAILABLE');
      }
      actorHandle.assertCurrent('settings_controls');
    } catch (error) {
      const authorityReason = classifySettingsAuthorityLoss(error);
      if (authorityReason) {
        settingsAuthorityRef.current = null;
        handleAuthorityLost(requestContextKey, authorityReason);
        return;
      }

      const previousAuthorityMatchesContext = previousAuthority?.contextKey === requestContextKey
        && previousAuthority.licenseKey === licenseKey
        && generationContextKeyRef.current === requestContextKey
        && generationLicenseKeyRef.current === licenseKey
        && settingsAuthorityRef.current === previousAuthority
        && previousAuthority.signature === settingsAuthoritySignature(
          previousAuthority.actorHandle, requestContextKey, licenseKey
        );
      if (previousAuthorityMatchesContext) {
        try {
          previousAuthority.actorHandle.assertCurrent('settings_controls');
        } catch (previousAuthorityError) {
          settingsAuthorityRef.current = null;
          handleAuthorityLost(
            requestContextKey,
            classifySettingsAuthorityLoss(previousAuthorityError) || 'context'
          );
          return;
        }

        // Revalidation of the previous handle succeeded. A transient failure
        // while capturing its replacement must not invalidate a live draft or
        // any operation already running under that same authority.
        if (settingsAuthorityRef.current === previousAuthority
          && generationContextKeyRef.current === requestContextKey
          && generationLicenseKeyRef.current === licenseKey
          && previousAuthority.signature === settingsAuthoritySignature(
            previousAuthority.actorHandle, requestContextKey, licenseKey
          )) return;
      }

      settingsAuthorityRef.current = null;
      if (previousAuthority?.contextKey === requestContextKey
        && previousAuthority.licenseKey === licenseKey) {
        operationGenerationRef.current += 1;
        transitionOperationRef.current = null;
        setPendingTransition(null);
        setConfirmationText('');
        setState((current) => current.contextKey === requestContextKey
          ? createInitialState(requestContextKey)
          : current);
        setAuthorityRevision((current) => current + 1);
      }
      return;
    }

    const signature = settingsAuthoritySignature(actorHandle, requestContextKey, licenseKey);
    settingsAuthorityRef.current = {
      contextKey: requestContextKey,
      licenseKey,
      signature,
      actorHandle
    };
    if (previousAuthority?.contextKey === requestContextKey
      && previousAuthority.licenseKey === licenseKey
      && previousAuthority.signature !== signature) {
      operationGenerationRef.current += 1;
      transitionOperationRef.current = null;
      setPendingTransition(null);
      setConfirmationText('');
      setState((current) => current.contextKey === requestContextKey
        ? createInitialState(requestContextKey)
        : current);
      setAuthorityRevision((current) => current + 1);
    }
  }, [captureSettingsAction, handleAuthorityLost, licenseKey, requestContextKey]);

  const renderedOperationGeneration = operationGenerationRef.current;
  const handleAuthorityLostFromManager = useCallback((expectedContextKey, reason) => (
    handleAuthorityLost(expectedContextKey, reason, renderedOperationGeneration)
  ), [handleAuthorityLost, renderedOperationGeneration]);
  const restartPolicyLoad = useCallback(() => {
    operationGenerationRef.current += 1;
    transitionOperationRef.current = null;
    setRetryCount((current) => current + 1);
  }, []);

  useNavigationGuard({
    enabled: state.contextKey === requestContextKey && (state.dirty || state.saving || state.versionConflict),
    title: '¿Salir de la configuración del monedero?',
    message: state.saving
      ? 'Hay un guardado del monedero en curso. Salir ahora cerrará este borrador; espera la confirmación de Cloud si necesitas verificar el resultado.'
      : closedDraftPending
        ? closedDraftNavigationMessage
      : state.versionConflict
        ? 'Hay un conflicto de versión pendiente de revisión. Salir cerrará el borrador sin sobrescribir la política más reciente.'
        : 'Hay cambios del monedero que todavía no están guardados en Cloud. Puedes seguir editando, guardar la política o confirmar que quieres descartar este borrador.',
    confirmButtonText: 'Descartar y salir',
    cancelButtonText: 'Continuar editando'
  });

  const updateExclusionIds = (type, nextIds, actorHandle) => {
    if (generationContextKeyRef.current !== requestContextKey
      || operationGenerationRef.current !== renderedOperationGeneration
      || authorityLostContextRef.current === requestContextKey) return;
    const field = LOYALTY_EXCLUSION_POLICY_FIELDS[type];
    if (!field) return;
    try {
      if (typeof actorHandle?.assertCurrent !== 'function') throw new Error('ACTOR_CONTEXT_STALE');
      actorHandle.assertCurrent('settings_controls');
    } catch {
      handleAuthorityLost(requestContextKey, 'permission', renderedOperationGeneration);
      return;
    }
    setState((current) => {
      if (current.contextKey !== requestContextKey
        || generationContextKeyRef.current !== requestContextKey
        || operationGenerationRef.current !== renderedOperationGeneration) return current;
      const previous = current.policy[field];
      const next = typeof nextIds === 'function' ? nextIds(previous) : nextIds;
      if (!Array.isArray(next) || next.length > 500 || next.some((id) => typeof id !== 'string' || !id.trim())) {
        return { ...current, error: 'La lista de exclusiones no cumple el límite o el formato admitido.' };
      }
      return {
        ...current,
        saved: false,
        dirty: true,
        error: current.versionConflict ? current.error : null,
        policy: { ...current.policy, [field]: next }
      };
    });
  };

  useEffect(() => {
    let active = true;
    const isExplicitRetry = startedRetryCountRef.current !== retryCount;
    startedRetryCountRef.current = retryCount;
    if (authorityLostContextRef.current === requestContextKey && !isExplicitRetry) {
      return () => { active = false; };
    }
    operationGenerationRef.current += 1;
    generationContextKeyRef.current = requestContextKey;
    const operation = createOperationToken();
    authorityLostContextRef.current = null;
    transitionOperationRef.current = null;
    setPendingTransition(null);
    setConfirmationText('');
    setOperationState(operation, () => createInitialState(requestContextKey));
    let handle;
    try {
      const authority = settingsAuthorityRef.current;
      handle = authority?.contextKey === requestContextKey && authority.licenseKey === licenseKey
        ? authority.actorHandle
        : captureSettingsActionRef.current?.('settings_controls');
      if (typeof handle?.assertCurrent !== 'function') {
        throw new Error('SETTINGS_AUTHORITY_HANDLE_UNAVAILABLE');
      }
      handle.assertCurrent('settings_controls');
      settingsAuthorityRef.current = {
        contextKey: requestContextKey,
        licenseKey,
        signature: settingsAuthoritySignature(handle, requestContextKey, licenseKey),
        actorHandle: handle
      };
    } catch (error) {
      const authorityReason = classifySettingsAuthorityLoss(error);
      if (authorityReason) {
        handleAuthorityLost(requestContextKey, authorityReason, operation.generation);
        return () => { active = false; };
      }
      setOperationState(operation, () => ({
        ...createInitialState(requestContextKey),
        loading: false,
        loadError: 'La sesión o el permiso de configuración no autoriza esta consulta.'
      }));
      return () => { active = false; };
    }
    Promise.allSettled([
      getLoyaltyProgramPolicy({ licenseKey, actorHandle: handle }),
      getLoyaltyFin01Compatibility({ licenseKey, actorHandle: handle })
    ]).then(([policyRead, compatibilityRead]) => {
      if (!active || !isOperationCurrent(operation)) return;
      handle.assertCurrent('settings_controls');
      if (policyRead.status === 'rejected') throw policyRead.reason;
      if (compatibilityRead.status === 'rejected') {
        const authorityReason = classifySettingsAuthorityLoss(compatibilityRead.reason);
        if (authorityReason) {
          handleAuthorityLost(requestContextKey, authorityReason, operation.generation);
          return;
        }
      }
      if (compatibilityRead.status === 'rejected' && isPharmacyLicenseRequired(compatibilityRead.reason)) {
        setOperationState(operation, () => ({
          ...createInitialState(requestContextKey),
          loading: false,
          unavailable: true,
          unavailableMessage: 'La licencia actual ya no cumple los requisitos de Farmacia Pro Cloud.'
        }));
        return;
      }
      const result = policyRead.value;
      if (result?.success !== true) {
        const authorityReason = classifySettingsAuthorityLoss(result);
        if (authorityReason) {
          handleAuthorityLost(requestContextKey, authorityReason, operation.generation);
          return;
        }
        if (isPharmacyLicenseRequired(result)) {
          setOperationState(operation, () => ({
            ...createInitialState(requestContextKey),
            loading: false,
            unavailable: true,
            unavailableMessage: 'La licencia actual no cumple los requisitos de Farmacia Pro Cloud.'
          }));
          return;
        }
        if (isStructuredDomainRejection(result) && !errorSignals(result).some((signal) => signal.includes('LOYALTY_PROGRAM_UNAVAILABLE'))) {
          setOperationState(operation, () => ({
            ...createInitialState(requestContextKey),
            loading: false,
            loadError: friendlyError(result, 'consultar')
          }));
          return;
        }
        setOperationState(operation, () => ({
          ...createInitialState(requestContextKey),
          loading: false,
          unavailable: true,
          unavailableMessage: 'El servidor indica que el programa de fidelización no está disponible para esta licencia.'
        }));
        return;
      }
      setOperationState(operation, () => ({
        loading: false, saving: false, unavailable: false,
        version: Number(result.policy_version || 0),
        status: result.program_status || 'draft',
        metrics: result, policy: toForm(result.policy, { strictExclusions: true }),
        fin01Compatibility: compatibilityRead.status === 'fulfilled' ? compatibilityRead.value : null,
        error: null, loadError: null, saved: false, versionConflict: false,
        contextKey: requestContextKey
      }));
    }).catch((error) => {
      if (!active || !isOperationCurrent(operation)) return;
      const authorityReason = classifySettingsAuthorityLoss(error);
      if (authorityReason) {
        handleAuthorityLost(requestContextKey, authorityReason, operation.generation);
        return;
      }
      try { handle.assertCurrent('settings_controls'); } catch (authorityError) {
        handleAuthorityLost(requestContextKey, classifySettingsAuthorityLoss(authorityError) || 'context', operation.generation);
        return;
      }
      if (isPharmacyLicenseRequired(error)) {
        setOperationState(operation, () => ({
          ...createInitialState(requestContextKey),
          loading: false,
          unavailable: true,
          unavailableMessage: 'La licencia actual ya no cumple los requisitos de Farmacia Pro Cloud.'
        }));
        return;
      }
      setOperationState(operation, () => ({
        ...createInitialState(requestContextKey),
        loading: false,
        loadError: friendlyError(error, 'consultar')
      }));
    });
    return () => { active = false; };
  }, [authorityRevision, createOperationToken, handleAuthorityLost, isOperationCurrent, licenseKey, requestContextKey, retryCount, setOperationState]);

  useEffect(() => {
    if (pendingTransition) confirmationInputRef.current?.focus();
  }, [pendingTransition]);

  const update = (key, value) => setState((current) => ({
    ...current,
    saved: false,
    dirty: true,
    error: current.versionConflict ? current.error : null,
    policy: { ...current.policy, [key]: value }
  }));

  const updateTier = (index, key, value) => setState((current) => ({
    ...current,
    saved: false,
    dirty: true,
    error: current.versionConflict ? current.error : null,
    policy: {
      ...current.policy,
      margin_tiers: current.policy.margin_tiers.map((tier, tierIndex) => (
        tierIndex === index ? { ...tier, [key]: value } : tier
      ))
    }
  }));

  const save = async (event) => {
    if (event.target !== event.currentTarget) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    if (authorityLostContextRef.current === requestContextKey
      || state.saving || state.transitioning || state.loading || state.unavailable || state.loadError || state.status === 'closed' || state.versionConflict) return;
    if (Object.keys(validatePolicy(state.policy)).length > 0) return;
    const operation = createOperationToken();
    if (!isOperationCurrent(operation)) return;
    let handle;
    try {
      handle = captureSettingsAction('settings_controls');
      handle.assertCurrent('settings_controls');
    } catch (error) {
      if (!isOperationCurrent(operation)) return;
      const authorityReason = classifySettingsAuthorityLoss(error);
      if (authorityReason) {
        handleAuthorityLost(requestContextKey, authorityReason, operation.generation);
        return;
      }
      setOperationState(operation, (current) => current.contextKey === requestContextKey
        ? { ...current, error: 'La sesión o el permiso de configuración cambió. Vuelve a abrir esta sección.' }
        : current);
      return;
    }
    let exactExclusionArrays;
    try {
      exactExclusionArrays = copyStoredExclusionIds(state.policy, { strict: true });
    } catch {
      setOperationState(operation, (current) => current.contextKey === requestContextKey
        ? { ...current, error: 'No se pudieron validar las referencias históricas. Recarga la política antes de guardar.' }
        : current);
      return;
    }
    const policy = {
      ...state.policy,
      reference_reward_rate_percent: normalizedNumber('reference_reward_rate_percent', state.policy.reference_reward_rate_percent),
      margin_tiers: state.policy.margin_tiers.map((tier) => ({
        minimum_margin_percent: parseDecimal(tier.minimum_margin_percent, DECIMAL_RULES.percent).number,
        reward_rate_percent: parseDecimal(tier.reward_rate_percent, DECIMAL_RULES.percent).number
      })),
      expiry_days: normalizedNumber('expiry_days', state.policy.expiry_days),
      minimum_available_balance: normalizedNumber('minimum_available_balance', state.policy.minimum_available_balance),
      maximum_redemption_percent: normalizedNumber('maximum_redemption_percent', state.policy.maximum_redemption_percent),
      monthly_budget: normalizedNumber('monthly_budget', state.policy.monthly_budget),
      maximum_reward_per_sale: normalizedNumber('maximum_reward_per_sale', state.policy.maximum_reward_per_sale),
      ...exactExclusionArrays
    };
    setOperationState(operation, (current) => current.contextKey === requestContextKey
      ? { ...current, saving: true, error: null, saved: false }
      : current);
    try {
      const result = await saveLoyaltyProgramPolicy({
        licenseKey, expectedVersion: state.version, policy, actorHandle: handle
      });
      if (!isOperationCurrent(operation)) return;
      handle.assertCurrent('settings_controls');
      if (result?.success !== true) {
        throw result || new Error('LOYALTY_POLICY_SAVE_FAILED');
      }
      const confirmedExclusionArrays = copyStoredExclusionIds(result.policy, { strict: true });
      const savedPolicy = toForm({ ...policy, ...(result.policy || {}), ...confirmedExclusionArrays }, { strictExclusions: true });
      setOperationState(operation, (current) => current.contextKey !== requestContextKey ? current : ({
        ...current, saving: false, saved: true, dirty: false, versionConflict: false, version: Number(result.policy_version || current.version),
        status: result.program_status || current.status, policy: savedPolicy, error: null,
        metrics: {
          ...(current.metrics || {}),
          success: true,
          policy: savedPolicy,
          program_status: result.program_status || current.status,
          policy_version: Number(result.policy_version || current.version),
          monthly_budget_limit: Number(savedPolicy.monthly_budget || 0)
        }
      }));
    } catch (error) {
      if (!isOperationCurrent(operation)) return;
      const authorityReason = classifySettingsAuthorityLoss(error);
      if (authorityReason) {
        handleAuthorityLost(requestContextKey, authorityReason, operation.generation);
        return;
      }
      try { handle.assertCurrent('settings_controls'); } catch (authorityError) {
        handleAuthorityLost(requestContextKey, classifySettingsAuthorityLoss(authorityError) || 'context', operation.generation);
        return;
      }
      if (isPharmacyLicenseRequired(error)) {
        handleAuthorityLost(requestContextKey, 'license', operation.generation);
        return;
      }
      const programClosed = errorSignals(error).some((signal) => signal.includes('LOYALTY_PROGRAM_CLOSED'));
      setOperationState(operation, (current) => current.contextKey !== requestContextKey ? current : ({
        ...current,
        saving: false,
        saved: false,
        status: programClosed ? 'closed' : current.status,
        versionConflict: !programClosed && errorSignals(error).some((signal) => signal.includes('LOYALTY_POLICY_VERSION_CONFLICT') || signal.includes('VERSION_CONFLICT')),
        error: friendlyError(error, 'guardar')
      }));
    }
  };

  const requestTransition = async (transition) => {
    if (authorityLostContextRef.current === requestContextKey
      || state.saving || state.transitioning || state.loading || state.unavailable || state.loadError || state.dirty) return;
    const operation = createOperationToken();
    if (!isOperationCurrent(operation)) return;
    let handle;
    try {
      handle = captureSettingsAction('settings_controls');
      handle.assertCurrent('settings_controls');
    } catch (error) {
      if (!isOperationCurrent(operation)) return;
      const authorityReason = classifySettingsAuthorityLoss(error);
      if (authorityReason) {
        handleAuthorityLost(requestContextKey, authorityReason, operation.generation);
        return;
      }
      setOperationState(operation, (current) => current.contextKey === requestContextKey
        ? { ...current, error: 'La sesión o el permiso de configuración cambió. Vuelve a abrir esta sección.' }
        : current);
      return;
    }

    const operationSignature = `${transition}:${state.status}:${state.version}`;
    if (transitionOperationRef.current?.signature !== operationSignature) {
      const idempotencyKey = globalThis.crypto?.randomUUID?.();
      if (!idempotencyKey) {
        setOperationState(operation, (current) => current.contextKey === requestContextKey
          ? { ...current, error: 'No se pudo crear una clave segura para esta operación. Recarga la página e inténtalo de nuevo.' }
          : current);
        return;
      }
      transitionOperationRef.current = { signature: operationSignature, idempotencyKey };
    }

    const confirmation = ['activate', 'resume'].includes(transition)
      ? 'ACTIVATE PHARMACY WALLET'
      : transition === 'close' ? 'CLOSE PHARMACY WALLET' : null;
    setOperationState(operation, (current) => current.contextKey === requestContextKey
      ? { ...current, transitioning: true, error: null, saved: false }
      : current);
    try {
      const result = await transitionLoyaltyProgram({
        licenseKey,
        transition,
        expectedStatus: state.status,
        expectedPolicyVersion: state.version,
        idempotencyKey: transitionOperationRef.current.idempotencyKey,
        confirmation,
        actorHandle: handle
      });
      if (!isOperationCurrent(operation)) return;
      handle.assertCurrent('settings_controls');
      if (result?.success !== true) {
        const authorityReason = classifySettingsAuthorityLoss(result);
        if (authorityReason) {
          transitionOperationRef.current = null;
          handleAuthorityLost(requestContextKey, authorityReason, operation.generation);
          return;
        }
        // A returned rejection is definitive and audited; an explicit retry
        // after the operator resolves its cause needs a fresh idempotency key.
        transitionOperationRef.current = null;
        if (isPharmacyLicenseRequired(result)) {
          setPendingTransition(null);
          setConfirmationText('');
          handleAuthorityLost(requestContextKey, 'license', operation.generation);
          return;
        }
        if (['STATUS_CONFLICT', 'VERSION_CONFLICT', 'IDEMPOTENCY_CONFLICT'].some((token) => (
          errorSignals(result).some((signal) => signal.includes(token))
        ))) {
          transitionOperationRef.current = null;
          setPendingTransition(null);
          setConfirmationText('');
          restartPolicyLoad();
        }
        setOperationState(operation, (current) => current.contextKey !== requestContextKey ? current : ({ ...current, transitioning: false, error: friendlyError(result, 'cambiar estado') }));
        return;
      }

      if (result.idempotent_replay === true) {
        transitionOperationRef.current = null;
        setPendingTransition(null);
        setConfirmationText('');
        setOperationState(operation, (current) => current.contextKey !== requestContextKey ? current : ({ ...current, transitioning: false }));
        restartPolicyLoad();
        return;
      }

      transitionOperationRef.current = null;
      setPendingTransition(null);
      setConfirmationText('');
      setOperationState(operation, (current) => current.contextKey !== requestContextKey ? current : ({
        ...current,
        transitioning: false,
        saved: false,
        error: null,
        status: result.program_status || current.status,
        version: Number(result.policy_version || current.version),
        metrics: {
          ...(current.metrics || {}),
          program_status: result.program_status || current.status,
          budget_timezone: result.budget_timezone,
          business_timezone: result.business_timezone,
          policy_version: Number(result.policy_version || current.version)
        }
      }));
    } catch (error) {
      if (!isOperationCurrent(operation)) return;
      const authorityReason = classifySettingsAuthorityLoss(error);
      if (authorityReason) {
        transitionOperationRef.current = null;
        handleAuthorityLost(requestContextKey, authorityReason, operation.generation);
        return;
      }
      try { handle.assertCurrent('settings_controls'); } catch (authorityError) {
        const assertionReason = classifySettingsAuthorityLoss(authorityError);
        transitionOperationRef.current = null;
        setPendingTransition(null);
        setConfirmationText('');
        handleAuthorityLost(requestContextKey, assertionReason || 'context', operation.generation);
        return;
      }
      if (isPharmacyLicenseRequired(error)) {
        transitionOperationRef.current = null;
        setPendingTransition(null);
        setConfirmationText('');
        handleAuthorityLost(requestContextKey, 'license', operation.generation);
        return;
      }
      setOperationState(operation, (current) => current.contextKey !== requestContextKey ? current : ({ ...current, transitioning: false, error: friendlyError(error, 'cambiar estado') }));
    }
  };

  const startTransition = (transition) => {
    if (transition === 'suspend') {
      void requestTransition(transition);
      return;
    }
    setPendingTransition(transition);
    setConfirmationText('');
  };

  const persistedPolicy = state.metrics?.policy || {};
  const activationBlockers = activationBlockersFor(
    persistedPolicy,
    state.version,
    state.metrics || {},
    state.fin01Compatibility
  );
  const canActivate = activationBlockers.length === 0;
  const confirmationPhrase = pendingTransition === 'close' ? closureConfirmation : activationConfirmation;
  const confirmationTitle = pendingTransition === 'close'
    ? 'Cerrar programa de monedero'
    : pendingTransition === 'resume' ? 'Reanudar monedero' : 'Activar monedero';
  const confirmationDescription = pendingTransition === 'close'
    ? 'El cierre es definitivo. No elimina movimientos ni saldos históricos, y se rechazará si quedan saldos de clientes o recuperaciones pendientes.'
    : 'El cambio solo se aplicará tras validar otra vez la licencia, la política guardada, el presupuesto y el actor administrativo.';
  const renderNumberField = (key, label, { min, max, step, hint } = {}) => {
    const inputId = `pharmacy-wallet-${key.replaceAll('_', '-')}`;
    const hintId = hint ? `${inputId}-hint` : null;
    const error = validationErrors[key];
    const describedBy = [hintId, error ? `${inputId}-error` : null].filter(Boolean).join(' ') || undefined;
    return (
      <div key={key} className="pharmacy-wallet-settings__field">
        <label htmlFor={inputId}>{label}</label>
        <input
          id={inputId}
          type="number"
          min={min}
          max={max}
          step={step}
          required
          disabled={state.saving || state.status === 'closed'}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={describedBy}
          value={state.policy[key] ?? ''}
          onChange={(event) => update(key, event.target.value)}
        />
        {hint && <small id={hintId}>{hint}</small>}
        {error && <span id={`${inputId}-error`} className="pharmacy-wallet-settings__field-error">{error}</span>}
      </div>
    );
  };
  const renderTierField = (index, key, label) => {
    const fieldKey = `margin_tiers.${index}.${key}`;
    const inputId = `pharmacy-wallet-margin-tier-${index + 1}-${key.replaceAll('_', '-')}`;
    const error = validationErrors[fieldKey];
    return (
      <div key={fieldKey} className="pharmacy-wallet-settings__field">
        <label htmlFor={inputId}>{label}</label>
        <input
          id={inputId}
          type="number"
          min="0"
          max="100"
          step="0.0001"
          required
          disabled={state.saving || state.status === 'closed'}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? `${inputId}-error` : undefined}
          value={state.policy.margin_tiers[index]?.[key] ?? ''}
          onChange={(event) => updateTier(index, key, event.target.value)}
        />
        {error && <span id={`${inputId}-error`} className="pharmacy-wallet-settings__field-error">{error}</span>}
      </div>
    );
  };
  if (state.contextKey !== requestContextKey) {
    return <section className="ui-card pharmacy-wallet-settings" aria-busy="true"><h3>Monedero de farmacia</h3><p role="status">Verificando el contexto de la licencia…</p></section>;
  }
  if (state.loading) return <section className="ui-card pharmacy-wallet-settings" aria-busy="true"><h3>Monedero de farmacia</h3><p role="status">Consultando configuración cloud…</p></section>;
  if (state.unavailable) {
    return (
      <section className="ui-card pharmacy-wallet-settings" role="status" aria-labelledby="pharmacy-wallet-unavailable-title">
        <h3 id="pharmacy-wallet-unavailable-title">Monedero de farmacia no disponible</h3>
        <p>{state.unavailableMessage}</p>
      </section>
    );
  }
  if (state.loadError) {
    return (
      <section className="ui-card pharmacy-wallet-settings" role="alert" aria-labelledby="pharmacy-wallet-load-error-title">
        <h3 id="pharmacy-wallet-load-error-title">No se pudo consultar el monedero de farmacia</h3>
        <p>{state.loadError}</p>
        <button className="ui-button ui-button--primary" type="button" onClick={restartPolicyLoad}>
          Reintentar consulta
        </button>
      </section>
    );
  }

  const budgetZone = typeof state.metrics?.budget_timezone === 'string' ? state.metrics.budget_timezone.trim() : '';
  const businessZone = typeof state.metrics?.business_timezone === 'string' ? state.metrics.business_timezone.trim() : '';
  return (
    <section ref={operationalSurface} className="ui-card pharmacy-wallet-settings" aria-labelledby="pharmacy-wallet-title">
      <div className="pharmacy-wallet-settings__header">
        <div>
          <h3 id="pharmacy-wallet-title">Monedero de farmacia</h3>
          <p>Política versionada para ventas ordinarias Farmacia Pro Cloud.</p>
        </div>
        <span className="pharmacy-wallet-settings__status">{state.status === 'draft' ? 'Borrador' : state.status === 'suspended' ? 'Suspendido' : state.status === 'active' ? 'Activo' : state.status === 'closed' ? 'Cerrado' : state.status}</span>
      </div>
      <p className="pharmacy-wallet-settings__notice" role="note">Guardar solo crea una versión de política; no cambia el estado del programa. La política inicial mantiene desactivadas la acumulación y el canje. La suspensión detiene nuevas emisiones, pero conserva los canjes que permita la política guardada.</p>
      {state.dirty && <p className="pharmacy-wallet-settings__draft-status" role="status">{closedDraftPending
        ? 'El borrador tiene cambios sin guardar. El programa está cerrado: los cambios se conservan para revisión, pero no pueden guardarse.'
        : 'Hay cambios en el borrador que todavía no están guardados en Cloud. Guarda la política antes de activar, suspender, reanudar o cerrar el programa.'}</p>}
      {state.metrics && <div className="pharmacy-wallet-settings__metrics" aria-label="Resumen del programa">
        <span>Versión {state.version}</span>
        <span>{Number(state.metrics.account_count || 0)} cuentas</span>
        <span>Saldo disponible ${Number(state.metrics.spendable_balance_total || 0).toFixed(2)}</span>
        <span>Déficit ${Number(state.metrics.deficit_balance_total || 0).toFixed(2)}</span>
        <span>Presupuesto del mes ${Number(state.metrics.monthly_budget_used || 0).toFixed(2)} / ${Number(state.metrics.monthly_budget_limit || 0).toFixed(2)}</span>
      </div>}
      {budgetZone && <p className="pharmacy-wallet-settings__calendar">
        {state.status === 'draft'
          ? `Zona de referencia para la activación: ${budgetZone}.`
          : state.status === 'closed'
            ? `Zona horaria histórica del presupuesto: ${budgetZone}.`
            : `El presupuesto mensual se renueva a las 00:00 de ${budgetZone}.`}
      </p>}
      {state.status !== 'draft' && budgetZone && businessZone && budgetZone !== businessZone && (
        <p className="pharmacy-wallet-settings__notice" role="note">
          El calendario del monedero conserva su zona horaria de activación. Cambiar la zona del negocio no modifica el presupuesto.
        </p>
      )}
      <section className="pharmacy-wallet-settings__compatibility" aria-labelledby="wallet-fin01-compatibility-title">
        <strong id="wallet-fin01-compatibility-title">Compatibilidad con FIN01 para ventas</strong>
        <dl>
          <div><dt>Lectura de configuración del monedero</dt><dd>Disponible</dd></div>
          <div><dt>Capacidad loyalty_wallet_v1 anunciada</dt><dd>{state.fin01Compatibility?.capabilityAdvertised === true ? 'Sí' : state.fin01Compatibility?.capabilityAdvertised === false ? 'No' : 'No verificada'}</dd></div>
          <div><dt>Protocolo financiero efectivo en esta licencia</dt><dd>{state.fin01Compatibility?.activeProtocol === 2 && state.fin01Compatibility.effective ? 'FIN01 v2' : state.fin01Compatibility?.mode === 'RECOVERY_ONLY' ? 'Solo recuperación' : state.fin01Compatibility?.activeProtocol === 1 ? 'FIN01 v1' : 'No verificado'}</dd></div>
        </dl>
        {state.fin01Compatibility?.effective !== true && <p>La acumulación y el canje no se pueden activar hasta verificar FIN01 v2 efectivo y la capacidad del monedero para esta licencia.</p>}
      </section>
      <div className="pharmacy-wallet-settings__lifecycle" aria-label="Administración del ciclo de vida">
        <div>
          <strong>Estado del programa</strong>
          <p>{state.status === 'draft'
            ? 'La política puede prepararse mientras el monedero permanece inactivo.'
            : state.status === 'active'
              ? 'El monedero procesa solo las operaciones Cloud elegibles.'
              : state.status === 'suspended'
                ? 'No se emiten nuevas recompensas; los canjes siguen sujetos a la política.'
                : 'El programa está cerrado y no admite nuevas transiciones.'}</p>
        </div>
        <div className="pharmacy-wallet-settings__actions">
          {['draft', 'suspended'].includes(state.status) && <button
            className="ui-button ui-button--primary"
            type="button"
            disabled={!canActivate || state.saving || state.transitioning || state.dirty}
            aria-describedby={!canActivate ? 'pharmacy-wallet-activation-readiness' : undefined}
            onClick={() => startTransition(state.status === 'draft' ? 'activate' : 'resume')}
          >
            {state.transitioning ? 'Actualizando…' : state.status === 'draft' ? 'Activar monedero' : 'Reanudar monedero'}
          </button>}
          {state.status === 'active' && <button
            className="ui-button"
            type="button"
            disabled={state.saving || state.transitioning || state.dirty}
            onClick={() => startTransition('suspend')}
          >Suspender emisiones</button>}
          {['draft', 'suspended'].includes(state.status) && state.version > 0 && <button
            className="ui-button"
            type="button"
            disabled={state.saving || state.transitioning || state.dirty}
            onClick={() => startTransition('close')}
          >Cerrar programa</button>}
        </div>
      </div>
      {!canActivate && ['draft', 'suspended'].includes(state.status) && <p id="pharmacy-wallet-activation-readiness" className="pharmacy-wallet-settings__readiness" role="status">
        <strong>Condiciones para activar:</strong> {activationBlockers.join(' ')}
      </p>}
      {pendingTransition && <div className="pharmacy-wallet-settings__confirmation-backdrop">
        <div className="pharmacy-wallet-settings__confirmation" role="dialog" aria-modal="true" aria-labelledby="wallet-transition-title"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !state.transitioning) {
              setPendingTransition(null);
              setConfirmationText('');
              return;
            }
            if (event.key === 'Tab') {
              const focusable = [...event.currentTarget.querySelectorAll('button:not([disabled]), input:not([disabled])')];
              const first = focusable[0];
              const last = focusable[focusable.length - 1];
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
              }
            }
          }}>
          <h4 id="wallet-transition-title">{confirmationTitle}</h4>
          <p>{confirmationDescription}</p>
          <label htmlFor="wallet-transition-confirmation">Escribe <strong>{confirmationPhrase}</strong> para confirmar.</label>
          <input
            id="wallet-transition-confirmation"
            ref={confirmationInputRef}
            autoComplete="off"
            value={confirmationText}
            onChange={(event) => setConfirmationText(event.target.value)}
          />
          <div className="pharmacy-wallet-settings__actions">
            <button className="ui-button" type="button" disabled={state.transitioning} onClick={() => {
              setPendingTransition(null);
              setConfirmationText('');
            }}>Cancelar</button>
            <button className="ui-button ui-button--primary" type="button"
              disabled={state.transitioning || confirmationText.trim() !== confirmationPhrase}
              onClick={() => void requestTransition(pendingTransition)}>
              {state.transitioning ? 'Procesando…' : `Confirmar ${pendingTransition === 'close' ? 'cierre' : 'cambio'}`}
            </button>
          </div>
        </div>
      </div>}
      <form onSubmit={save} aria-busy={state.saving}>
        <div className="pharmacy-wallet-settings__fields">
          {renderNumberField('reference_reward_rate_percent', 'Tasa de referencia (%)', { min: 0, max: 100, step: '0.0001' })}
          {renderNumberField('expiry_days', 'Vigencia de saldo (días)', { min: 1, max: 3650, step: 1 })}
          {renderNumberField('minimum_available_balance', 'Saldo mínimo disponible para usar ($)', { min: 0, max: MAX_MONEY, step: '0.01' })}
          {renderNumberField('maximum_redemption_percent', 'Canje máximo por venta (%)', { min: 0, max: 100, step: '0.0001' })}
          {renderNumberField('monthly_budget', 'Presupuesto mensual ($)', { min: 0, max: MAX_MONEY, step: '0.01', hint: 'Cero pausa la acumulación por presupuesto.' })}
          {renderNumberField('maximum_reward_per_sale', 'Recompensa máxima por venta ($)', { min: 0, max: MAX_MONEY, step: '0.01' })}
        </div>

        <fieldset className="pharmacy-wallet-settings__tiers">
          <legend>Acumulación según margen bruto verificado</legend>
          {validationErrors.margin_tiers && <p className="pharmacy-wallet-settings__field-error" role="alert">{validationErrors.margin_tiers}</p>}
          {state.policy.margin_tiers.map((tier, index) => <div className="pharmacy-wallet-settings__tier" key={index}>
            {renderTierField(index, 'minimum_margin_percent', `Margen mínimo del tramo ${index + 1} (%)`)}
            {renderTierField(index, 'reward_rate_percent', `Acumulación del tramo ${index + 1} (%)`)}
          </div>)}
        </fieldset>

        <div className="pharmacy-wallet-settings__toggles">
          <label><input type="checkbox" disabled={state.saving || state.status === 'closed'} checked={Boolean(state.policy.issuance_enabled)} onChange={(event) => update('issuance_enabled', event.target.checked)} /> Permitir acumulación cuando el programa esté activo</label>
          <label><input type="checkbox" disabled={state.saving || state.status === 'closed'} checked={Boolean(state.policy.redemption_enabled)} onChange={(event) => update('redemption_enabled', event.target.checked)} /> Permitir canje cuando el programa esté activo</label>
        </div>

        <Suspense fallback={<section className="loyalty-exclusion-manager" aria-busy="true"><p role="status">Cargando administrador Cloud de exclusiones…</p></section>}>
          <LoyaltyExclusionManager
            key={requestContextKey}
            licenseKey={licenseKey}
            contextKey={requestContextKey}
            idsByType={exclusionIdsByType}
            captureSettingsAction={captureSettingsAction}
            onChange={updateExclusionIds}
            onAuthorityLost={handleAuthorityLostFromManager}
            readOnly={state.status === 'closed'}
            saving={state.saving || state.transitioning}
          />
        </Suspense>

        {state.error && <div className="ui-inline-error" role="alert">
          <p>{state.error}</p>
          {state.versionConflict && <>
            <p>El borrador actual se conserva. Recargar lo reemplazará con la versión más reciente de Cloud.</p>
            <button className="ui-button" type="button" onClick={restartPolicyLoad}>
              Recargar política actual y descartar este borrador
            </button>
          </>}
        </div>}
        {state.saved && <p className="pharmacy-wallet-settings__saved" role="status">Política guardada en la versión {state.version}. El estado del programa sigue siendo {state.status}.</p>}
        <div className="pharmacy-wallet-settings__actions"><button className="ui-button ui-button--primary" type="submit" disabled={state.saving || state.transitioning || state.status === 'closed' || state.versionConflict || hasValidationErrors}>{state.saving ? 'Guardando…' : 'Guardar política'}</button></div>
      </form>
    </section>
  );
}
