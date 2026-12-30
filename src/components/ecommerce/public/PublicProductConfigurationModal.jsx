import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Minus, Plus, RefreshCw, X } from 'lucide-react';
import { getPublicProductConfiguration } from '../../../services/ecommerce/ecommercePublicService';
import {
  buildEcommerceConfiguredCartLine,
  calculateEcommerceConfiguredPrice,
  findEcommerceVariant,
  getEcommerceVariantAxes,
  isEcommerceVariantValueAvailable,
  reconcileEcommerceVariantAttributes,
  validateEcommerceConfiguration
} from '../../../utils/ecommerceConfiguredProduct';
import {
  getPublicProductStockLabel,
  isPublicProductAvailable
} from '../../../services/ecommerce/ecommercePublicProductRules';
import PublicProductShareButton from './PublicProductShareButton';
import PublicSafeImage from './PublicSafeImage';
import {
  lockPublicDocumentScroll,
  unlockPublicDocumentScroll
} from '../../../utils/publicDocumentScroll';
import './PublicProductConfiguration.css';
import './PublicProductModalDesign.css';

const formatCurrency = (value, currency = 'MXN') => new Intl.NumberFormat('es-MX', {
  style: 'currency',
  currency,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
}).format(Number(value) || 0);

const labelAttribute = (value) => {
  const text = String(value || '').replace(/[_-]+/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Variante';
};

const selectionsFromMap = (selectionMap) => Object.entries(selectionMap)
  .map(([groupId, optionIds]) => ({ groupId, optionIds }))
  .filter((selection) => Array.isArray(selection.optionIds) && selection.optionIds.length > 0);

function PublicProductConfigurationModal({
  isOpen,
  slug,
  product,
  catalogRevision,
  offline,
  initialLine,
  maxItemQuantity,
  returnFocusElement = null,
  canShareProducts = false,
  onClose,
  onAdd
}) {
  const dialogRef = useRef(null);
  const closeButtonRef = useRef(null);
  const firstErrorRef = useRef(null);
  const requestIdRef = useRef(0);
  const onCloseRef = useRef(onClose);
  const [status, setStatus] = useState('idle');
  const [detail, setDetail] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [selectedAttributes, setSelectedAttributes] = useState({});
  const [selectionMap, setSelectionMap] = useState({});
  const [quantity, setQuantity] = useState(1);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const loadConfiguration = useCallback(async () => {
    if (!product?.id || !slug) return;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setStatus('loading');
    setDetail(null);
    setLoadError(null);

    try {
      const result = await getPublicProductConfiguration(slug, {
        productId: product.id,
        catalogRevision,
        configurationVersion: product.configuration?.version,
        offline
      });
      if (requestIdRef.current !== requestId) return;
      setDetail(result);
      setStatus('ready');
    } catch (error) {
      if (requestIdRef.current !== requestId) return;
      setLoadError(error);
      setStatus('error');
    }
  }, [catalogRevision, offline, product, slug]);

  useEffect(() => {
    if (!isOpen) return;
    setSubmitted(false);
    setQuantity(Math.max(1, Math.floor(Number(initialLine?.quantity) || 1)));
    setSelectedAttributes(initialLine?.configurationSnapshot?.variant?.optionValues || {});
    setSelectionMap(
      (initialLine?.selections || []).reduce((result, selection) => ({
        ...result,
        [selection.groupId]: Array.isArray(selection.optionIds) ? selection.optionIds : []
      }), {})
    );
    void loadConfiguration();
    return () => {
      requestIdRef.current += 1;
    };
  }, [initialLine, isOpen, loadConfiguration]);

  useEffect(() => {
    if (!isOpen) return undefined;
    lockPublicDocumentScroll('public-product-configuration');
    closeButtonRef.current?.focus({ preventScroll: true });

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusable = Array.from(dialogRef.current.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
      ));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      unlockPublicDocumentScroll('public-product-configuration');
      window.removeEventListener('keydown', handleKeyDown);
      if (returnFocusElement?.isConnected) returnFocusElement.focus({ preventScroll: true });
    };
  }, [isOpen, returnFocusElement]);

  const axes = useMemo(() => getEcommerceVariantAxes(detail), [detail]);
  const selectedVariant = useMemo(
    () => findEcommerceVariant(detail, selectedAttributes),
    [detail, selectedAttributes]
  );
  const selections = useMemo(() => selectionsFromMap(selectionMap), [selectionMap]);
  const validation = useMemo(() => validateEcommerceConfiguration(detail, {
    variantId: selectedVariant?.id || null,
    selections
  }), [detail, selectedVariant?.id, selections]);
  const pricing = useMemo(() => calculateEcommerceConfiguredPrice(detail, {
    variantId: selectedVariant?.id || null,
    selections
  }), [detail, selectedVariant?.id, selections]);
  const lineTotal = Number((pricing.finalUnitPrice * quantity).toFixed(2));
  const displayedProduct = detail?.product || product;
  const displayedImage = selectedVariant?.imageUrl || displayedProduct?.imageUrl || product?.imageUrl;
  const catalogAvailability = getPublicProductStockLabel(product);
  const displayedAvailability = catalogAvailability || (
    isPublicProductAvailable(product) ? detail?.product?.availability?.message : ''
  );
  const wholesaleTiers = product?.wholesaleEnabled === true && Array.isArray(product.wholesaleTiers)
    ? product.wholesaleTiers
    : [];
  const requiresConfiguration = product?.configuration?.requiresConfiguration === true
    || product?.configuration?.hasVariants === true
    || product?.configuration?.hasOptionGroups === true;
  const hasSelectionCapabilities = axes.length > 0 || (detail?.groups?.length || 0) > 0;
  const selectedVariantAttributes = axes
    .map(({ attribute }) => ({
      label: labelAttribute(attribute),
      value: selectedAttributes[attribute] || ''
    }))
    .filter(({ value }) => value);
  const selectedOptionGroups = (detail?.groups || []).map((group) => ({
    id: group.id,
    name: group.publicName,
    options: (selectionMap[group.id] || [])
      .map((optionId) => group.options.find((option) => option.id === optionId))
      .filter(Boolean)
  })).filter(({ options }) => options.length > 0);
  const variantRequirement = validation.errors.variant
    ? axes.length > 0 && selectedVariantAttributes.length === axes.length && !selectedVariant
      ? 'La combinación seleccionada no está disponible.'
      : validation.errors.variant
    : '';
  const groupRequirements = (detail?.groups || [])
    .filter((group) => validation.errors[group.id])
    .map((group) => `${group.publicName}: ${validation.errors[group.id]}`);
  const selectionRequirement = validation.errors.configuration === 'Selecciona las opciones requeridas.'
    && !variantRequirement
    && groupRequirements.length === 0
    ? validation.errors.configuration
    : '';
  const configurationDataError = validation.errors.configuration
    && validation.errors.configuration !== 'Selecciona las opciones requeridas.'
    ? validation.errors.configuration
    : '';
  const hasUnavailableSelectedOption = (detail?.groups || []).some((group) => {
    const availableOptionIds = new Set(
      group.options.filter((option) => option.isAvailable).map((option) => option.id)
    );
    return (selectionMap[group.id] || []).some((optionId) => !availableOptionIds.has(optionId));
  });
  const hasInvalidSelectionLimit = (detail?.groups || []).some((group) => {
    const selectedCount = (selectionMap[group.id] || []).length;
    return selectedCount > group.maxSelect
      || (group.selectionType === 'single' && selectedCount > 1);
  });
  const hasInvalidPriceSelection = Boolean(
    validation.errors.variant || hasUnavailableSelectedOption || hasInvalidSelectionLimit
  );
  const priceUnavailable = Boolean(configurationDataError || hasInvalidPriceSelection);
  const pendingRequirements = [variantRequirement, ...groupRequirements, selectionRequirement]
    .filter(Boolean);

  useEffect(() => {
    if (submitted && !validation.valid) firstErrorRef.current?.focus();
  }, [submitted, validation.valid]);

  if (!isOpen) return null;

  const chooseAttribute = (attribute, value) => {
    setSelectedAttributes((current) => reconcileEcommerceVariantAttributes(
      detail,
      { ...current, [attribute]: value },
      attribute
    ));
    setSubmitted(false);
  };

  const chooseOption = (group, optionId, checked) => {
    setSelectionMap((current) => {
      const selected = Array.isArray(current[group.id]) ? current[group.id] : [];
      if (group.selectionType === 'single') {
        return { ...current, [group.id]: optionId ? [optionId] : [] };
      }
      const next = checked
        ? Array.from(new Set([...selected, optionId]))
        : selected.filter((id) => id !== optionId);
      return { ...current, [group.id]: next.slice(0, group.maxSelect) };
    });
    setSubmitted(false);
  };

  const submit = () => {
    setSubmitted(true);
    if (
      status !== 'ready'
      || !detail
      || !validation.valid
      || detail.product.isAvailable !== true
      || !isPublicProductAvailable(product)
    ) return;
    const configuredLine = buildEcommerceConfiguredCartLine(detail, {
      variantId: selectedVariant?.id || null,
      selections,
      quantity,
      maxItemQuantity
    });
    if (!configuredLine.success) return;
    const added = onAdd(configuredLine, {
      replaceLineKey: initialLine?.lineKey || null
    });
    if (added !== false) onClose();
  };

  return (
    <div className="public-product-config-modal">
      <button
        type="button"
        className="public-product-config-modal__backdrop"
        aria-label="Cerrar configuración"
        onClick={onClose}
      />
      <section
        ref={dialogRef}
        className="public-product-config"
        role="dialog"
        aria-modal="true"
        aria-labelledby="public-product-config-title"
      >
        <header className="public-product-config__header">
          <div>
            <p className="public-store-section-kicker">
              {initialLine ? 'Editar producto' : 'Configura tu producto'}
            </p>
            <h2 id="public-product-config-title">{product?.name || 'Producto'}</h2>
          </div>
          <div className="public-product-modal__actions">
          <PublicProductShareButton product={product} slug={slug} enabled={canShareProducts} />
          <button
            ref={closeButtonRef}
            type="button"
            className="public-icon-button"
            onClick={onClose}
            aria-label="Cerrar configuración"
          >
            <X aria-hidden="true" size={22} />
          </button>
          </div>
        </header>

        <div className="public-product-config__body">
          <div className="public-product-config__hero">
            <PublicSafeImage
              src={displayedImage}
              alt={displayedProduct?.name || product?.name || 'Producto'}
              fallbackLabel={`${displayedProduct?.name || product?.name || 'Producto'} sin imagen`}
              className="public-product-config__image"
            />
            <div>
              {product?.categoryName ? <p className="public-product-config__category">{product.categoryName}</p> : null}
              <strong>
                {detail?.product?.requiresConfiguration ?? requiresConfiguration ? 'Desde ' : ''}
                {formatCurrency(detail?.product?.basePrice ?? product?.price, detail?.product?.currency || product?.currency)}
              </strong>
              {displayedAvailability ? <span>{displayedAvailability}</span> : null}
              {displayedProduct?.description ? <p className="public-product-config__description">{displayedProduct.description}</p> : null}
              {wholesaleTiers.map((tier) => (
                <small key={tier.sourceTierRef || tier.minQuantity}>
                  Compra {tier.minQuantity} o más: {formatCurrency(tier.unitPrice, product.currency)} c/u
                </small>
              ))}
            </div>
          </div>

          {(!isPublicProductAvailable(product) || detail?.product?.isAvailable === false) ? (
            <div className="public-product-config__error" role="status">
              Este producto no puede comprarse por el momento.
            </div>
          ) : null}

          {status === 'loading' ? (
            <div className="public-product-config__state" role="status">
              <span className="public-product-config__spinner" aria-hidden="true" />
              <h3>Cargando opciones…</h3>
              <p>Estamos consultando la configuración vigente.</p>
            </div>
          ) : null}

          {status === 'error' ? (
            <div className="public-product-config__state" role="alert">
              <AlertCircle aria-hidden="true" size={34} />
              <h3>No se pudo cargar la configuración</h3>
              <p>{loadError?.code ? loadError.message : 'Revisa tu conexión e intenta nuevamente.'}</p>
              <button type="button" className="ui-button ui-button--secondary" onClick={loadConfiguration}>
                <RefreshCw aria-hidden="true" size={17} />
                Reintentar
              </button>
            </div>
          ) : null}

          {status === 'ready' && detail ? (
            <>
              {offline ? (
                <div className="public-product-config__notice" role="status">
                  Estás viendo una configuración guardada. El pedido se validará al recuperar la conexión.
                </div>
              ) : null}

              {axes.map(({ attribute, values }, axisIndex) => (
                <fieldset
                  key={attribute}
                  className="public-product-config__group"
                  aria-describedby={submitted && validation.errors.variant ? 'public-config-variant-error' : undefined}
                  aria-invalid={submitted && Boolean(validation.errors.variant)}
                >
                  <legend>{labelAttribute(attribute)}</legend>
                  <p>Selecciona una opción.</p>
                  <div className="public-product-config__chips">
                    {values.map((value) => {
                      const available = isEcommerceVariantValueAvailable(
                        detail,
                        selectedAttributes,
                        attribute,
                        value
                      );
                      const selected = selectedAttributes[attribute] === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          className={`public-product-config__chip${selected ? ' is-selected' : ''}`}
                          disabled={!available}
                          onClick={() => chooseAttribute(attribute, value)}
                          aria-pressed={selected}
                          autoFocus={axisIndex === 0 && status === 'ready'}
                        >
                          {value}
                          {!available ? <small>No disponible</small> : null}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
              ))}

              {submitted && validation.errors.variant ? (
                <p
                  id="public-config-variant-error"
                  ref={firstErrorRef}
                  className="public-product-config__error"
                  role="alert"
                  tabIndex="-1"
                >
                  {validation.errors.variant}
                </p>
              ) : null}

              {detail.groups.map((group) => {
                const selectedIds = selectionMap[group.id] || [];
                const groupError = submitted ? validation.errors[group.id] : '';
                return (
                  <fieldset
                    key={group.id}
                    className="public-product-config__group"
                    aria-describedby={groupError ? `public-config-group-${group.id}` : undefined}
                    aria-invalid={Boolean(groupError)}
                  >
                    <legend>
                      {group.publicName}
                      {group.required ? <span>Obligatorio</span> : <span>Opcional</span>}
                    </legend>
                    <p>
                      {group.minSelect > 0 ? `Selecciona al menos ${group.minSelect}. ` : ''}
                      {group.maxSelect > 1 ? `Puedes elegir hasta ${group.maxSelect}.` : 'Selecciona una opción.'}
                    </p>

                    <div className="public-product-config__options">
                      {group.selectionType === 'single' && !group.required && group.minSelect === 0 ? (
                        <label className="public-product-config__option">
                          <input
                            type="radio"
                            name={`group-${group.id}`}
                            checked={selectedIds.length === 0}
                            onChange={() => chooseOption(group, '', false)}
                          />
                          <span>Sin opción</span>
                        </label>
                      ) : null}

                      {group.options.map((option) => {
                        const selected = selectedIds.includes(option.id);
                        const atMaximum = group.selectionType === 'multiple'
                          && selectedIds.length >= group.maxSelect
                          && !selected;
                        const inputType = group.selectionType === 'single' ? 'radio' : 'checkbox';
                        return (
                          <label
                            key={option.id}
                            className={`public-product-config__option${!option.isAvailable ? ' is-unavailable' : ''}`}
                          >
                            <input
                              type={inputType}
                              name={`group-${group.id}`}
                              checked={selected}
                              disabled={!option.isAvailable || atMaximum}
                              onChange={(event) => chooseOption(
                                group,
                                option.id,
                                event.target.checked
                              )}
                            />
                            <span>
                              <strong>{option.publicName}</strong>
                              {!option.isAvailable ? <small>No disponible</small> : null}
                            </span>
                            {option.priceDelta > 0 ? (
                              <b>+{formatCurrency(option.priceDelta, detail.product.currency)}</b>
                            ) : null}
                          </label>
                        );
                      })}
                    </div>

                    {groupError ? (
                      <p
                        id={`public-config-group-${group.id}`}
                        className="public-product-config__error"
                        role="alert"
                      >
                        {groupError}
                      </p>
                    ) : null}
                  </fieldset>
                );
              })}

              {!priceUnavailable ? (
                <section className="public-product-config__pricing" aria-label="Resumen de precio">
                  <div><span>Precio base</span><strong>{formatCurrency(pricing.baseUnitPrice, detail.product.currency)}</strong></div>
                  {pricing.variantAdjustment !== 0 ? (
                    <div><span>Ajuste de variante</span><strong>{formatCurrency(pricing.variantAdjustment, detail.product.currency)}</strong></div>
                  ) : null}
                  {pricing.optionsAdjustment > 0 ? (
                    <div><span>Extras</span><strong>{formatCurrency(pricing.optionsAdjustment, detail.product.currency)}</strong></div>
                  ) : null}
                  <div className="is-total"><span>Precio unitario</span><strong>{formatCurrency(pricing.finalUnitPrice, detail.product.currency)}</strong></div>
                </section>
              ) : null}

              <section className="public-product-config__quantity" aria-label="Cantidad">
                <div>
                  <strong>Cantidad</strong>
                  <span>Máximo {Math.max(1, Number(maxItemQuantity) || 99)}</span>
                </div>
                <div className="public-quantity-control">
                  <button
                    type="button"
                    onClick={() => setQuantity((current) => Math.max(1, current - 1))}
                    disabled={quantity <= 1}
                    aria-label={`Disminuir cantidad de ${detail.product.name}`}
                  >
                    <Minus aria-hidden="true" size={17} />
                  </button>
                  <input
                    type="number"
                    min="1"
                    max={Math.max(1, Number(maxItemQuantity) || 99)}
                    value={quantity}
                    onChange={(event) => {
                      const next = Math.floor(Number(event.target.value));
                      if (Number.isFinite(next)) {
                        setQuantity(Math.max(1, Math.min(Number(maxItemQuantity) || 99, next)));
                      }
                    }}
                    aria-label={`Cantidad de ${detail.product.name}`}
                  />
                  <button
                    type="button"
                    onClick={() => setQuantity((current) => Math.min(Number(maxItemQuantity) || 99, current + 1))}
                    disabled={quantity >= (Number(maxItemQuantity) || 99)}
                    aria-label={`Aumentar cantidad de ${detail.product.name}`}
                  >
                    <Plus aria-hidden="true" size={17} />
                  </button>
                </div>
              </section>

              {hasSelectionCapabilities ? (
                <section className="public-product-config__summary" aria-label="Resumen de selección">
                  <h3>Tu selección</h3>
                  {configurationDataError ? (
                    <p ref={firstErrorRef} className="public-product-config__summary-error" role="alert" tabIndex="-1">
                      {configurationDataError}
                    </p>
                  ) : (
                    <>
                      {selectedVariantAttributes.length > 0 || selectedOptionGroups.length > 0 ? (
                        <dl className="public-product-config__summary-items">
                          {selectedVariantAttributes.map(({ label, value }) => (
                            <div key={label}>
                              <dt>{label}</dt>
                              <dd>{value}</dd>
                            </div>
                          ))}
                          {selectedOptionGroups.map((group) => (
                            <div key={group.id}>
                              <dt>{group.name}</dt>
                              <dd>{group.options.map((option) => option.publicName).join(', ')}</dd>
                            </div>
                          ))}
                        </dl>
                      ) : null}

                      {pendingRequirements.length > 0 ? (
                        <div className="public-product-config__summary-pending">
                          <strong>Por completar</strong>
                          <ul>
                            {pendingRequirements.map((requirement) => (
                              <li key={requirement}>{requirement}</li>
                            ))}
                          </ul>
                        </div>
                      ) : null}

                      <div className="public-product-config__summary-totals">
                        <div><span>Cantidad</span><strong>{quantity}</strong></div>
                        <div className="is-total">
                          <span>
                            {priceUnavailable
                              ? 'Precio pendiente'
                              : validation.valid ? 'Total' : 'Importe parcial'}
                          </span>
                          <strong>
                            {priceUnavailable ? '—' : formatCurrency(lineTotal, detail.product.currency)}
                          </strong>
                        </div>
                      </div>
                    </>
                  )}
                </section>
              ) : null}
            </>
          ) : null}
        </div>

        <footer className="public-product-config__footer">
          <div>
            <span>
              {configurationDataError
                ? 'Precio no disponible'
                : priceUnavailable ? 'Precio pendiente' : validation.valid ? 'Total' : 'Importe parcial'}
            </span>
            <strong>
              {status === 'ready' && detail && !priceUnavailable
                ? formatCurrency(lineTotal, detail.product.currency || product?.currency)
                : '—'}
            </strong>
          </div>
          <button
            type="button"
            className="ui-button ui-button--primary"
            disabled={status !== 'ready' || detail?.product?.isAvailable !== true || !isPublicProductAvailable(product)}
            onClick={submit}
          >
            {initialLine ? 'Guardar cambios' : 'Añadir al carrito'}
          </button>
        </footer>
      </section>
    </div>
  );
}

export default PublicProductConfigurationModal;
