import { useEffect, useRef, useState } from 'react';
import {
  getLoyaltyProgramPolicy,
  getLoyaltyFin01Compatibility,
  saveLoyaltyProgramPolicy,
  transitionLoyaltyProgram
} from '../../services/salesCloud/loyaltyWalletRepository';
import './PharmacyWalletSettings.css';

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

const toForm = (policy = {}) => ({
  ...DEFAULT_POLICY,
  ...policy,
  margin_tiers: Array.isArray(policy.margin_tiers) ? policy.margin_tiers : DEFAULT_POLICY.margin_tiers,
  excluded_product_ids: Array.isArray(policy.excluded_product_ids) ? policy.excluded_product_ids : [],
  excluded_category_ids: Array.isArray(policy.excluded_category_ids) ? policy.excluded_category_ids : [],
  excluded_laboratory_ids: Array.isArray(policy.excluded_laboratory_ids) ? policy.excluded_laboratory_ids : []
});

const parseList = (value) => String(value || '').split(/[\n,]/).map((entry) => entry.trim()).filter(Boolean);
const displayList = (value) => (Array.isArray(value) ? value.join('\n') : '');
const numberValue = (value) => Number(value);
const MONEY_PATTERN = /^[0-9]{1,12}(?:\.[0-9]{1,2})?$/;
const PERCENT_PATTERN = /^[0-9]{1,3}(?:\.[0-9]{1,4})?$/;
const MAX_MONEY = 999999999999;
const validatePolicy = (policy = {}) => {
  const errors = {};
  const validatePercent = (key, value, label) => {
    const text = String(value ?? '').trim();
    if (!PERCENT_PATTERN.test(text) || numberValue(text) > 100) {
      errors[key] = `${label}: usa un porcentaje de 0 a 100 con hasta 4 decimales.`;
      return false;
    }
    return true;
  };
  const validateMoney = (key, value, label) => {
    const text = String(value ?? '').trim();
    if (!MONEY_PATTERN.test(text) || numberValue(text) > MAX_MONEY) {
      errors[key] = `${label}: usa un importe de 0 a 999,999,999,999 con hasta 2 decimales.`;
    }
  };

  validatePercent('reference_reward_rate_percent', policy.reference_reward_rate_percent, 'Tasa de referencia');
  const expiryText = String(policy.expiry_days ?? '').trim();
  if (!/^[1-9][0-9]{0,3}$/.test(expiryText) || numberValue(expiryText) > 3650) {
    errors.expiry_days = 'La vigencia debe ser un número entero entre 1 y 3650 días.';
  }
  validateMoney('minimum_available_balance', policy.minimum_available_balance, 'Saldo mínimo');
  validatePercent('maximum_redemption_percent', policy.maximum_redemption_percent, 'Canje máximo por venta');
  validateMoney('monthly_budget', policy.monthly_budget, 'Presupuesto mensual');
  validateMoney('maximum_reward_per_sale', policy.maximum_reward_per_sale, 'Recompensa máxima por venta');

  if (!Array.isArray(policy.margin_tiers) || policy.margin_tiers.length !== 3) {
    errors.margin_tiers = 'Se requieren exactamente tres tramos de margen.';
  } else {
    let previousMargin = null;
    policy.margin_tiers.forEach((tier, index) => {
      const minimumKey = `margin_tiers.${index}.minimum_margin_percent`;
      const rewardKey = `margin_tiers.${index}.reward_rate_percent`;
      const minimumValid = validatePercent(minimumKey, tier?.minimum_margin_percent, `Margen mínimo del tramo ${index + 1}`);
      validatePercent(rewardKey, tier?.reward_rate_percent, `Acumulación del tramo ${index + 1}`);
      const margin = numberValue(tier?.minimum_margin_percent);
      if (minimumValid && previousMargin !== null && margin <= previousMargin) {
        errors[minimumKey] = 'El margen mínimo debe ser mayor que el del tramo anterior.';
      }
      if (minimumValid) previousMargin = margin;
    });
  }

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
const friendlyError = (error) => {
  const code = String(error?.code || error?.message || '');
  if (code.includes('VERSION_CONFLICT')) return 'La configuración cambió en otra sesión. Recarga antes de guardar.';
  if (code.includes('PHARMACY_PRO_CLOUD_REQUIRED')) return 'La configuración requiere una licencia Farmacia Pro Cloud activa.';
  if (code.includes('ACTIVATION_CONFIRMATION_REQUIRED')) return 'Confirma la activación con la frase solicitada.';
  if (code.includes('CLOSURE_CONFIRMATION_REQUIRED')) return 'Confirma el cierre con la frase solicitada.';
  if (code.includes('MONTHLY_BUDGET_BELOW_USAGE')) return 'El presupuesto mensual es menor que el monto ya utilizado.';
  if (code.includes('CUSTOMER_BALANCES_OUTSTANDING')) return 'No se puede cerrar mientras existan saldos de clientes o recuperaciones pendientes.';
  if (code.includes('RESTORABLE_REDEMPTIONS_OUTSTANDING')) return 'No se puede cerrar mientras haya ventas con canjes cuya cancelación aún pueda restituir derechos.';
  if (code.includes('POLICY_FEATURES_DISABLED')) return 'Activa explícitamente la acumulación o el canje y guarda la política antes de continuar.';
  if (code.includes('POLICY_COMMERCIAL_LIMITS_INVALID')) return 'La política requiere límites comerciales válidos antes de activar el monedero.';
  if (code.includes('LOYALTY_FIN01_V2_REQUIRED')) return 'No se puede activar el monedero: FIN01 v2 efectivo y loyalty_wallet_v1 son requisitos para esta licencia.';
  if (code.includes('STATUS_CONFLICT') || code.includes('TRANSITION_INVALID')) return 'El estado cambió en otra sesión. Se actualizará la información antes de reintentar.';
  if (code.includes('IDEMPOTENCY_CONFLICT')) return 'La operación ya existe con otros datos. Recarga el estado antes de continuar.';
  if (code.includes('POLICY_NOT_PERSISTED') || code.includes('POLICY_UNAVAILABLE')) return 'Guarda una política versionada antes de cambiar el estado del programa.';
  if (code.includes('POLICY_')) return 'Revisa los porcentajes, importes y listas de exclusión.';
  if (code.includes('LIFECYCLE')) return 'No se pudo cambiar el estado del programa. Recarga la configuración e inténtalo de nuevo.';
  return 'No se pudo guardar la configuración. Verifica tu conexión e inténtalo de nuevo.';
};
const isPharmacyLicenseRequired = (error) => String(error?.code || error?.message || '')
  .includes('PHARMACY_PRO_CLOUD_REQUIRED');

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
  contextKey
});

