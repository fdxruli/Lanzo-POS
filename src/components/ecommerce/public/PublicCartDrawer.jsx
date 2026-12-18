import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Minus, Pencil, Plus, ShoppingCart, Trash2, X } from 'lucide-react';
import {
  lockPublicDocumentScroll,
  unlockPublicDocumentScroll
} from '../../../utils/publicDocumentScroll';
import './PublicProductConfiguration.css';

const formatCurrency = (value, currency = 'MXN') => new Intl.NumberFormat('es-MX', {
  style: 'currency',
  currency,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
}).format(Number(value) || 0);

export function PublicMobileCartBar({ totalUnits, subtotal, currency, onOpen }) {
  if (totalUnits <= 0) return null;
  return (
    <button
      type="button"
      className="public-cart-bar"
      onClick={onOpen}
      aria-label={`Ver carrito, ${totalUnits} unidades, subtotal ${formatCurrency(subtotal, currency)}`}
    >
      <span className="public-cart-bar__count" aria-hidden="true">
        <ShoppingCart size={22} />
        <span key={totalUnits} className="public-cart-bar__badge">{totalUnits}</span>
      </span>
      <span className="public-cart-bar__summary">
        <span>Subtotal</span>
        <strong>{formatCurrency(subtotal, currency)}</strong>
      </span>
      <span className="public-cart-bar__action">
        Ver carrito <ChevronRight aria-hidden="true" size={18} />
      </span>
    </button>
  );
}

const ConfigurationSummary = ({ line }) => {
  if (!line) return null;
  return (
    <div className="public-cart-item__configuration">
      {line.configurationStale ? (
        <p role="alert">
          <strong>Opciones desactualizadas.</strong> Vuelve a seleccionarlas.
        </p>
      ) : null}
      {line.display?.variantName ? (
        <p><strong>Variante:</strong> {line.display.variantName}</p>
      ) : null}
      {(line.display?.groups || []).map((group) => (
        group.options?.length ? (
          <p key={group.name}>
            <strong>{group.name}:</strong> {group.options.join(', ')}
          </p>
        ) : null
      ))}
    </div>
  );
};

