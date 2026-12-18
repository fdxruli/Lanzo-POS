import { useEffect, useState } from 'react';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { getLoyaltyCustomerSummary } from '../../services/salesCloud/loyaltyWalletRepository';
import { Money } from '../../utils/moneyMath';

export default function LoyaltyWalletTender({ licenseKey, customerId, total, value, onChange, onSummaryChange }) {
  const [wallet, setWallet] = useState({ loading: true, summary: null, error: false });

  useEffect(() => {
    let active = true;
    let handle;
    const publish = (next) => {
      if (!active) return;
      setWallet(next);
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
      publish({ loading: false, summary, error: false });
    }).catch(() => {
      try { handle.assertCurrent('pos'); } catch { return; }
      publish({ loading: false, summary: null, error: true });
    });
    return () => { active = false; };
  }, [customerId, licenseKey, onSummaryChange]);

  if (wallet.loading) return <p role="status">Consultando monedero…</p>;
  if (wallet.error) return <p className="ui-inline-help payment-inline-message">No se pudo consultar el monedero. El pago mixto sigue disponible.</p>;
  if (wallet.summary?.can_redeem !== true) return null;

  const balance = Money.init(wallet.summary.spendable_balance || 0);
  const maximumCents = Math.max(0, Math.min(
    Money.toCents(balance),
    Math.floor(Money.toCents(Money.init(total)) * Number(wallet.summary.maximum_redemption_percent || 0) / 100)
  ));

  return <>
    <label className="payment-input-label">
      Monedero (${Money.toExactString(balance)})
      <input className="payment-input" inputMode="decimal" value={value}
        onChange={(event) => onChange(event.target.value)} />
    </label>
    <p className="ui-inline-help payment-inline-message">Canje estimado hasta ${Money.toExactString(Money.fromCents(maximumCents))}; el servidor confirma el monto elegible de esta venta.</p>
  </>;
}
