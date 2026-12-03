import { useEffect, useRef, useState } from 'react';
import { salesCloudRepository } from '../../services/salesCloud/salesCloudRepository';
import { getLicenseKeyFromDetails } from '../../services/sync/syncConstants';
import { showMessageModal } from '../../services/utils';
import { useAppStore } from '../../store/useAppStore';

const money = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });
const cashMethod = (method) => ['cash', 'efectivo'].includes(method);

export default function CreditAllocationRefund({ saleId, actorHandle, onCancelled }) {
  const licenseKey = useAppStore((state) => getLicenseKeyFromDetails(state.licenseDetails));
  const [preview, setPreview] = useState(null);
  const [reason, setReason] = useState('');
  const [receipt, setReceipt] = useState(null);
  const [message, setMessage] = useState('');
  const busy = useRef(false);
  const active = useRef(false);
  const [processing, setProcessing] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (!licenseKey || !actorHandle || !saleId) return undefined;
    let current = true;
    salesCloudRepository.previewCreditAllocationRefund({ licenseKey, actorHandle, saleId }).then((result) => {
      if (current) setPreview(result?.version === 1 ? result : null);
    }).catch(() => {
      if (current) setPreview(null);
    });
    return () => { current = false; };
  }, [licenseKey, actorHandle, saleId, revision]);

  if (!preview || (!preview.allocations.length && !Number(preview.refunded))) return null;

  const perform = async (allocation = null) => {
    if (busy.current || !reason.trim()) return;
    busy.current = true;
    setProcessing(true);
    setMessage('');
    const method = allocation?.payment_method || preview.initial_method;
    try {
      actorHandle.assertCurrent('refunds');
      const result = await salesCloudRepository.executeCreditAllocationChange({
        licenseKey, actorHandle, saleId, paymentId: allocation?.payment_id,
        reason: reason.trim(), cashSessionId: cashMethod(method) ? preview.cash_session_id : null
      });
      actorHandle.assertCurrent('refunds');
      if (!active.current) return;
      if (result.response?.success === true) {
        const receiptId = result.response.refund?.id || result.response.cancellation?.id || result.intentId;
        if (allocation) {
          setReceipt(receiptId);
        } else {
          onCancelled();
          showMessageModal(`Cancelación de crédito confirmada. Recibo ${receiptId}.`);
        }
      } else {
        setMessage(result.outcome === 'awaiting_refund_confirmation'
          ? 'Hay una operación preparada. Confirma con el mismo motivo y caja para continuar.'
          : 'Resultado pendiente. Vuelve a verificar el recibo de esta operación.');
      }
    } catch (error) {
      if (active.current) {
        const cashMessage = {
          CREDIT_REFUND_CASH_NOT_AUTHORIZED: 'Abre una caja propia antes de volver a confirmar.',
          CREDIT_REFUND_CASH_INSUFFICIENT: 'La caja actual no tiene efectivo suficiente para esta devolución.'
        }[error?.message];
        setMessage(cashMessage || error?.message || 'No se pudo confirmar la operación.');
      }
    } finally {
      busy.current = false;
      if (active.current) {
        setProcessing(false);
        setRevision((value) => value + 1);
      }
    }
  };
  const cashAvailable = (amount) => preview.cash_session_id && Number(preview.cash_available) >= Number(amount);
  const disabled = processing || !reason.trim();
  return (
    <section className="sale-cancellation-refunds" aria-label="Devolución de abonos asignados">
      <h3>Devolver asignaciones de crédito</h3>
      <p>Deuda de esta nota {money.format(preview.current_balance_due)}. Devuelto {money.format(preview.refunded)}.</p>
      <p>Caja actual autorizada {preview.cash_session_id || 'sin caja abierta'}.</p>
      <label>
        Motivo de devolución o cancelación de crédito
        <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} disabled={processing} />
      </label>
      <ul>
        {preview.allocations.map((allocation) => (
          <li key={allocation.payment_id}>
            Abono {allocation.payment_id} · {allocation.payment_method} · {money.format(allocation.refundable)} reversibles
            {allocation.original_cash_session_id && <small> · Caja original {allocation.original_cash_session_id}</small>}
            {Number(allocation.refundable) > 0 && (
              <button type="button" disabled={disabled || (cashMethod(allocation.payment_method) && !cashAvailable(allocation.refundable))}
                onClick={() => perform(allocation)}>
                Confirmar devolución de {money.format(allocation.refundable)}
              </button>
            )}
          </li>
        ))}
      </ul>
      {Number(preview.refunded) > 0 && preview.allocations.every((entry) => Number(entry.refundable) === 0) && (
        <button type="button" disabled={disabled || (cashMethod(preview.initial_method) && !cashAvailable(preview.initial_payment))}
          onClick={() => perform()}>
          Confirmar cancelación de crédito y devolver {money.format(preview.initial_payment)}
        </button>
      )}
      <p>Tarjeta y transferencia se registran como devoluciones internas.</p>
      {preview.receipts?.map((item) => (
        <p key={item.id}>Recibo {item.id} · Abono {item.payment_id} · {money.format(item.amount)}</p>
      ))}
      {receipt && <p role="status">Recibo confirmado {receipt}</p>}
      {message && <p role="alert">{message}</p>}
    </section>
  );
}
