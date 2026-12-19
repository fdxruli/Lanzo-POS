import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, LoaderCircle, MapPin, PackageCheck, Truck, X } from 'lucide-react';
import PublicOrderConfirmation from './PublicOrderConfirmation';
import {
  lockPublicDocumentScroll,
  unlockPublicDocumentScroll
} from '../../../utils/publicDocumentScroll';
import {
  createEmptyEcommerceDeliveryAddress,
  formatEcommerceDeliveryAddress,
  normalizeEcommerceDeliveryAddress
} from '../../../utils/ecommerceDeliveryAddress';
import {
  buildAcceptedEcommerceOrderItems,
  getAcceptedEcommerceSubtotal,
  haveSameAcceptedEcommerceEconomics
} from '../../../utils/ecommercePriceAcceptance';

const STALE_CART_CODES = new Set([
  'ECOMMERCE_PRODUCT_NOT_FOUND',
  'ECOMMERCE_PRODUCT_NOT_AVAILABLE',
  'ECOMMERCE_PRODUCT_UNAVAILABLE',
  'ECOMMERCE_INVALID_QUANTITY',
  'ECOMMERCE_STOCK_LIMIT_EXCEEDED',
  'ECOMMERCE_INSUFFICIENT_STOCK',
  'STOCK_INSUFFICIENT',
  'ECOMMERCE_MIN_ORDER_NOT_REACHED',
]);

const formatCurrency = (value, currency = 'MXN') => new Intl.NumberFormat('es-MX', {
  style: 'currency',
  currency,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
}).format(Number(value) || 0);

const getInitialFulfillmentMethod = (portal) => {
  if (portal?.pickupEnabled) return 'pickup';
  if (portal?.deliveryEnabled) return 'delivery';
  return '';
};

const createEmptyForm = (portal) => ({
  name: '',
  phone: '',
  fulfillmentMethod: getInitialFulfillmentMethod(portal),
  deliveryAddress: createEmptyEcommerceDeliveryAddress(),
  notes: '',
});

const normalizeForm = (form) => {
  const fulfillmentMethod = form.fulfillmentMethod;
  const deliveryAddress = fulfillmentMethod === 'delivery'
    ? normalizeEcommerceDeliveryAddress(form.deliveryAddress)
    : null;
  return {
    name: form.name.trim().slice(0, 120),
    phone: form.phone.trim().slice(0, 40),
    address: deliveryAddress ? formatEcommerceDeliveryAddress(deliveryAddress) : '',
    notes: form.notes.trim().slice(0, 1000),
    fulfillmentMethod,
    ...(deliveryAddress ? { deliveryAddress } : {})
  };
};

function validateCheckout(form, portal, cart, requestUncertain, acceptedItems) {
  const errors = {};
  const normalized = normalizeForm(form);
  const phoneDigits = normalized.phone.replace(/\D/g, '');
  const validationCart = requestUncertain
    ? { items: acceptedItems, isReconciled: true, minimumReached: true }
    : cart;

  if (normalized.name.length < 2) errors.name = 'Escribe al menos 2 caracteres.';
  if (phoneDigits.length < 8) errors.phone = 'Escribe un teléfono con al menos 8 dígitos.';

  const methodAvailable = (
    (normalized.fulfillmentMethod === 'pickup' && portal?.pickupEnabled)
    || (normalized.fulfillmentMethod === 'delivery' && portal?.deliveryEnabled)
  );
  if (!methodAvailable) errors.fulfillmentMethod = 'Selecciona una modalidad disponible.';

  if (normalized.fulfillmentMethod === 'delivery') {
    const address = normalized.deliveryAddress;
    if (!address.street) errors['deliveryAddress.street'] = 'Escribe la calle, avenida o camino.';
    if (!address.neighborhood) errors['deliveryAddress.neighborhood'] = 'Escribe la colonia, barrio, ejido o localidad.';
    if (address.municipality.length < 2) errors['deliveryAddress.municipality'] = 'Escribe el municipio o ciudad.';
    if (!address.state) errors['deliveryAddress.state'] = 'Escribe el estado.';
    if (!address.postalCode) {
      errors['deliveryAddress.postalCode'] = 'Escribe el código postal.';
    } else if (!/^\d{5}$/.test(address.postalCode)) {
      errors['deliveryAddress.postalCode'] = 'Escribe un código postal de 5 dígitos.';
    }
  }

  if (!validationCart?.isReconciled) errors.cart = 'El carrito todavía se está actualizando.';
  if (!Array.isArray(validationCart?.items) || validationCart.items.length === 0) errors.cart = 'Agrega productos al carrito.';
  if (!validationCart?.minimumReached) errors.cart = 'El pedido no alcanza el mínimo requerido.';
  if (validationCart?.items?.some((item) => !Number.isInteger(item.quantity) || item.quantity <= 0)) {
    errors.cart = 'Revisa las cantidades del carrito.';
  }

  return { errors, normalized };
}

