import { useState } from 'react';
import {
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
  const [coverState, setCoverState] = useState({ src: '', orientation: 'landscape' });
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
  const whatsappPhone = String(portal.whatsappPhone || '').trim();
  const whatsappDigits = whatsappPhone.replace(/\D/g, '');
  const contactEmail = String(portal.contactEmail || '').trim();
  const businessTypeLabel = getBusinessTypeLabel(portal.businessType);
  const coverSource = String(portal.coverImageUrl || '');
  const coverOrientation = coverState.src === coverSource ? coverState.orientation : 'landscape';
  const headline = String(portal.headline || '').trim();
  const description = String(portal.description || '').trim();
  const hasDescription = Boolean(description && description !== headline);
  const minOrderTotal = Number(portal.minOrderTotal);
  const hasMinimumOrder = Number.isFinite(minOrderTotal) && minOrderTotal > 0;
  const hasContacts = Boolean(whatsappDigits || contactEmail);
  const hasStoreDetails = Boolean(portal.address || hasFulfillment || hasMinimumOrder || hasContacts);

  const handleCoverLoad = (event) => {
    const { naturalWidth, naturalHeight } = event.currentTarget;
    setCoverState({
      src: coverSource,
      orientation: naturalHeight > naturalWidth ? 'portrait' : 'landscape'
    });
  };

  return (
    <header className="public-store-header">
      <div
        className="public-store-header__cover-wrap"
        data-cover-orientation={coverOrientation}
      >
        <PublicSafeImage
          src={coverSource}
          allowLocalBlobUrl={allowLocalBlobImages}
          alt={`Portada de ${portal.name}`}
          fallbackLabel={`Portada de ${portal.name}`}
          className={`public-store-header__cover${coverOrientation === 'portrait' ? ' public-store-header__cover--portrait' : ''}`}
          eager
          onLoad={handleCoverLoad}
        />
        <div className="public-store-header__cover-shade" aria-hidden="true" />
      </div>


      <div className="public-store-header__content">
        <PublicSafeImage
          src={portal.logoUrl}
          allowLocalBlobUrl={allowLocalBlobImages}
          alt={'Logo de ' + portal.name}
          fallbackLabel={'Logo de ' + portal.name}
          className="public-store-header__logo"
          eager
        />
        <div className="public-store-header__primary">
          <div className="public-store-header__identity-row">
            <div className="public-store-header__identity">
              <h1>{portal.name}</h1>
              <div className="public-store-header__identity-subline">
                {businessTypeLabel ? <span className="public-store-header__business-type">{businessTypeLabel}</span> : null}
                {headline ? <p className="public-store-header__headline">{headline}</p> : null}
              </div>
            </div>
          </div>
          <span
            className="public-store-availability"
            data-order-state={availabilityState}
            role="status"
            aria-live="polite"
            aria-label={'Disponibilidad para pedidos: ' + availabilityLabel + (availabilityDetail ? '. ' + availabilityDetail : '')}
          >
            <span className="public-store-availability__pill">
              <span className="public-store-availability__indicator" aria-hidden="true" />
              <strong>{availabilityLabel === 'Abierto' ? 'Pedidos abiertos' : availabilityLabel}</strong>
            </span>
            {availabilityDetail ? <span className="public-store-availability__detail">{availabilityDetail}</span> : null}
          </span>
          {hasDescription ? <p className="public-store-header__description">{description}</p> : null}
        </div>

        {hasStoreDetails ? (
          <div className="public-store-header__overview" role="group" aria-label="Información del negocio">
            {portal.address ? (
              <section className="public-store-header__info-block" aria-label="Ubicación">
                <p className="public-store-header__section-label">Ubicación</p>
                <address className="public-store-header__address" aria-label="Dirección del negocio">
                  <MapPin aria-hidden="true" size={18} />
                  <span>{portal.address}</span>
                </address>
              </section>
            ) : null}
            {hasFulfillment || hasMinimumOrder ? (
              <section className="public-store-header__info-block" aria-label="Cómo recibir tu pedido">
                <p className="public-store-header__section-label public-store-header__sales-label">Modalidades de venta</p>
                {hasFulfillment ? <div className="public-store-header__fulfillment" role="group" aria-label="Modalidades disponibles">
                  {portal.pickupEnabled === true ? (
                    <span className="public-store-header__fulfillment-item"><ShoppingBag aria-hidden="true" size={17} />Recoger en negocio</span>
                  ) : null}
                  {portal.deliveryEnabled === true ? (
                    <span className="public-store-header__fulfillment-item"><Truck aria-hidden="true" size={17} />Entrega a domicilio</span>
                  ) : null}
                </div> : null}
                {hasMinimumOrder ? (
                  <p className="public-store-header__minimum-order">
                    <ShoppingBag aria-hidden="true" size={17} />
                    <span>Pedido mínimo</span>
                    <strong>{formatCurrency(minOrderTotal)}</strong>
                  </p>
                ) : null}
              </section>
            ) : null}
            {hasContacts ? (
              <section className="public-store-header__info-block public-store-header__options" aria-label="Contacto">
                {whatsappDigits || contactEmail ? (
                  <>
                    <p className="public-store-header__section-label">Contacto</p>
                    <p className="public-store-header__contact-prompt">¿Necesitas ayuda? Contáctanos</p>
                    <div className="public-store-header__contacts" role="group" aria-label="Contactar al negocio">
                      {whatsappDigits ? (
                        <a className="public-store-header__contact-link"
                          href={'https://wa.me/' + whatsappDigits}
                          target="_blank" rel="noopener noreferrer"
                          aria-label={'WhatsApp ' + whatsappPhone}
                          title={'WhatsApp ' + whatsappPhone}>
                          <MessageCircle aria-hidden="true" size={19} />
                          <span className="public-store-header__contact-label">WhatsApp</span>
                          <span className="public-store-header__contact-value">{whatsappPhone}</span>
                        </a>
                      ) : null}
                      {contactEmail ? (
                        <a className="public-store-header__contact-link"
                          href={'mailto:' + contactEmail}
                          aria-label={'Correo electrónico ' + contactEmail}
                          title={'Correo electrónico ' + contactEmail}>
                          <Mail aria-hidden="true" size={19} />
                          <span className="public-store-header__contact-label">Correo</span>
                          <span className="public-store-header__contact-value">{contactEmail}</span>
                        </a>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
    </header>
  );
}

export default PublicStoreHeader;
