import { useEffect, useState } from 'react';
import { getLoyaltyProgramPolicy, saveLoyaltyProgramPolicy } from '../../services/salesCloud/loyaltyWalletRepository';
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
  issuance_enabled: true,
  redemption_enabled: true,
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
const friendlyError = (error) => {
  const code = String(error?.code || error?.message || '');
  if (code.includes('VERSION_CONFLICT')) return 'La configuración cambió en otra sesión. Recarga antes de guardar.';
  if (code.includes('PHARMACY_PRO_CLOUD_REQUIRED')) return 'La configuración requiere una licencia Farmacia Pro Cloud activa.';
  if (code.includes('POLICY_')) return 'Revisa los porcentajes, importes y listas de exclusión.';
  return 'No se pudo guardar la configuración. Verifica tu conexión e inténtalo de nuevo.';
};
const isPharmacyLicenseRequired = (error) => String(error?.code || error?.message || '')
  .includes('PHARMACY_PRO_CLOUD_REQUIRED');

const createInitialState = (contextKey) => ({
  loading: true,
  saving: false,
  unavailable: false,
  unavailableMessage: null,
  version: 0,
  status: 'draft',
  metrics: null,
  policy: toForm(),
  error: null,
  loadError: null,
  saved: false,
  contextKey
});

export default function PharmacyWalletSettings({ licenseKey, contextKey = licenseKey, captureSettingsAction }) {
  const requestContextKey = contextKey || licenseKey || 'unknown';
  const [state, setState] = useState(() => createInitialState(requestContextKey));
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let active = true;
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
    getLoyaltyProgramPolicy({ licenseKey, actorHandle: handle }).then((result) => {
      handle.assertCurrent('settings_controls');
      if (!active) return;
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
        metrics: result, policy: toForm(result.policy), error: null, loadError: null, saved: false,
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
    if (state.saving || state.loading || state.unavailable || state.loadError) return;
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
        status: result.program_status || current.status, policy: toForm(result.policy), error: null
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
        <span className="pharmacy-wallet-settings__status">{state.status === 'draft' ? 'Borrador' : state.status === 'suspended' ? 'Suspendido' : state.status === 'active' ? 'Activo' : state.status}</span>
      </div>
      <p className="pharmacy-wallet-settings__notice" role="note">El estado del programa se administra fuera de esta pantalla. Guardar solo crea una versión de política; este control no activa el programa.</p>
      {state.metrics && <div className="pharmacy-wallet-settings__metrics" aria-label="Resumen del programa">
        <span>Versión {state.version}</span>
        <span>{Number(state.metrics.account_count || 0)} cuentas</span>
        <span>Saldo disponible ${Number(state.metrics.spendable_balance_total || 0).toFixed(2)}</span>
        <span>Déficit ${Number(state.metrics.deficit_balance_total || 0).toFixed(2)}</span>
        <span>Presupuesto del mes ${Number(state.metrics.monthly_budget_used || 0).toFixed(2)} / ${Number(state.metrics.monthly_budget_limit || 0).toFixed(2)}</span>
      </div>}
      <form onSubmit={save}>
        <div className="pharmacy-wallet-settings__fields">
          <label>Tasa de referencia (%)<input type="number" min="0" max="100" step="0.01" value={state.policy.reference_reward_rate_percent} onChange={(event) => update('reference_reward_rate_percent', event.target.value)} /></label>
          <label>Vigencia de saldo (días)<input type="number" min="1" max="3650" step="1" value={state.policy.expiry_days} onChange={(event) => update('expiry_days', event.target.value)} /></label>
          <label>Saldo mínimo disponible para usar ($)<input type="number" min="0" step="0.01" value={state.policy.minimum_available_balance} onChange={(event) => update('minimum_available_balance', event.target.value)} /></label>
          <label>Canje máximo por venta (%)<input type="number" min="0" max="100" step="0.01" value={state.policy.maximum_redemption_percent} onChange={(event) => update('maximum_redemption_percent', event.target.value)} /></label>
          <label>Presupuesto mensual ($)<input type="number" min="0" step="0.01" value={state.policy.monthly_budget} onChange={(event) => update('monthly_budget', event.target.value)} /><small>Cero pausa la acumulación por presupuesto.</small></label>
          <label>Recompensa máxima por venta ($)<input type="number" min="0" step="0.01" value={state.policy.maximum_reward_per_sale} onChange={(event) => update('maximum_reward_per_sale', event.target.value)} /></label>
        </div>

        <fieldset className="pharmacy-wallet-settings__tiers">
          <legend>Acumulación según margen bruto verificado</legend>
          {state.policy.margin_tiers.map((tier, index) => <div className="pharmacy-wallet-settings__tier" key={index}>
            <label>Margen mínimo (%)<input type="number" min="0" max="100" step="0.01" value={tier.minimum_margin_percent} onChange={(event) => updateTier(index, 'minimum_margin_percent', event.target.value)} /></label>
            <label>Acumulación (%)<input type="number" min="0" max="100" step="0.01" value={tier.reward_rate_percent} onChange={(event) => updateTier(index, 'reward_rate_percent', event.target.value)} /></label>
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
        <div className="pharmacy-wallet-settings__actions"><button className="ui-button ui-button--primary" type="submit" disabled={state.saving}>{state.saving ? 'Guardando…' : 'Guardar política'}</button></div>
      </form>
    </section>
  );
}