function PublicCheckoutDialog({
  isOpen,
  status,
  error,
  portal,
  features,
  cart,
  acceptedItems,
  observedItems,
  requestUncertain = false,
  confirmedOrder,
  onClose,
  onSubmit,
  onAcceptCurrentTotal,
  onClearPriceAcceptance,
  onReviewCart,
  onRefreshCart,
  onContinue,
  acceptingOrders = true,
  acceptTotalOnConfirm = false,
}) {
  const closeButtonRef = useRef(null);
  const submitPromiseRef = useRef(null);
  const [form, setForm] = useState(() => createEmptyForm(portal));
  const [fieldErrors, setFieldErrors] = useState({});
  const isSubmitting = status === 'submitting';
  const isConfirmed = status === 'confirmed';
  const currentAcceptedItems = useMemo(
    () => buildAcceptedEcommerceOrderItems(cart?.items),
    [cart?.items]
  );
  const hasAcceptedCurrentTotal = Array.isArray(acceptedItems)
    && haveSameAcceptedEcommerceEconomics(acceptedItems, cart?.items);
  const comparisonItems = Array.isArray(acceptedItems) ? acceptedItems : observedItems;
  const hasCheckoutPriceChanged = Array.isArray(comparisonItems)
    && !haveSameAcceptedEcommerceEconomics(comparisonItems, cart?.items);
  const previousTotal = getAcceptedEcommerceSubtotal(comparisonItems);
  const currentTotal = getAcceptedEcommerceSubtotal(currentAcceptedItems);
  const hasValidCurrentPricing = currentTotal !== null;
  const deltaTotal = currentTotal !== null && previousTotal !== null
    ? (Number(currentTotal) - Number(previousTotal)).toFixed(2)
    : null;
  const portalSlug = portal?.slug || '';
  const pickupEnabled = portal?.pickupEnabled === true;
  const deliveryEnabled = portal?.deliveryEnabled === true;
  const fulfillmentPortal = useMemo(() => ({
    pickupEnabled,
    deliveryEnabled,
  }), [deliveryEnabled, pickupEnabled]);
  const availableMethods = useMemo(() => [
    pickupEnabled ? 'pickup' : null,
    deliveryEnabled ? 'delivery' : null,
  ].filter(Boolean), [deliveryEnabled, pickupEnabled]);

  useEffect(() => {
    if (!isOpen) return undefined;
    lockPublicDocumentScroll('public-checkout');
    closeButtonRef.current?.focus();

    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && !isSubmitting) onClose();
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      unlockPublicDocumentScroll('public-checkout');
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, isSubmitting, onClose]);

  useEffect(() => {
    setForm(createEmptyForm(fulfillmentPortal));
    setFieldErrors({});
  }, [fulfillmentPortal, portalSlug]);

  useEffect(() => {
    if (!isConfirmed) return;
    setForm(createEmptyForm(fulfillmentPortal));
    setFieldErrors({});
  }, [fulfillmentPortal, isConfirmed]);

  useEffect(() => {
    if (!isOpen || isConfirmed) return;
    setForm((current) => {
      const currentAvailable = (
        (current.fulfillmentMethod === 'pickup' && pickupEnabled)
        || (current.fulfillmentMethod === 'delivery' && deliveryEnabled)
      );
      if (currentAvailable) return current;
      return {
        ...current,
        fulfillmentMethod: getInitialFulfillmentMethod(fulfillmentPortal),
        deliveryAddress: createEmptyEcommerceDeliveryAddress(),
      };
    });
  }, [deliveryEnabled, fulfillmentPortal, isConfirmed, isOpen, pickupEnabled]);

  if (!isOpen) return null;

  const updateField = (field, value) => {
    setForm((current) => {
      if (field === 'fulfillmentMethod' && value === 'pickup') {
        return {
          ...current,
          fulfillmentMethod: value,
          deliveryAddress: current.deliveryAddress
        };
      }
      return { ...current, [field]: value };
    });
    setFieldErrors((current) => {
      const next = { ...current, [field]: undefined, cart: undefined };
      if (field === 'fulfillmentMethod' && value === 'pickup') {
        Object.keys(createEmptyEcommerceDeliveryAddress()).forEach((addressField) => {
          next[`deliveryAddress.${addressField}`] = undefined;
        });
      }
      return next;
    });
  };

  const updateDeliveryAddressField = (field, value) => {
    setForm((current) => ({
      ...current,
      deliveryAddress: {
        ...current.deliveryAddress,
        [field]: value
      }
    }));
    setFieldErrors((current) => ({
      ...current,
      [`deliveryAddress.${field}`]: undefined,
      cart: undefined
    }));
  };

  const submit = async (event) => {
    event.preventDefault();
    if (isSubmitting || submitPromiseRef.current) return;
    const validation = validateCheckout(form, portal, cart, requestUncertain, acceptedItems);
    setFieldErrors(validation.errors);
    if (Object.keys(validation.errors).length > 0) return;
    const acceptOnSubmit = directAcceptance && !requestUncertain && !hasAcceptedCurrentTotal;
    if (acceptOnSubmit && (hasCheckoutPriceChanged || !hasValidCurrentPricing
      || !cart?.isReconciled || acceptingOrders !== true || !Array.isArray(observedItems))) return;
    const submitPromise = Promise.resolve(acceptOnSubmit
      ? onSubmit(validation.normalized, currentAcceptedItems)
      : onSubmit(validation.normalized));
    submitPromiseRef.current = submitPromise;
    try {
      await submitPromise;
    } catch {
      // La página conserva el error seguro y permite reintentar con la misma llave.
    } finally {
      if (submitPromiseRef.current === submitPromise) submitPromiseRef.current = null;
    }
  };

  const handleContinue = () => {
    setForm(createEmptyForm(fulfillmentPortal));
    setFieldErrors({});
    onContinue();
  };

  const showRefresh = error?.action === 'adjust_quantity' || STALE_CART_CODES.has(error?.code);
  const checkoutCurrency = cart?.currency || 'MXN';
  const acceptedItemsMissing = requestUncertain && !Array.isArray(acceptedItems);
  const requiresOrderCheck = requestUncertain && error?.action === 'check_orders';
  const pickupOnly = pickupEnabled && !deliveryEnabled && !isConfirmed;
  const redesigned = !isConfirmed && (pickupEnabled || deliveryEnabled);
  const directAcceptance = pickupOnly || (redesigned && acceptTotalOnConfirm);

  return (
    <div className={`public-checkout-modal${isConfirmed ? " public-checkout-modal--confirmed" : ""}${redesigned ? " public-checkout-modal--redesigned" : ""}${pickupOnly ? " public-checkout-modal--pickup" : ""}`}>
      <button
        type="button"
        className="public-checkout-modal__backdrop"
        onClick={isSubmitting ? undefined : onClose}
        aria-label="Cerrar checkout"
        disabled={isSubmitting}
      />
      <section
        className="public-checkout-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={isConfirmed ? 'public-order-confirmation-title' : 'public-checkout-title'}
      >
        <header className="public-checkout-dialog__header">
          <div>
            <p className="public-store-section-kicker" hidden={redesigned || isConfirmed}>
              {isConfirmed ? 'Confirmación' : 'Datos del pedido'}
            </p>
            {!isConfirmed ? <h2 id="public-checkout-title">Finalizar pedido</h2> : null}
            {redesigned ? <p className="public-checkout-pickup-lead">Completa tus datos para realizar el pedido.</p> : null}
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="public-icon-button"
            onClick={isConfirmed ? handleContinue : onClose}
            disabled={isSubmitting}
            aria-label="Cerrar checkout"
          >
            <X aria-hidden="true" size={22} />
          </button>
        </header>

        <div className="public-checkout-dialog__body">
          {isConfirmed ? (
            <PublicOrderConfirmation
              order={confirmedOrder?.order}
              slug={portal?.slug}
              whatsapp={confirmedOrder?.whatsapp}
              whatsappEnabled={features?.whatsappCheckout === true}
            />
          ) : (
            <form className="public-checkout-form" onSubmit={submit} noValidate>
              <div className="public-checkout-fields-group">
              {pickupOnly ? <div className="public-checkout-pickup-intro"><PackageCheck aria-hidden="true" size={24} /><span><strong>Recoger en tienda</strong><small>Recoge tu pedido en el negocio.</small></span></div> : null}
              {deliveryEnabled && !pickupEnabled ? <div className="public-checkout-pickup-intro"><Truck aria-hidden="true" size={24} /><span><strong>Enviar a domicilio</strong><small>El negocio coordinará la entrega.</small></span></div> : null}
              <fieldset className={`public-checkout-methods${availableMethods.length === 1 ? " public-checkout-methods--single" : " public-checkout-methods--multiple"}`} disabled={isSubmitting}>
                <legend>Modalidad *</legend>
                {availableMethods.includes('pickup') ? (
                  <label>
                    <input
                      type="radio"
                      name="fulfillmentMethod"
                      value="pickup"
                      checked={form.fulfillmentMethod === 'pickup'}
                      onChange={(event) => updateField('fulfillmentMethod', event.target.value)}
                    />
                    <PackageCheck aria-hidden="true" size={20} />
                    <span>
                      <strong>Recoger</strong>
                      <small>Recoge tu pedido en el negocio.</small>
                    </span>
                  </label>
                ) : null}
                {availableMethods.includes('delivery') ? (
                  <label>
                    <input
                      type="radio"
                      name="fulfillmentMethod"
                      value="delivery"
                      checked={form.fulfillmentMethod === 'delivery'}
                      onChange={(event) => updateField('fulfillmentMethod', event.target.value)}
                    />
                    <Truck aria-hidden="true" size={20} />
                    <span>
                      <strong>Domicilio</strong>
                      <small>El negocio coordinará la entrega.</small>
                    </span>
                  </label>
                ) : null}
                {fieldErrors.fulfillmentMethod ? <small>{fieldErrors.fulfillmentMethod}</small> : null}
              </fieldset>
              {redesigned ? <h3 className="public-checkout-pickup-fields-title">Tus datos</h3> : null}
              <label className="public-checkout-field">
                <span>Nombre *</span>
                <input
                  type="text"
                  name="name"
                  autoComplete="name"
                  placeholder={redesigned ? "Escribe tu nombre" : undefined}
                  maxLength={120}
                  value={form.name}
                  onChange={(event) => updateField('name', event.target.value)}
                  aria-invalid={Boolean(fieldErrors.name)}
                  aria-describedby={fieldErrors.name ? 'public-checkout-name-error' : undefined}
                  disabled={isSubmitting}
                />
                {fieldErrors.name ? <small id="public-checkout-name-error">{fieldErrors.name}</small> : null}
              </label>

              <label className="public-checkout-field">
                <span>Teléfono *</span>
                <input
                  type="tel"
                  name="phone"
                  autoComplete="tel"
                  placeholder={redesigned ? "Número de teléfono" : undefined}
                  inputMode="tel"
                  maxLength={40}
                  value={form.phone}
                  onChange={(event) => updateField('phone', event.target.value)}
                  aria-invalid={Boolean(fieldErrors.phone)}
                  aria-describedby={fieldErrors.phone ? 'public-checkout-phone-error' : undefined}
                  disabled={isSubmitting}
                />
                {fieldErrors.phone ? <small id="public-checkout-phone-error">{fieldErrors.phone}</small> : null}
              </label>



              {form.fulfillmentMethod === 'delivery' ? (
                <fieldset className="public-checkout-address-fields" disabled={isSubmitting}>
                  <legend><MapPin aria-hidden="true" size={17} /> Dirección de entrega</legend>
                  <div className="public-checkout-address-grid">
                    <label className="public-checkout-field public-checkout-field--wide">
                      <span>Calle / avenida / camino *</span>
                      <input
                        type="text"
                        name="deliveryAddress.street"
                        autoComplete="address-line1"
                        maxLength={160}
                        placeholder={portal?.addressStreet ? `Ej. ${portal.addressStreet}` : undefined}
                        value={form.deliveryAddress.street}
                        onChange={(event) => updateDeliveryAddressField('street', event.target.value)}
                        aria-invalid={Boolean(fieldErrors['deliveryAddress.street'])}
                        aria-describedby={fieldErrors['deliveryAddress.street'] ? 'public-checkout-delivery-street-error' : undefined}
                      />
                      {fieldErrors['deliveryAddress.street'] ? <small id="public-checkout-delivery-street-error">{fieldErrors['deliveryAddress.street']}</small> : null}
                    </label>

                    <label className="public-checkout-field">
                      <span>Número exterior</span>
                      <input
                        type="text"
                        name="deliveryAddress.exteriorNumber"
                        autoComplete="address-line2"
                        maxLength={40}
                        placeholder="Número o S/N"
                        value={form.deliveryAddress.exteriorNumber}
                        onChange={(event) => updateDeliveryAddressField('exteriorNumber', event.target.value)}
                      />
                    </label>

                    <label className="public-checkout-field">
                      <span>Número interior</span>
                      <input
                        type="text"
                        name="deliveryAddress.interiorNumber"
                        maxLength={40}
                        value={form.deliveryAddress.interiorNumber}
                        onChange={(event) => updateDeliveryAddressField('interiorNumber', event.target.value)}
                      />
                    </label>

                    <label className="public-checkout-field public-checkout-field--wide">
                      <span>Colonia / barrio / ejido / localidad *</span>
                      <input
                        type="text"
                        name="deliveryAddress.neighborhood"
                        autoComplete="address-line2"
                        maxLength={160}
                        placeholder={portal?.addressNeighborhood ? `Ej. ${portal.addressNeighborhood}` : undefined}
                        value={form.deliveryAddress.neighborhood}
                        onChange={(event) => updateDeliveryAddressField('neighborhood', event.target.value)}
                        aria-invalid={Boolean(fieldErrors['deliveryAddress.neighborhood'])}
                        aria-describedby={fieldErrors['deliveryAddress.neighborhood'] ? 'public-checkout-delivery-neighborhood-error' : undefined}
                      />
                      {fieldErrors['deliveryAddress.neighborhood'] ? <small id="public-checkout-delivery-neighborhood-error">{fieldErrors['deliveryAddress.neighborhood']}</small> : null}
                    </label>

                    <label className="public-checkout-field">
                      <span>Municipio / ciudad *</span>
                      <input
                        type="text"
                        name="deliveryAddress.municipality"
                        autoComplete="address-level2"
                        maxLength={120}
                        placeholder={portal?.addressMunicipality ? `Ej. ${portal.addressMunicipality}` : undefined}
                        value={form.deliveryAddress.municipality}
                        onChange={(event) => updateDeliveryAddressField('municipality', event.target.value)}
                        aria-invalid={Boolean(fieldErrors['deliveryAddress.municipality'])}
                        aria-describedby={fieldErrors['deliveryAddress.municipality'] ? 'public-checkout-delivery-municipality-error' : undefined}
                      />
                      {fieldErrors['deliveryAddress.municipality'] ? <small id="public-checkout-delivery-municipality-error">{fieldErrors['deliveryAddress.municipality']}</small> : null}
                    </label>

                    <label className="public-checkout-field">
                      <span>Estado *</span>
                      <input
                        type="text"
                        name="deliveryAddress.state"
                        autoComplete="address-level1"
                        maxLength={80}
                        placeholder={portal?.addressState ? `Ej. ${portal.addressState}` : undefined}
                        value={form.deliveryAddress.state}
                        onChange={(event) => updateDeliveryAddressField('state', event.target.value)}
                        aria-invalid={Boolean(fieldErrors['deliveryAddress.state'])}
                        aria-describedby={fieldErrors['deliveryAddress.state'] ? 'public-checkout-delivery-state-error' : undefined}
                      />
                      {fieldErrors['deliveryAddress.state'] ? <small id="public-checkout-delivery-state-error">{fieldErrors['deliveryAddress.state']}</small> : null}
                    </label>

                    <label className="public-checkout-field">
                      <span>Código postal *</span>
                      <input
                        type="text"
                        name="deliveryAddress.postalCode"
                        autoComplete="postal-code"
                        inputMode="numeric"
                        maxLength={5}
                        placeholder={portal?.addressPostalCode ? `Ej. ${portal.addressPostalCode}` : undefined}
                        value={form.deliveryAddress.postalCode}
                        onChange={(event) => updateDeliveryAddressField('postalCode', event.target.value)}
                        aria-invalid={Boolean(fieldErrors['deliveryAddress.postalCode'])}
                        aria-describedby={fieldErrors['deliveryAddress.postalCode'] ? 'public-checkout-delivery-postal-code-error' : undefined}
                      />
                      {fieldErrors['deliveryAddress.postalCode'] ? <small id="public-checkout-delivery-postal-code-error">{fieldErrors['deliveryAddress.postalCode']}</small> : null}
                    </label>

                    <label className="public-checkout-field public-checkout-field--wide">
                      <span>Referencia para llegar</span>
                      <textarea
                        name="deliveryAddress.reference"
                        maxLength={500}
                        rows={2}
                        value={form.deliveryAddress.reference}
                        onChange={(event) => updateDeliveryAddressField('reference', event.target.value)}
                      />
                    </label>
                  </div>
                </fieldset>
              ) : null}

              <label className="public-checkout-field">
                <span>Notas {redesigned ? <small className="public-checkout-optional" aria-hidden="true">Opcional</small> : null}</span>
                <textarea
                  aria-label={redesigned ? "Notas" : undefined}
                  name="notes"
                  placeholder={redesigned ? "¿Algo que deba saber el negocio?" : undefined}
                  maxLength={1000}
                  rows={3}
                  value={form.notes}
                  onChange={(event) => updateField('notes', event.target.value)}
                  disabled={isSubmitting}
                />
              </label>

              {fieldErrors.cart ? (
                <p className="public-checkout-field-error" role="alert">{fieldErrors.cart}</p>
              ) : null}

              <p className="public-checkout-privacy">
                Tus datos se usarán únicamente para coordinar este pedido con el negocio.
              </p>

              </div>
              <div className="public-checkout-summary-group">
              {redesigned ? <h3 className="public-checkout-pickup-summary-title">Resumen del pedido</h3> : null}
              <div className="public-checkout-summary">
                <span>{cart?.totalUnits || 0} unidades{redesigned ? <small>Total del pedido</small> : null}</span>
                <strong>{hasValidCurrentPricing
                  ? formatCurrency(currentTotal, cart?.currency)
                  : 'Precio no disponible'}</strong>
              </div>

              {!hasValidCurrentPricing ? (
                <p className="public-checkout-field-error" role="alert">
                  No se pudo validar el precio de uno o más productos. Actualiza el catálogo antes de aceptar el total.
                </p>
              ) : null}

              {hasCheckoutPriceChanged ? (
                <section className="public-checkout-price-change" aria-live="polite">
                  <strong>El precio de tu pedido cambió</strong>
                  <dl>
                    <div><dt>Antes</dt><dd>{previousTotal === null
                      ? 'No disponible'
                      : formatCurrency(previousTotal, checkoutCurrency)}</dd></div>
                    <div><dt>Ahora</dt><dd>{currentTotal === null
                      ? 'No disponible'
                      : formatCurrency(currentTotal, checkoutCurrency)}</dd></div>
                    <div><dt>Diferencia</dt><dd>{deltaTotal === null
                      ? 'No disponible'
                      : `${Number(deltaTotal) > 0 ? '+' : ''}${formatCurrency(deltaTotal, checkoutCurrency)}`}</dd></div>
                  </dl>
                  {requestUncertain ? (
                    <p>El envío anterior pudo haberse registrado. Reintenta con la aceptación guardada para conocer su resultado.</p>
                  ) : (
                    <p>Revisa el carrito. El total nuevo solo se usará cuando lo aceptes.</p>
                  )}
                  <div className="public-checkout-price-change__actions">
                    <button type="button" onClick={onReviewCart} disabled={isSubmitting}>
                      Revisar carrito
                    </button>
                    {!requestUncertain ? (
                      <button
                        type="button"
                        className="ui-button ui-button--primary"
                        onClick={onAcceptCurrentTotal}
                        disabled={isSubmitting || !hasValidCurrentPricing
                          || !cart?.isReconciled || cart?.items?.length === 0}
                      >
                        Aceptar nuevo total y continuar
                      </button>
                    ) : null}
                  </div>
                </section>
              ) : null}

              {!directAcceptance && !hasCheckoutPriceChanged && !requestUncertain && hasValidCurrentPricing ? (
                <label className="public-checkout-price-acceptance">
                  <input
                    type="checkbox"
                    checked={hasAcceptedCurrentTotal}
                    onChange={(event) => (
                      event.target.checked
                        ? onAcceptCurrentTotal?.()
                        : onClearPriceAcceptance?.()
                    )}
                    disabled={isSubmitting || !cart?.isReconciled}
                  />
                  <span>Acepto el total de <strong>{formatCurrency(currentTotal, checkoutCurrency)}</strong>.</span>
                </label>
              ) : null}

              {acceptedItemsMissing ? (
                <p className="public-checkout-field-error" role="alert">
                  Este envío pendiente no conservó su aceptación de precios. Revisa si el negocio recibió el pedido antes de iniciar otro.
                </p>
              ) : null}

              {requiresOrderCheck ? (
                <p className="public-checkout-field-error" role="alert">
                  Esta clave ya está asociada a un pedido o a un envío en curso. Confirma con el negocio si lo recibió antes de intentar otro.
                </p>
              ) : null}

              {error ? (
                <div className="public-checkout-error" role="alert">
                  <AlertCircle aria-hidden="true" size={20} />
                  <div>
                    <strong>No se pudo confirmar el pedido</strong>
                    <p>{error.message}</p>
                    {showRefresh ? (
                      <button type="button" onClick={onRefreshCart}>
                        Actualizar carrito
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {directAcceptance && !requestUncertain && !hasCheckoutPriceChanged && hasValidCurrentPricing ? (
                <p className="public-checkout-privacy public-checkout-pickup-consent">Al confirmar, aceptas el total indicado.</p>
              ) : null}
              <button
                type="submit"
                className="ui-button ui-button--primary public-checkout-submit"
                disabled={isSubmitting || (!requestUncertain && acceptingOrders !== true)
                  || acceptedItemsMissing
                  || requiresOrderCheck
                  || (!hasAcceptedCurrentTotal && !requestUncertain && (!directAcceptance || hasCheckoutPriceChanged
                    || !hasValidCurrentPricing || !cart?.isReconciled || !Array.isArray(observedItems)))}
              >
                {isSubmitting ? (
                  <>
                    <LoaderCircle className="public-checkout-spinner" aria-hidden="true" size={19} />
                    Enviando pedido...
                  </>
                ) : (
                  requiresOrderCheck
                    ? 'Pedido pendiente de verificación'
                    : requestUncertain ? 'Reintentar envío seguro' : 'Confirmar pedido'
                )}
              </button>
              </div>
            </form>
          )}
        </div>
      </section>
    </div>
  );
}

export default PublicCheckoutDialog;
