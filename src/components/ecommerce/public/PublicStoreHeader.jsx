import { useState } from 'react';
import {
  ChevronDown,
  Clock3,
  Info,
  Mail,
  MapPin,
  MessageCircle,
  ShoppingBag,
  Truck
} from 'lucide-react';
import PublicSafeImage from './PublicSafeImage';
import { getAvailabilityDetail, getAvailabilityLabel } from '../../../utils/ecommerceAvailability';
import { normalizeBusinessType } from '../../../utils/businessType';
import './PublicResponsive.css';

const BUSINESS_TYPE_LABELS = Object.freeze({
  food_service: 'Restaurante / Cocina',
  farmacia: 'Farmacia',
  'verduleria/fruteria': 'Frutería / Verdulería',
  abarrotes: 'Abarrotes / Tienda',
  apparel: 'Ropa / Boutique',
  hardware: 'Ferretería',
  otro: 'Otro'
});

const getBusinessTypeLabel = (value) => {
  const values = Array.isArray(value) ? value : [value];
  const firstValue = values.find((item) => String(item || '').trim());
  if (!firstValue) return '';

  const normalized = normalizeBusinessType(firstValue, null);
  return BUSINESS_TYPE_LABELS[normalized] || String(firstValue).trim();
};

const formatTime = (value) => {
  if (typeof value !== 'string' || !value) return '';
  return value.slice(0, 5);
};

const formatLocalDate = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export function getTodayHoursLabel(hours, now = new Date()) {
  const weekly = Array.isArray(hours?.weekly) ? hours.weekly : [];
  const exceptions = Array.isArray(hours?.exceptions) ? hours.exceptions : [];
  const todayDate = formatLocalDate(now);
  const exception = exceptions.find((item) => item?.date === todayDate);
  const schedule = exception || weekly.find((item) => Number(item?.weekday) === now.getDay());

  if (!schedule) return 'Horario no configurado';
  if (schedule.isOpen === false) return 'Cerrado hoy';

  const opensAt = formatTime(schedule.opensAt);
  const closesAt = formatTime(schedule.closesAt);
  if (!opensAt || !closesAt) return 'Horario no configurado';
  return `Abierto hoy de ${opensAt} a ${closesAt}`;
}

const MXN_CURRENCY_FORMATTER = new Intl.NumberFormat('es-MX', {
  style: 'currency',
  currency: 'MXN',
});

const formatCurrency = (value) => MXN_CURRENCY_FORMATTER.format(Number(value) || 0);