export default function PharmacyWalletSettings({ licenseKey, contextKey = licenseKey, captureSettingsAction }) {
  const requestContextKey = contextKey || licenseKey || 'unknown';
  const [state, setState] = useState(() => createInitialState(requestContextKey));
  const validationErrors = validatePolicy(state.policy);
  const hasValidationErrors = Object.keys(validationErrors).length > 0;
  const [retryCount, setRetryCount] = useState(0);
  const [pendingTransition, setPendingTransition] = useState(null);
  const [confirmationText, setConfirmationText] = useState('');
  const transitionOperationRef = useRef(null);
  const confirmationInputRef = useRef(null);

  useEffect(() => {
    let active = true;
    transitionOperationRef.current = null;
    setPendingTransition(null);
    setConfirmationText('');
    setState(createInitialState(requestContextKey));
    let handle;
    try { handle = captureSettingsAction('settings_controls'); } catch {
      setState({
        ...createInitialState(requestContextKey),
        loading: false,
        loadError: 'La sesión o el permiso de configuración no autoriza esta consulta.'
      });
      return () => { active = false; };
    }
    Promise.allSettled([
      getLoyaltyProgramPolicy({ licenseKey, actorHandle: handle }),
      getLoyaltyFin01Compatibility({ licenseKey, actorHandle: handle })
    ]).then(([policyRead, compatibilityRead]) => {
      handle.assertCurrent('settings_controls');
      if (!active) return;
      if (policyRead.status === 'rejected') throw policyRead.reason;
      const result = policyRead.value;
      if (result?.success !== true) {
        const isLicenseIneligible = result?.code === 'PHARMACY_PRO_CLOUD_REQUIRED';
        setState({
          ...createInitialState(requestContextKey),
          loading: false,
          unavailable: true,
          unavailableMessage: isLicenseIneligible
            ? 'La licencia actual no cumple los requisitos de Farmacia Pro Cloud.'
            : 'El servidor indica que el programa de fidelización no está disponible para esta licencia.'
        });
        return;
      }
      setState({
        loading: false, saving: false, unavailable: false,
        version: Number(result.policy_version || 0),
        status: result.program_status || 'draft',
        metrics: result, policy: toForm(result.policy),
        fin01Compatibility: compatibilityRead.status === 'fulfilled' ? compatibilityRead.value : null,
        error: null, loadError: null, saved: false,
        contextKey: requestContextKey
      });
    }).catch((error) => {
      if (!active) return;
      try { handle.assertCurrent('settings_controls'); } catch {
        setState({
          ...createInitialState(requestContextKey),
          loading: false,
          loadError: 'La sesión o el permiso de configuración cambió. Vuelve a verificar tu acceso.'
        });
        return;
      }
      if (isPharmacyLicenseRequired(error)) {
        setState({
          ...createInitialState(requestContextKey),
          loading: false,
          unavailable: true,
          unavailableMessage: 'La licencia actual ya no cumple los requisitos de Farmacia Pro Cloud.'
        });
        return;
      }
      setState({
        ...createInitialState(requestContextKey),
        loading: false,
        loadError: friendlyError(error).replace('guardar', 'consultar')
      });
    });
    return () => { active = false; };
  }, [captureSettingsAction, licenseKey, requestContextKey, retryCount]);

  useEffect(() => {
    if (pendingTransition) confirmationInputRef.current?.focus();
  }, [pendingTransition]);

  const update = (key, value) => setState((current) => ({
    ...current,
    saved: false,
    error: null,
    policy: { ...current.policy, [key]: value }
  }));

  const updateTier = (index, key, value) => setState((current) => ({
    ...current,
    saved: false,
    error: null,
    policy: {
      ...current.policy,
      margin_tiers: current.policy.margin_tiers.map((tier, tierIndex) => (
        tierIndex === index ? { ...tier, [key]: value } : tier
      ))
    }
  }));

  const save = async (event) => {
    event.preventDefault();
    if (state.saving || state.transitioning || state.loading || state.unavailable || state.loadError || state.status === 'closed') return;
    if (Object.keys(validatePolicy(state.policy)).length > 0) return;
    let handle;
    try {
      handle = captureSettingsAction('settings_controls');
      handle.assertCurrent('settings_controls');
    } catch {
      setState((current) => ({ ...current, error: 'La sesión o el permiso de configuración cambió. Vuelve a abrir esta sección.' }));
      return;
    }
    const policy = {
      ...state.policy,
      reference_reward_rate_percent: numberValue(state.policy.reference_reward_rate_percent),
      margin_tiers: state.policy.margin_tiers.map((tier) => ({
        minimum_margin_percent: numberValue(tier.minimum_margin_percent),
        reward_rate_percent: numberValue(tier.reward_rate_percent)
      })),
      expiry_days: numberValue(state.policy.expiry_days),
      minimum_available_balance: numberValue(state.policy.minimum_available_balance),
      maximum_redemption_percent: numberValue(state.policy.maximum_redemption_percent),
      monthly_budget: numberValue(state.policy.monthly_budget),
      maximum_reward_per_sale: numberValue(state.policy.maximum_reward_per_sale),
      excluded_product_ids: parseList(displayList(state.policy.excluded_product_ids)),
      excluded_category_ids: parseList(displayList(state.policy.excluded_category_ids)),
      excluded_laboratory_ids: parseList(displayList(state.policy.excluded_laboratory_ids))
    };
    setState((current) => ({ ...current, saving: true, error: null, saved: false }));
    try {
      const result = await saveLoyaltyProgramPolicy({
        licenseKey, expectedVersion: state.version, policy, actorHandle: handle
      });
      handle.assertCurrent('settings_controls');
      if (result?.success !== true) {
        if (result?.code === 'PHARMACY_PRO_CLOUD_REQUIRED') {
          setState({
            ...createInitialState(requestContextKey),
            loading: false,
            unavailable: true,
            unavailableMessage: 'La licencia actual ya no cumple los requisitos de Farmacia Pro Cloud.'
          });
          return;
        }
        throw new Error(result?.code || 'LOYALTY_POLICY_SAVE_FAILED');
      }
      setState((current) => ({
        ...current, saving: false, saved: true, version: Number(result.policy_version || current.version),
        status: result.program_status || current.status, policy: toForm(result.policy), error: null,
        metrics: {
          ...(current.metrics || {}),
          success: true,
          policy: toForm(result.policy),
          program_status: result.program_status || current.status,
          policy_version: Number(result.policy_version || current.version),
          monthly_budget_limit: Number(result.policy?.monthly_budget || 0)
        }
      }));
    } catch (error) {
      try { handle.assertCurrent('settings_controls'); } catch {
        setState({
          ...createInitialState(requestContextKey),
          loading: false,
          loadError: 'La sesión o el permiso de configuración cambió. Vuelve a verificar tu acceso.'
        });
        return;
      }
      if (isPharmacyLicenseRequired(error)) {
        setState({
          ...createInitialState(requestContextKey),
          loading: false,
          unavailable: true,
          unavailableMessage: 'La licencia actual ya no cumple los requisitos de Farmacia Pro Cloud.'
        });
        return;
      }
      setState((current) => ({ ...current, saving: false, error: friendlyError(error) }));
    }
  };

  const requestTransition = async (transition) => {
    if (state.saving || state.transitioning || state.loading || state.unavailable || state.loadError) return;
    let handle;
    try {
      handle = captureSettingsAction('settings_controls');
      handle.assertCurrent('settings_controls');
    } catch {
      setState((current) => ({ ...current, error: 'La sesión o el permiso de configuración cambió. Vuelve a abrir esta sección.' }));
      return;
    }

    const operationSignature = `${transition}:${state.status}:${state.version}`;
    if (transitionOperationRef.current?.signature !== operationSignature) {
      const idempotencyKey = globalThis.crypto?.randomUUID?.();
      if (!idempotencyKey) {
        setState((current) => ({ ...current, error: 'No se pudo crear una clave segura para esta operación. Recarga la página e inténtalo de nuevo.' }));
        return;
      }
      transitionOperationRef.current = { signature: operationSignature, idempotencyKey };
    }

    const confirmation = ['activate', 'resume'].includes(transition)
      ? 'ACTIVATE PHARMACY WALLET'
      : transition === 'close' ? 'CLOSE PHARMACY WALLET' : null;
    setState((current) => ({ ...current, transitioning: true, error: null, saved: false }));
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
      handle.assertCurrent('settings_controls');
      if (result?.success !== true) {
        const code = result?.code || 'LOYALTY_LIFECYCLE_FAILED';
        // A returned rejection is definitive and audited; an explicit retry
        // after the operator resolves its cause needs a fresh idempotency key.
        transitionOperationRef.current = null;
        if (isPharmacyLicenseRequired({ code })) {
          setPendingTransition(null);
          setConfirmationText('');
          setState({
            ...createInitialState(requestContextKey),
            loading: false,
            unavailable: true,
            unavailableMessage: 'La licencia actual ya no cumple los requisitos de Farmacia Pro Cloud.'
          });
          return;
        }
        if (code.includes('STATUS_CONFLICT') || code.includes('VERSION_CONFLICT') || code.includes('IDEMPOTENCY_CONFLICT')) {
          transitionOperationRef.current = null;
          setPendingTransition(null);
          setConfirmationText('');
          setRetryCount((current) => current + 1);
        }
        setState((current) => ({ ...current, transitioning: false, error: friendlyError({ code }) }));
        return;
      }

      if (result.idempotent_replay === true) {
        transitionOperationRef.current = null;
        setPendingTransition(null);
        setConfirmationText('');
        setState((current) => ({ ...current, transitioning: false }));
        setRetryCount((current) => current + 1);
        return;
      }

      transitionOperationRef.current = null;
      setPendingTransition(null);
      setConfirmationText('');
      setState((current) => ({
        ...current,
        transitioning: false,
        saved: false,
        error: null,
        status: result.program_status || current.status,
        version: Number(result.policy_version || current.version),
        metrics: {
          ...(current.metrics || {}),
          program_status: result.program_status || current.status,
          policy_version: Number(result.policy_version || current.version)
        }
      }));
    } catch (error) {
      try { handle.assertCurrent('settings_controls'); } catch {
        transitionOperationRef.current = null;
        setPendingTransition(null);
        setConfirmationText('');
        setState({
          ...createInitialState(requestContextKey),
          loading: false,
          loadError: 'La sesión o el permiso de configuración cambió. Vuelve a verificar tu acceso.'
        });
        return;
      }
      if (isPharmacyLicenseRequired(error)) {
        transitionOperationRef.current = null;
        setPendingTransition(null);
        setConfirmationText('');
        setState({
          ...createInitialState(requestContextKey),
          loading: false,
          unavailable: true,
          unavailableMessage: 'La licencia actual ya no cumple los requisitos de Farmacia Pro Cloud.'
        });
        return;
      }
      setState((current) => ({ ...current, transitioning: false, error: friendlyError(error) }));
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
    const error = validationErrors[key];
    return (
      <label key={key} htmlFor={inputId}>
        {label}
        <input
          id={inputId}
          type="number"
          min={min}
          max={max}
          step={step}
          required
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? `${inputId}-error` : undefined}
          value={state.policy[key] ?? ''}
          onChange={(event) => update(key, event.target.value)}
        />
        {hint && <small>{hint}</small>}
        {error && <span id={`${inputId}-error`} className="pharmacy-wallet-settings__field-error" role="alert">{error}</span>}
      </label>
    );
  };
  const renderTierField = (index, key, label) => {
    const fieldKey = `margin_tiers.${index}.${key}`;
    const inputId = `pharmacy-wallet-margin-${index}-${key.replaceAll('_', '-')}`;
    const error = validationErrors[fieldKey];
    return (
      <label key={fieldKey} htmlFor={inputId}>
        {label}
        <input
          id={inputId}
          type="number"
          min="0"
          max="100"
          step="0.0001"
          required
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? `${inputId}-error` : undefined}
          value={state.policy.margin_tiers[index]?.[key] ?? ''}
          onChange={(event) => updateTier(index, key, event.target.value)}
        />
        {error && <span id={`${inputId}-error`} className="pharmacy-wallet-settings__field-error" role="alert">{error}</span>}
      </label>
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
        <button className="ui-button ui-button--primary" type="button" onClick={() => setRetryCount((current) => current + 1)}>
          Reintentar consulta
        </button>
      </section>
    );
  }

  return (
    <section className="ui-card pharmacy-wallet-settings" aria-labelledby="pharmacy-wallet-title">
      <div className="pharmacy-wallet-settings__header">
        <div>
          <h3 id="pharmacy-wallet-title">Monedero de farmacia</h3>
          <p>Política versionada para ventas ordinarias Farmacia Pro Cloud.</p>
        </div>
        <span className="pharmacy-wallet-settings__status">{state.status === 'draft' ? 'Borrador' : state.status === 'suspended' ? 'Suspendido' : state.status === 'active' ? 'Activo' : state.status === 'closed' ? 'Cerrado' : state.status}</span>
      </div>
      <p className="pharmacy-wallet-settings__notice" role="note">Guardar solo crea una versión de política; no cambia el estado del programa. La política inicial mantiene desactivadas la acumulación y el canje. La suspensión detiene nuevas emisiones, pero conserva los canjes que permita la política guardada.</p>
      {state.metrics && <div className="pharmacy-wallet-settings__metrics" aria-label="Resumen del programa">
        <span>Versión {state.version}</span>
        <span>{Number(state.metrics.account_count || 0)} cuentas</span>
        <span>Saldo disponible ${Number(state.metrics.spendable_balance_total || 0).toFixed(2)}</span>
        <span>Déficit ${Number(state.metrics.deficit_balance_total || 0).toFixed(2)}</span>
        <span>Presupuesto del mes ${Number(state.metrics.monthly_budget_used || 0).toFixed(2)} / ${Number(state.metrics.monthly_budget_limit || 0).toFixed(2)}</span>
      </div>}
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
            disabled={!canActivate || state.saving || state.transitioning}
            aria-describedby={!canActivate ? 'pharmacy-wallet-activation-readiness' : undefined}
            onClick={() => startTransition(state.status === 'draft' ? 'activate' : 'resume')}
          >
            {state.transitioning ? 'Actualizando…' : state.status === 'draft' ? 'Activar monedero' : 'Reanudar monedero'}
          </button>}
          {state.status === 'active' && <button
            className="ui-button"
            type="button"
            disabled={state.saving || state.transitioning}
            onClick={() => startTransition('suspend')}
          >Suspender emisiones</button>}
          {['draft', 'suspended'].includes(state.status) && state.version > 0 && <button
            className="ui-button"
            type="button"
            disabled={state.saving || state.transitioning}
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
      <form onSubmit={save}>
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
            {renderTierField(index, 'minimum_margin_percent', 'Margen mínimo (%)')}
            {renderTierField(index, 'reward_rate_percent', 'Acumulación (%)')}
          </div>)}
        </fieldset>

        <div className="pharmacy-wallet-settings__toggles">
          <label><input type="checkbox" checked={Boolean(state.policy.issuance_enabled)} onChange={(event) => update('issuance_enabled', event.target.checked)} /> Permitir acumulación cuando el programa esté activo</label>
          <label><input type="checkbox" checked={Boolean(state.policy.redemption_enabled)} onChange={(event) => update('redemption_enabled', event.target.checked)} /> Permitir canje cuando el programa esté activo</label>
        </div>

        <div className="pharmacy-wallet-settings__exclusions">
          <label>Productos excluidos<textarea rows="3" value={displayList(state.policy.excluded_product_ids)} onChange={(event) => update('excluded_product_ids', event.target.value)} placeholder="Un ID por línea" /></label>
          <label>Categorías excluidas<textarea rows="3" value={displayList(state.policy.excluded_category_ids)} onChange={(event) => update('excluded_category_ids', event.target.value)} placeholder="Un ID por línea" /></label>
          <label>Laboratorios excluidos<textarea rows="3" value={displayList(state.policy.excluded_laboratory_ids)} onChange={(event) => update('excluded_laboratory_ids', event.target.value)} placeholder="Un ID por línea" /></label>
        </div>

        {state.error && <p className="ui-inline-error" role="alert">{state.error}</p>}
        {state.saved && <p className="pharmacy-wallet-settings__saved" role="status">Política guardada en la versión {state.version}. El estado del programa sigue siendo {state.status}.</p>}
        <div className="pharmacy-wallet-settings__actions"><button className="ui-button ui-button--primary" type="submit" disabled={state.saving || state.transitioning || state.status === 'closed' || hasValidationErrors}>{state.saving ? 'Guardando…' : 'Guardar política'}</button></div>
      </form>
    </section>
  );
}
