import { useEffect, useState } from 'react';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { useActorRuntimeSnapshot } from '../../services/auth/useActorRuntimeSnapshot';
import { getLoyaltyCustomerSummary } from '../../services/salesCloud/loyaltyWalletRepository';
import { Money } from '../../utils/moneyMath';

const STATUS_LABELS = Object.freeze({
  draft: 'Borrador', active: 'Activo', suspended: 'Suspendido', closed: 'Cerrado'
});
const emptyWallet = { loading: true, summary: null, error: false, contextKey: null };

const unavailableMessage = (summary) => {
  const status = String(summary?.program_status || '').toLowerCase();
  if (summary?.available !== true || status === 'draft') {
    return 'El programa está en borrador o no está disponible para esta licencia; no se puede canjear.';
  }
  if (status === 'closed') return 'El programa está cerrado; no se puede canjear.';
  const balance = Money.init(summary?.spendable_balance || 0);
  const minimum = Money.init(summary?.minimum_available_balance || 0);
  if (minimum.gt(0) && balance.lt(minimum)) {
    return `El saldo es menor al mínimo de canje (${Money.toExactString(minimum)} MXN).`;
  }
  return 'El canje está deshabilitado por la política vigente.';
};

export default function LoyaltyWalletTender({ licenseKey, customerId, customerName = '', total, value, onChange, onSummaryChange }) {
  const actor = useActorRuntimeSnapshot();
  const actorKey = JSON.stringify([
    actor.status,
    actor.actorKey,
    actor.sessionId,
    actor.generation,
    actor.tenant?.opaqueId,
    actor.tenant?.databaseName,
    [...(actor.permissions || [])].sort()
  ]);
  const contextKey = JSON.stringify([licenseKey, customerId, actorKey]);
  const [wallet, setWallet] = useState(emptyWallet);
  const [retryCount, setRetryCount] = useState(0);
  const currentWallet = wallet.contextKey === contextKey
    ? wallet
    : { loading: true, summary: null, error: false };

  useEffect(() => {
    let active = true;
    let handle;
    const publish = (next) => {
      if (!active) return;
      setWallet({ ...next, contextKey });
      onSummaryChange(next);
    };

    try {
      handle = actorRuntimeController.capture('pos');
    } catch {
      publish({ loading: false, summary: null, error: true });
      return () => { active = false; };
    }

    publish({ loading: true, summary: null, error: false });
    getLoyaltyCustomerSummary({ licenseKey, customerId, actorHandle: handle }).then((summary) => {
      handle.assertCurrent('pos');
      if (!active) return;
      if (summary?.success !== true) throw new Error('LOYALTY_SUMMARY_FAILED');
      publish({ loading: false, summary, error: false });
    }).catch(() => {
      if (!active) return;
      try { handle.assertCurrent('pos'); } catch { return; }
      publish({ loading: false, summary: null, error: true });
    });
    return () => { active = false; };
  }, [actorKey, contextKey, customerId, licenseKey, onSummaryChange, retryCount]);

  if (currentWallet.loading) {
    return <p role="status">Consultando monedero de {customerName || 'este cliente'}…</p>;
  }
  if (currentWallet.error) {
    return <p className="ui-inline-help payment-inline-message" role="alert">
      No se pudo consultar el monedero. El pago mixto sigue disponible.
      {' '}<button type="button" onClick={() => setRetryCount((count) => count + 1)}>Reintentar consulta</button>
    </p>;
  }

  const summary = currentWallet.summary;
  if (!summary) return null;

  const programStatus = String(summary.program_status || '').toLowerCase();
  const statusLabel = STATUS_LABELS[programStatus] || 'No disponible';
  const canRedeem = summary.available === true
    && ['active', 'suspended'].includes(programStatus)
    && summary.can_redeem === true;
  const balance = Money.init(summary.spendable_balance || 0);
  const maximumCents = Math.max(0, Math.min(
    Money.toCents(balance),
    Math.floor(Money.toCents(Money.init(total)) * Number(summary.maximum_redemption_percent || 0) / 100)
  ));

  return <div className="payment-loyalty-wallet" aria-live="polite">
    <strong>Monedero de {customerName || 'cliente'}</strong>
    <p>Estado: {statusLabel}{summary.available === false ? ' · No disponible' : ''}</p>
    <p>Saldo disponible: ${Money.toExactString(balance)} MXN</p>
    {!canRedeem && <p className="ui-inline-help payment-inline-message" role="status">{unavailableMessage(summary)}</p>}
    {programStatus === 'suspended' && canRedeem && <p className="ui-inline-help payment-inline-message">El programa está suspendido: no acumula nuevas recompensas; la política permite este canje.</p>}
    {canRedeem && <>
      <label className="payment-input-label">
        Monto a canjear del monedero
        <input className="payment-input" inputMode="decimal" value={value}
          onChange={(event) => onChange(event.target.value)} />
      </label>
      <p className="ui-inline-help payment-inline-message">Canje estimado hasta ${Money.toExactString(Money.fromCents(maximumCents))} MXN; el servidor confirma el monto elegible de esta venta.</p>
    </>}
  </div>;
}
