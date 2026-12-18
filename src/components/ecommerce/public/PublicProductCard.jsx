import { Plus } from 'lucide-react';
import PublicSafeImage from './PublicSafeImage';

const formatCurrency = (value, currency = 'MXN') => new Intl.NumberFormat('es-MX', {
  style: 'currency',
  currency
}).format(Number(value) || 0);

/**
 * Displays a product summary and reports the primary action to its catalog.
 * The catalog owns whether that action adds the product or opens configuration.
 */
export default function PublicProductCard({
  product,
  isConfigurable,
  isAvailable,
  stockLabel,
  onPrimaryAction,
  onOpenProduct
}) {
  const isUnavailableStockLabel = stockLabel === 'Agotado' || stockLabel === 'No disponible';
  const buttonLabel = isConfigurable ? 'Seleccionar opciones' : 'Agregar';

  const labels = [
    product.wholesaleEnabled && product.wholesaleTiers?.length > 0 ? 'Mayoreo' : null,
    product.configuration?.hasVariants === true ? 'Variantes' : null,
    product.configuration?.hasOptionGroups === true ? 'Opciones' : null
  ].filter(Boolean);

  return (
    <article className="public-product-card ui-card">
      <div className="public-product-card__media">
      <button
        type="button"
        className="public-product-card__detail-trigger public-product-card__image-trigger"
        onClick={(event) => onOpenProduct(product, event)}
        aria-label={`Ver detalle de ${product.name}`}
      >
        <PublicSafeImage
          src={product.imageUrl}
          alt=""
          fallbackLabel={`${product.name} sin imagen`}
          className="public-product-card__image"
        />
      </button>
      {labels.length > 0 && (
        <div className="public-product-card__labels">
          {labels.map((label) => <span key={label}>{label}</span>)}
        </div>
      )}
      </div>
      <div className="public-product-card__body">
        <div className="public-product-card__copy">
          <h3>
            <button
              type="button"
              className="public-product-card__detail-trigger public-product-card__name-trigger"
              onClick={(event) => onOpenProduct(product, event)}
            >
              {product.name}
            </button>
          </h3>
        </div>
        <div className="public-product-card__footer">
          <div>
            <strong>
              {isConfigurable ? 'Desde ' : ''}
              {formatCurrency(product.price, product.currency)}
            </strong>
            {stockLabel ? (
              <span className={`public-product-card__stock${isUnavailableStockLabel ? ' is-unavailable' : ''}`}>
                {stockLabel}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="ui-button ui-button--primary public-product-card__add"
            disabled={!isAvailable}
            onClick={(event) => onPrimaryAction(product, event)}
            aria-label={isAvailable ? `${buttonLabel} ${product.name}` : `${product.name} no disponible`}
          >
            <Plus aria-hidden="true" size={18} />
            {isAvailable ? 'Agregar' : 'No disponible'}
          </button>
        </div>
      </div>
    </article>
  );
}