function PublicStoreHeader({ portal, hours, availability, allowLocalBlobImages = false }) {
  const [coverState, setCoverState] = useState({ src: '', orientation: 'landscape', failed: false });
  const availabilityLabel = getAvailabilityLabel(availability);
  const availabilityDetail = availability?.legacy
    ? getTodayHoursLabel(hours)
    : getAvailabilityDetail(availability);
  const availabilityState = availability?.code === 'OPEN' && availability?.acceptingOrders === true
    ? 'open'
    : availability?.code === 'ORDERS_PAUSED'
      ? 'paused'
      : availability?.code === 'OUTSIDE_BUSINESS_HOURS'
        ? 'closed'
        : 'unavailable';
  const hasFulfillment = portal.pickupEnabled === true || portal.deliveryEnabled === true;
  const whatsappDigits = String(portal.whatsappPhone || '').replace(/\D/g, '');
  const businessTypeLabel = getBusinessTypeLabel(portal.businessType);
  const coverSource = String(portal.coverImageUrl || '');
  const coverOrientation = coverState.src === coverSource ? coverState.orientation : 'landscape';
  const coverPlaceholder = !coverSource || (coverState.src === coverSource && coverState.failed);
  const headline = String(portal.headline || '').trim();
  const description = String(portal.description || '').trim();
  const hasDescription = Boolean(description && description !== headline);
  const hasAdditionalInformation = Boolean(
    hasDescription || whatsappDigits || portal.contactEmail || Number(portal.minOrderTotal) > 0
  );

  const handleCoverLoad = (event) => {
    const { naturalWidth, naturalHeight } = event.currentTarget;
    setCoverState({
      src: coverSource,
      orientation: naturalHeight > naturalWidth ? 'portrait' : 'landscape',
      failed: false
    });
  };

  const handleCoverError = () => {
    setCoverState({ src: coverSource, orientation: 'landscape', failed: true });
  };

  return (
    <header className="public-store-header">
      <div
        className="public-store-header__cover-wrap"
        data-cover-orientation={coverOrientation}
        data-cover-placeholder={coverPlaceholder ? 'true' : 'false'}
      >
        {coverSource ? (
          <PublicSafeImage
            src={coverSource}
            allowLocalBlobUrl={allowLocalBlobImages}
            alt={`Portada de ${portal.name}`}
            fallbackLabel={`Portada de ${portal.name}`}
            className={`public-store-header__cover${coverOrientation === 'portrait' ? ' public-store-header__cover--portrait' : ''}`}
            eager
            onLoad={handleCoverLoad}
            onError={handleCoverError}
          />
        ) : (
          <div className="public-store-header__cover public-store-header__cover--placeholder" aria-hidden="true" />
        )}
        <div className="public-store-header__cover-shade" aria-hidden="true" />
      </div>

      <div className="public-store-header__content">
        <div className="public-store-header__identity-row">
          <PublicSafeImage
            src={portal.logoUrl}
            allowLocalBlobUrl={allowLocalBlobImages}
            alt={`Logo de ${portal.name}`}
            fallbackLabel={`Logo de ${portal.name}`}
            className="public-store-header__logo"
            eager
          />

          <div className="public-store-header__identity">
            <h1>{portal.name}</h1>
            <div className="public-store-header__identity-subline">
              {businessTypeLabel ? (
                <span className="public-store-header__business-type">{businessTypeLabel}</span>
              ) : null}
              {headline ? <p className="public-store-header__headline">{headline}</p> : null}
            </div>
          </div>
        </div>

        <div className="public-store-header__overview">
          <div className="public-store-header__summary" role="group" aria-label="Estado y ubicación del negocio">
            <span
              className="public-store-availability"
              data-order-state={availabilityState}
              role="status"
              aria-live="polite"
              aria-label={`Disponibilidad para pedidos: ${availabilityLabel}${availabilityDetail ? `. ${availabilityDetail}` : ''}`}
            >
              <Clock3 aria-hidden="true" size={18} />
              <span className="public-store-availability__copy">
                <small>Pedidos</small>
                <strong>{availabilityLabel}</strong>
                {availabilityDetail ? <span>{availabilityDetail}</span> : null}
              </span>
            </span>
            {portal.address ? (
              <address className="public-store-header__address" aria-label="Dirección del negocio">
                <MapPin aria-hidden="true" size={18} />
                <span>{portal.address}</span>
              </address>
            ) : null}
          </div>

          <div className="public-store-header__options">
            {hasFulfillment ? (
              <div className="public-store-header__fulfillment" role="group" aria-label="Modalidades disponibles">
                {portal.pickupEnabled === true ? (
                  <span className="public-store-badge"><ShoppingBag aria-hidden="true" size={16} />Recoger en negocio</span>
                ) : null}
                {portal.deliveryEnabled === true ? (
                  <span className="public-store-badge"><Truck aria-hidden="true" size={16} />Entrega a domicilio</span>
                ) : null}
              </div>
            ) : null}

            {hasAdditionalInformation ? (
              <details className="public-store-header__information">
                <summary>
                  <Info aria-hidden="true" size={17} />
                  Información
                  <ChevronDown aria-hidden="true" size={16} />
                </summary>
                <div className="public-store-header__details" role="group" aria-label="Información del negocio">
                  {hasDescription ? <p className="public-store-header__description">{description}</p> : null}
                  {whatsappDigits ? (
                    <a
                      href={`https://wa.me/${whatsappDigits}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <MessageCircle aria-hidden="true" size={18} />
                      WhatsApp {portal.whatsappPhone}
                    </a>
                  ) : null}
                  {portal.contactEmail ? (
                    <a href={`mailto:${portal.contactEmail}`}>
                      <Mail aria-hidden="true" size={18} />
                      {portal.contactEmail}
                    </a>
                  ) : null}
                  {Number(portal.minOrderTotal) > 0 ? (
                    <span><ShoppingBag aria-hidden="true" size={18} />Pedido mínimo {formatCurrency(portal.minOrderTotal)}</span>
                  ) : null}
                </div>
              </details>
            ) : null}
          </div>
        </div>
      </div>
    </header>
  );
}

export default PublicStoreHeader;
