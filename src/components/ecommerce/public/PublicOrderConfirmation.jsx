import { useState } from 'react';
import { CheckCircle2, Copy, ExternalLink, MessageCircle, ChevronRight } from 'lucide-react';
import {
  appendPublicTrackingToWhatsappUrl,
  buildPublicTrackingUrl
} from '../../../config/publicOrigins';

const formatCurrency = (value, currency = 'MXN') => new Intl.NumberFormat('es-MX', {
  style: 'currency',
  currency,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
}).format(Number(value) || 0);

const formatDateTime = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Fecha no disponible';
  return new Intl.DateTimeFormat('es-MX', {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(date);
};

const getTrackingUrl = (slug, trackingToken) => {
  if (!slug || !trackingToken) return '';
  try {
    return buildPublicTrackingUrl(slug, trackingToken);
  } catch {
    return '';
  }
};

function PublicOrderConfirmation({
  order,
  slug,
  whatsapp,
  whatsappEnabled
}) {
  const [copied, setCopied] = useState('');
  const trackingUrl = getTrackingUrl(slug, order?.trackingToken);
  const whatsappUrl = trackingUrl
    ? appendPublicTrackingToWhatsappUrl(whatsapp?.url, trackingUrl)
    : whatsapp?.url || '';
  const canOpenWhatsapp = whatsappEnabled === true && Boolean(whatsappUrl);

  const copyText = async (value, kind) => {
    if (!value || !globalThis.navigator?.clipboard?.writeText) return;
    try {
      await globalThis.navigator.clipboard.writeText(value);
      setCopied(kind);
    } catch {
      setCopied('');
    }
  };

  return (
    <section className="public-order-confirmation" aria-labelledby="public-order-confirmation-title">
      <div className="public-order-confirmation__icon" aria-hidden="true">
        <CheckCircle2 size={34} />
      </div>
      <h2 id="public-order-confirmation-title">Pedido enviado</h2>
      <p className="public-order-confirmation__lead">Pendiente de confirmación del negocio.</p>

      <dl className="public-order-confirmation__details">
        <div><dt>Código del pedido</dt><dd>{order?.code || 'No disponible'}</dd></div>
        <div><dt>Total del pedido</dt><dd>{formatCurrency(order?.total, order?.currency)}</dd></div>
        <div><dt>Modalidad</dt><dd>{order?.fulfillmentMethod === 'delivery' ? 'Entrega a domicilio' : 'Recoger en el negocio'}</dd></div>
        <div><dt>Fecha y hora</dt><dd>{formatDateTime(order?.createdAt)}</dd></div>
        <div><dt>Estado</dt><dd>Pedido recibido</dd></div>
      </dl>

      {canOpenWhatsapp ? (
        <div className="public-order-confirmation__notify">
          <h3>Notifica al negocio</h3>
          <p>Tu pedido ya está registrado. Avisa al negocio por WhatsApp para agilizar su atención.</p>
          <a className="ui-button ui-button--primary public-order-confirmation__primary"
            href={whatsappUrl} target="_blank" rel="noopener noreferrer">
            <MessageCircle aria-hidden="true" size={20} />
            Notificar por WhatsApp
            <ChevronRight aria-hidden="true" size={18} />
          </a>
        </div>
      ) : (
        <p className="public-checkout-inline-note">El pedido ya fue registrado. No necesitas realizar ninguna acción adicional para enviarlo.</p>
      )}
      {trackingUrl ? (
        <div className="public-order-confirmation__actions">
          <a className="ui-button ui-button--primary public-order-confirmation__primary" href={trackingUrl}>
            <ExternalLink aria-hidden="true" size={18} />
            Ver seguimiento del pedido
          </a>
          <button type="button" className="ui-button public-order-confirmation__copy"
            onClick={() => copyText(trackingUrl, 'tracking')}>
            <Copy aria-hidden="true" size={18} />
            {copied === 'tracking' ? 'Enlace copiado' : 'Copiar enlace de seguimiento'}
          </button>
          <span className="public-order-confirmation__copy-status" role="status">{copied === 'tracking' ? 'Enlace copiado' : ''}</span>
        </div>
      ) : null}
    </section>
  );
}

export default PublicOrderConfirmation;