function PublicCartDrawer({
  isOpen,
  onClose,
  items,
  totalUnits,
  subtotal,
  currency,
  minOrderTotal,
  minimumRemaining,
  minimumReached,
  isReconciled,
  connectionOnline = true,
  offlineCatalog = false,
  catalogReadyForCheckout = true,
  hasStaleConfigurations,
  orderingEnabled,
  availability,
  orderInboxEnabled,
  pickupEnabled,
  deliveryEnabled,
  isCheckoutLoading,
  onIncrement,
  onDecrement,
  onSetQuantity,
  onRemove,
  onClear,
  onCheckout
}) {
  const closeButtonRef = useRef(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const offline = !connectionOnline || offlineCatalog;
  useEffect(() => { if (!isOpen) setConfirmClear(false); }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return undefined;
    lockPublicDocumentScroll('public-cart');
    closeButtonRef.current?.focus();
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      unlockPublicDocumentScroll('public-cart');
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const minimum = Math.max(0, Number(minOrderTotal) || 0);
  const progress = minimum > 0
    ? Math.min(100, Math.max(0, (Number(subtotal) / minimum) * 100))
    : 100;
  const hasFulfillmentMethod = pickupEnabled === true || deliveryEnabled === true;
  const checkoutDisabled = items.length === 0
    || offline
    || !catalogReadyForCheckout
    || !isReconciled
    || hasStaleConfigurations
    || isCheckoutLoading
    || !minimumReached
    || orderingEnabled !== true
    || orderInboxEnabled !== true
    || !hasFulfillmentMethod;

  let checkoutNotice = 'Tus productos y el total se confirmarán nuevamente al enviar.';
  if (offline) {
    checkoutNotice = 'Tu carrito se conserva. Conéctate a Internet para continuar.';
  } else if (hasStaleConfigurations) {
    checkoutNotice = 'Actualiza las opciones desactualizadas antes de continuar.';
  } else if (!catalogReadyForCheckout || !isReconciled || isCheckoutLoading) {
    checkoutNotice = 'Actualizando carrito...';
  } else if (orderingEnabled !== true || orderInboxEnabled !== true) {
    checkoutNotice = availability?.detail || 'Este negocio no está recibiendo pedidos por ahora.';
  } else if (!hasFulfillmentMethod) {
    checkoutNotice = 'Este negocio no tiene una modalidad de entrega disponible.';
  } else if (!minimumReached) {
    checkoutNotice = `Faltan ${formatCurrency(minimumRemaining, currency)} para realizar el pedido`;
  }

  const status = offline ? 'offline' : hasStaleConfigurations ? 'pending' : !catalogReadyForCheckout || !isReconciled || isCheckoutLoading ? 'pending' : orderingEnabled !== true || orderInboxEnabled !== true || !hasFulfillmentMethod ? 'closed' : 'online';
  const statusLabel = offline ? 'Sin conexión a Internet' : hasStaleConfigurations ? 'Revisa tus opciones' : status === 'pending' ? 'Verificando carrito…' : status === 'closed' ? 'Pedidos no disponibles' : 'Conectado · Pedidos disponibles';

  const editLine = (line) => {
    if (!line?.lineKey) return;
    onClose();
    window.dispatchEvent(new CustomEvent('lanzo:ecommerce:edit-configured-line', { detail: line }));
  };

  return (
    <div className="public-cart-modal">
      <button
        type="button"
        className="public-cart-modal__backdrop"
        onClick={onClose}
        aria-label="Cerrar carrito"
      />
      <aside
        className="public-cart-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="public-cart-title"
      >
        <div className="public-cart-drawer__header">
          <div>
            <h2 id="public-cart-title">Tu carrito</h2>
            <p className={`public-cart-status public-cart-status--${status}`} role="status">{statusLabel}</p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="public-icon-button"
            onClick={onClose}
            aria-label="Cerrar carrito"
          >
            <X aria-hidden="true" size={22} />
          </button>
        </div>

        <div className="public-cart-drawer__body">
          {items.length === 0 ? (
            <div className="public-cart-empty" role="status">
              <ShoppingCart aria-hidden="true" size={36} />
              <h3>Tu carrito está vacío</h3>
              <p>Agrega productos del catálogo para ver el subtotal.</p>
            </div>
          ) : (
            <ul className="public-cart-items" aria-label="Productos en el carrito">
              {items.map(({
                product,
                quantity,
                maxQuantity,
                lineTotal,
                appliedUnitPrice,
                pricingMode,
                wholesaleMinQuantity
              }) => {
                const configuredLine = product.configurationLine || null;
                return (
                  <li key={product.id} className="public-cart-item">
                    <div className="public-cart-item__image" aria-hidden="true">
                      {product.imageUrl ? <img src={product.imageUrl} alt="" loading="lazy" onError={(event) => { event.currentTarget.hidden = true; }} /> : null}
                      <ShoppingCart size={24} />
                    </div>
                    <div className="public-cart-item__top">
                      <div>
                        <h3>{product.name}</h3>
                        <ConfigurationSummary line={configuredLine} />
                        <p>
                          {formatCurrency(appliedUnitPrice ?? product.price, product.currency)} cada uno
                          {pricingMode === 'wholesale'
                            ? ` · Mayoreo desde ${wholesaleMinQuantity} piezas`
                            : ''}
                        </p>
                        {configuredLine ? (
                          <button
                            type="button"
                            className="public-cart-item__edit"
                            onClick={() => editLine(configuredLine)}
                          >
                            <Pencil aria-hidden="true" size={15} />
                            {configuredLine.configurationStale ? 'Actualizar opciones' : configuredLine.display?.variantName && !configuredLine.display?.groups?.length ? 'Editar variante' : 'Editar opciones'}
                          </button>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className="public-icon-button public-icon-button--danger"
                        onClick={() => onRemove(product.id)}
                        aria-label={`Eliminar ${product.name}`}
                      >
                        <Trash2 aria-hidden="true" size={18} />
                      </button>
                    </div>
                    <div className="public-cart-item__bottom">
                      <div className="public-quantity-control" aria-label={`Cantidad de ${product.name}`}>
                        <button
                          type="button"
                          onClick={() => onDecrement(product.id)}
                          aria-label={`Disminuir cantidad de ${product.name}`}
                        >
                          <Minus aria-hidden="true" size={16} />
                        </button>
                        <input
                          type="number"
                          inputMode="numeric"
                          min="1"
                          max={maxQuantity}
                          step="1"
                          value={quantity}
                          onChange={(event) => {
                            const nextValue = event.target.value;
                            if (nextValue !== '') onSetQuantity(product.id, nextValue);
                          }}
                          aria-label={`Cantidad de ${product.name}`}
                        />
                        <button
                          type="button"
                          onClick={() => onIncrement(product.id)}
                          disabled={quantity >= maxQuantity}
                          aria-label={`Aumentar cantidad de ${product.name}`}
                        >
                          <Plus aria-hidden="true" size={16} />
                        </button>
                      </div>
                      <strong>{formatCurrency(lineTotal, product.currency)}</strong>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="public-cart-drawer__footer">
          {items.length > 0 ? (
            <div className="public-cart-clear-actions">
              {confirmClear ? <div className="public-cart-clear-confirm"><p>¿Vaciar todos los productos?</p><div className="public-cart-clear-confirm__buttons"><button type="button" onClick={() => setConfirmClear(false)}>Cancelar</button><button type="button" className="public-cart-clear-confirm__danger" onClick={() => { onClear(); setConfirmClear(false); onClose(); }}>Vaciar</button></div></div> : <button type="button" className="public-cart-clear" onClick={() => setConfirmClear(true)} aria-expanded={confirmClear}><Trash2 size={15} aria-hidden="true" /> Vaciar carrito</button>}
            </div>
          ) : null}
          <h3 className="public-cart-summary-title">Resumen del pedido</h3>
          <p className="public-cart-units">{totalUnits} artículos</p>
          <div className="public-cart-summary">
            <span>Subtotal</span>
            <strong>{formatCurrency(subtotal, currency)}</strong>
          </div>
          {minimum > 0 ? (
            <div className="public-cart-minimum" aria-live="polite">
              <div className="public-cart-minimum__track" aria-hidden="true">
                <span style={{ width: `${progress}%` }} />
              </div>
              <p>
                {minimumReached
                  ? 'Alcanzaste el pedido mínimo.'
                  : `Te faltan ${formatCurrency(minimumRemaining, currency)} para el pedido mínimo.`}
              </p>
            </div>
          ) : null}
          <button
            type="button"
            className="ui-button ui-button--primary public-cart-checkout"
            disabled={checkoutDisabled}
            onClick={onCheckout}
          >
            {offline ? 'Esperando conexión' : status === 'pending' ? 'Verificando productos…' : status === 'closed' ? 'Pedidos no disponibles' : 'Continuar pedido'}
          </button>
          <p className="public-cart-coming-soon" aria-live="polite">{checkoutNotice}</p>
        </div>
      </aside>
    </div>
  );
}

export default PublicCartDrawer;
