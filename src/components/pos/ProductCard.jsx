import { memo, useCallback, useMemo } from 'react';
import {
  Pill,
  SlidersHorizontal,
  Layers,
  Ban,
  CalendarDays,
  AlertTriangle,
  Circle,
  Infinity as InfinityIcon,
  Scale,
} from 'lucide-react';
import LazyImage from '../common/LazyImage';
import { LogoMark } from '../common/Logo';
import { getProductAlerts } from '../../services/utils';
import { getPosStockState } from '../../services/inventoryStock';
import {
  isStrictExpiryBatchManagedProduct,
  resolveStrictExpiryPresentation,
  STRICT_EXPIRY_NO_CURRENT_BATCH_LABEL
} from '../../services/products/strictExpirySaleGuards';
import { resolveProductSaleUnitLabel } from '../../utils/productUnitConfiguration';
import { getPharmacyProductSearchSummary } from '../../services/pharmacy/pharmacyProductSearch';
import {
  formatCompositionConcentration,
  getCompositionRows,
  normalizeActiveIngredientEquivalenceKey
} from '../../services/pharmacy/pharmacyComposition';
import './ProductCardStrictExpiry.css';

/**
 * ProductCard - Componente de presentación puro para items del menú POS.
 *
 * ARQUITECTURA:
 * - Memoizado con React.memo para evitar re-renders durante scroll infinito
 * - Layout estructurado en 4 Zonas Semánticas estrictas con Flexbox
 * - Iconografía SVG (lucide-react) con importaciones nombradas para tree-shaking
 * - Fábrica de badges aislada de rubros: evalúa solo los features activos,
 *   ignorando campos residuales de datos sucios en el objeto product
 * - Jerarquía de alertas estrictamente mutuamente excluyente en Zona 4
 *
 * ZONAS:
 * 1. ZONA_IMAGEN  : Contenedor con altura fija, overlay de degradado para legibilidad
 * 2. ZONA_BADGES  : Flex container SVG-based (position absolute sobre imagen)
 * 3. ZONA_CONTENIDO: Título truncado a 2 líneas + precio con unidades
 * 4. ZONA_FOOTER  : Estado de stock — una sola alerta a la vez (prioridad cascada)
 */

// ─────────────────────────────────────────────────────────────────────────────
// FÁBRICA DE BADGES (Zona 2)
// Evalúa exclusivamente las features activas del negocio.
// Nunca lee campos de rubros ajenos aunque el producto los traiga.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Diccionario de descriptores de badge.
 * Cada entrada: { key, Icon, className, title, ariaLabel, condition(features, product) }
 */
const BADGE_DEFINITIONS = [
  {
    key: 'rx',
    Icon: Pill,
    className: 'product-badge product-badge--rx',
    label: 'Receta',
    title: 'Requiere Receta Médica',
    ariaLabel: 'Este producto requiere receta médica',
    /**
     * Rubro Farmacia: solo se activa si hasLabFields está habilitado.
     * Ignora completamente el array modifiers aunque el producto lo traiga.
     */
    condition: (features, product) =>
      features?.hasLabFields === true &&
      (product?.requiresPrescription === true ||
        (product?.prescriptionType && product.prescriptionType !== 'otc')),
  },
  {
    key: 'mod',
    Icon: SlidersHorizontal,
    className: 'product-badge product-badge--modifier',
    label: 'Extras',
    title: 'Tiene Extras / Modificadores',
    ariaLabel: 'Este producto tiene opciones de personalización',
    /**
     * Solo se evalúa si hasModifiers está activo.
     * Si el rubro es Farmacia (hasLabFields) los modifiers se ignoran.
     */
    condition: (features, product) =>
      features?.hasModifiers === true &&
      features?.hasLabFields !== true &&
      Array.isArray(product?.modifiers) &&
      product.modifiers.length > 0,
  },
  {
    key: 'var',
    Icon: Layers,
    className: 'product-badge product-badge--variant',
    label: 'Variantes',
    title: 'Tiene Variantes',
    ariaLabel: 'Este producto se vende en variantes',
    /**
     * Solo se evalúa si hasVariants está activo.
     * Si el rubro no maneja caducidad (hasExpiry falso) se ignoran
     * esos campos aunque batchManagement los tenga.
     */
    condition: (features, product, context) =>
      features?.hasVariants === true &&
      product?.batchManagement?.enabled === true &&
      context?.hasAvailableVariants === true,
  },
];

const STOCK_FORMATTER = new Intl.NumberFormat('es-MX', {
  maximumFractionDigits: 2,
});
const EXPIRY_DATE_FORMATTER = new Intl.DateTimeFormat('es-MX', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

const formatStock = (value) => STOCK_FORMATTER.format(Number(value) || 0);

const normalizeDisplayName = (value) => normalizeActiveIngredientEquivalenceKey(value)
  .replace(/[\p{P}\p{S}]+/gu, ' ')
  .replace(/\s+/gu, ' ')
  .trim();

const getPharmacyCompositionLabel = (product, summary) => {
  const compositionRows = getCompositionRows(product);
  if (compositionRows.length) {
    const sameAsProductName = compositionRows.length === 1
      && normalizeDisplayName(product?.name) === normalizeDisplayName(compositionRows[0].name);
    return compositionRows.map((row) => {
      const concentration = formatCompositionConcentration({ version: 1, activeIngredients: [row] });
      if (!concentration) return `${row.name} · concentración incompleta`;
      return sameAsProductName ? concentration : `${row.name} ${concentration}`;
    }).join(' + ');
  }

  const activeSubstance = String(summary.activeSubstance || '').trim();
  const showActiveSubstance = activeSubstance
    && normalizeDisplayName(product?.name) !== normalizeDisplayName(activeSubstance);
  return [showActiveSubstance ? activeSubstance : '', summary.concentration].filter(Boolean).join(' ');
};

const formatExpiryDate = (value) => {
  if (!value) return null;
  const [year, month, day] = String(value).slice(0, 10).split('-').map(Number);
  if (!year || !month || !day) return null;

  return EXPIRY_DATE_FORMATTER
    .format(new Date(Date.UTC(year, month - 1, day)))
    .replace('.', '');
};

/**
 * buildBadgeDescriptors — ejecuta la fábrica y devuelve solo los badges
 * cuya condición se cumple para las features activas del negocio.
 * La lógica vive aquí, lejos del JSX.
 *
 * @param {object} features - Config activa del negocio
 * @param {object} product  - Datos del producto (puede tener campos sucios)
 * @param {boolean} suppress - Si true (producto agotado), no muestra ningún badge
 * @returns {Array<{key, Icon, className, title, ariaLabel}>}
 */
function buildBadgeDescriptors(features, product, suppress, context = {}) {
  if (suppress) return [];
  return BADGE_DEFINITIONS.filter(({ condition }) => condition(features, product, context));
}

// ─────────────────────────────────────────────────────────────────────────────
// JERARQUÍA DE ESTADOS DEL FOOTER (Zona 4)
// Evaluación mutuamente excluyente en orden de prioridad absoluta.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * resolveFooterState — devuelve el descriptor de estado del footer
 * siguiendo la jerarquía estricta: agotado → caducidad → stock bajo → normal.
 * Nunca mezcla estados.
 *
 * @param {object} params
 * @returns {{ type: string, Icon: Component, label: string, iconAriaLabel: string }}
 */
function resolveFooterState({
  isOutOfStock,
  stockKind,
  committedStock,
  strictExpiryBlocked,
  strictExpiryManaged,
  strictExpiryStatus,
  businessTimeZone,
  physicalStock,
  arithmeticAvailableStock,
  isNearingExpiry,
  isLowStock,
  isTracking,
  availableStock,
  unit,
  expiryDate,
}) {
  const stockDetail = `Físicas ${physicalStock === null || physicalStock === undefined ? 'sin dato' : formatStock(physicalStock)} · comprometidas ${committedStock === null || committedStock === undefined ? 'sin dato' : formatStock(committedStock)} · disponibilidad aritmética ${arithmeticAvailableStock === null || arithmeticAvailableStock === undefined ? 'sin dato' : formatStock(arithmeticAvailableStock)}`;
  if (strictExpiryManaged) {
    const presentation = resolveStrictExpiryPresentation({
      guard: strictExpiryStatus,
      batchRecordCount: strictExpiryStatus?.batchRecordCount,
      verificationPending: strictExpiryStatus?.verificationPending,
      isLowStock,
      businessTimeZone
    });
    const warnings = [presentation.nearExpiryLabel, presentation.lowStockLabel].filter(Boolean);
    const hasCurrent = !presentation.verificationPending && !presentation.blocked;
    const type = presentation.verificationPending
      ? 'inventory-verification'
      : presentation.blocked
        ? 'strict-expiry-blocked'
        : presentation.hasExpired
          ? 'strict-expiry-current'
          : presentation.nearExpiryLabel
            ? 'nearing-expiry'
            : presentation.lowStockLabel
              ? 'low-stock'
              : 'neutral';
    return {
      type,
      Icon: presentation.verificationPending || presentation.lowStockLabel
        ? AlertTriangle
        : presentation.blocked
          ? Ban
          : presentation.hasExpired || presentation.nearExpiryLabel
            ? CalendarDays
            : Circle,
      label: presentation.statusLabel,
      detail: [stockDetail, ...warnings].join(' · '),
      iconAriaLabel: presentation.verificationPending
        ? 'Existencias pendientes de verificación'
        : presentation.blocked
          ? presentation.noBatchRecords
            ? 'Sin lotes registrados; existencia por verificar'
            : 'Producto sin lote vigente disponible'
          : presentation.hasExpired
            ? 'Existencias vigentes y vencidas diferenciadas'
            : hasCurrent
              ? 'Existencias vigentes disponibles para venta'
              : 'Estado de existencias del producto'
    };
  }

  if (stockKind === 'unknown') {
    return { type: 'out-of-stock', Icon: AlertTriangle, label: 'Inventario por verificar', iconAriaLabel: 'Inventario no verificable' };
  }

  if (stockKind === 'committed') {
    return {
      type: 'out-of-stock', Icon: Ban,
      label: `0 disponibles · ${formatStock(committedStock)} comprometidas`,
      iconAriaLabel: 'Existencias comprometidas en reservas u otras operaciones'
    };
  }

  // 1. AGOTADO — mata cualquier otra evaluación
  if (isOutOfStock) {
    return {
      type: 'out-of-stock',
      Icon: Ban,
      label: 'AGOTADO',
      iconAriaLabel: 'Producto agotado',
    };
  }

  // 2. STRICT SIN LOTE VIGENTE — hay stock físico, pero no vendible.
  if (strictExpiryBlocked) {
    return {
      type: 'strict-expiry-blocked',
      Icon: Ban,
      label: STRICT_EXPIRY_NO_CURRENT_BATCH_LABEL,
      iconAriaLabel: 'Producto sin lote vigente disponible',
    };
  }

  // 3. CADUCIDAD PRÓXIMA — prioridad crítica sobre stock bajo
  if (isNearingExpiry) {
    return {
      type: 'nearing-expiry',
      Icon: CalendarDays,
      label: expiryDate ? `Caduca ${expiryDate}` : 'Caduca pronto',
      iconAriaLabel: 'Caducidad próxima',
    };
  }

  // 4. STOCK BAJO
  if (isLowStock) {
    return {
      type: 'low-stock',
      Icon: AlertTriangle,
      label: `Stock bajo · ${formatStock(availableStock)}${unit}`,
      iconAriaLabel: 'Stock bajo',
    };
  }

  if (!isTracking) {
    return {
      type: 'unlimited',
      Icon: InfinityIcon,
      label: 'Inventario ilimitado',
      iconAriaLabel: 'Producto sin control de inventario',
    };
  }

  return {
    type: 'neutral',
    Icon: Circle,
    label: `${formatStock(availableStock)}${unit} disponibles`,
    iconAriaLabel: 'Stock disponible',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// COMPONENTE
// ─────────────────────────────────────────────────────────────────────────────

const ProductCard = memo(function ProductCard({
  product,
  features,
  onCardClick,
  onBlockedClick,
  isLoadingVariant,
  hasAvailableVariants,
  strictExpiryBlocked = false,
  strictExpiryStatus = null,
  businessTimeZone = null,
  showPharmacySummary = false,
  selectionDisabled = false
}) {
  // ── Lógica de negocio visual ──────────────────────────────────────────────
  const isRecipeBased = Array.isArray(product?.recipe) && product.recipe.length > 0;

  const alerts = useMemo(() => getProductAlerts(product), [product]);
  const stockState = useMemo(() => getPosStockState(product), [product]);
  const availabilityPending = product?.availabilityVerificationPending === true;
  const availableStock = stockState.snapshot?.availableStock ?? null;
  const physicalStock = stockState.snapshot?.physicalStock ?? null;
  const strictExpiryManaged = isStrictExpiryBatchManagedProduct(product);
  const isOutOfStock = !isRecipeBased && !strictExpiryManaged && stockState.kind === 'empty';
  // Un producto con lotes se resuelve por lote; el total del padre no bloquea
  // la apertura del selector ni autoriza una venta.
  const blockedByInventory = !isRecipeBased && !product?.batchManagement?.enabled && stockState.blocked;
  const isLowStock = isRecipeBased ? false : alerts.isLowStock;
  const isNearingExpiry = alerts.isNearingExpiry;

  const isTracking = !isRecipeBased && product?.trackStock !== false && (
    product?.trackStock === true || product?.batchManagement?.enabled === true
  );
  const isPharmacyBusiness = features?.activeRubros?.includes('farmacia') === true;
  const pharmacySummary = useMemo(() => (showPharmacySummary && isPharmacyBusiness
    ? getPharmacyProductSearchSummary(product)
    : { activeSubstance: '', concentration: '', dosageForm: '', presentation: '' }),
  [isPharmacyBusiness, product, showPharmacySummary]);
  const pharmacyCompositionLabel = useMemo(() => (
    showPharmacySummary && isPharmacyBusiness
      ? getPharmacyCompositionLabel(product, pharmacySummary)
      : ''
  ), [isPharmacyBusiness, pharmacySummary, product, showPharmacySummary]);
  const pharmacyDetailsLabel = [pharmacySummary.dosageForm, pharmacySummary.presentation].filter(Boolean).join(' · ');
  const hasPharmacySummary = Boolean(pharmacyCompositionLabel || pharmacyDetailsLabel);
  const pharmacySummaryLabel = [pharmacyCompositionLabel, pharmacyDetailsLabel].filter(Boolean).join('. ');

  const unit = product?.saleType === 'bulk'
    ? ` ${resolveProductSaleUnitLabel(product)}`
    : '';
  const expiryDate = useMemo(() => formatExpiryDate(product?.expiryDate), [product?.expiryDate]);
  const hasProductImage = typeof product?.image === 'string'
    ? product.image.trim().length > 0
    : Boolean(product?.image);

  // ── Fábrica de badges (Zona 2) ────────────────────────────────────────────
  const badgeDescriptors = useMemo(
    () => buildBadgeDescriptors(features, product, isOutOfStock, { hasAvailableVariants }),
    [features, product, isOutOfStock, hasAvailableVariants]
  );
  const productLabels = useMemo(() => {
    const labels = [...badgeDescriptors];
    if (strictExpiryBlocked) {
      labels.unshift({
        key: 'strict-expiry-blocked',
        Icon: Ban,
        className: 'product-badge product-badge--strict-expiry-blocked',
        label: STRICT_EXPIRY_NO_CURRENT_BATCH_LABEL,
        title: 'Producto sin lote vigente disponible',
        ariaLabel: 'Producto sin lote vigente disponible',
      });
    }
    if (product?.saleType === 'bulk') {
      labels.push({
        key: 'bulk',
        Icon: Scale,
        className: 'product-badge product-badge--bulk',
        label: 'Granel',
        title: 'Producto vendido a granel',
        ariaLabel: 'Producto vendido a granel',
      });
    }
    return labels.slice(0, 2);
  }, [badgeDescriptors, product?.saleType, strictExpiryBlocked]);

  // ── Descriptor del footer (Zona 4) ────────────────────────────────────────
  const footerState = useMemo(
    () => product?.availabilityVerificationPending ? {
      type: 'inventory-verification',
      Icon: AlertTriangle,
      label: 'Disponibilidad pendiente de verificación',
      iconAriaLabel: 'Disponibilidad pendiente de verificación'
    } : resolveFooterState({
      isOutOfStock,
      stockKind: isRecipeBased ? 'untracked' : stockState.kind,
      committedStock: stockState.snapshot?.committedStock,
      strictExpiryBlocked,
      strictExpiryManaged,
      strictExpiryStatus,
      businessTimeZone,
      physicalStock,
      arithmeticAvailableStock: availableStock,
      isNearingExpiry,
      isLowStock,
      isTracking,
      availableStock,
      unit,
      expiryDate,
    }),
    [product?.availabilityVerificationPending, isOutOfStock, stockState, isRecipeBased, strictExpiryBlocked, strictExpiryManaged, strictExpiryStatus, businessTimeZone, physicalStock, availableStock, isNearingExpiry, isLowStock, isTracking, unit, expiryDate]
  );

  // ── Handlers ─────────────────────────────────────────────────────────────
  const handleClick = useCallback(() => {
    if (selectionDisabled || strictExpiryBlocked) return;
    if (!availabilityPending && blockedByInventory) onBlockedClick?.(product);
    else onCardClick?.(product);
  }, [availabilityPending, blockedByInventory, strictExpiryBlocked, selectionDisabled, onBlockedClick, onCardClick, product]);

  const handleKeyDown = useCallback((e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (selectionDisabled || strictExpiryBlocked) return;
    e.preventDefault();
    if (!availabilityPending && blockedByInventory) onBlockedClick?.(product);
    else onCardClick?.(product);
  }, [availabilityPending, blockedByInventory, strictExpiryBlocked, selectionDisabled, onBlockedClick, onCardClick, product]);

  // ── Clases dinámicas ───────────────────────────────────────────────────────────────────
  const cardClasses = useMemo(() => [
    'product-card',
    hasPharmacySummary ? 'product-card--pharmacy' : '',
    (!availabilityPending && (isOutOfStock || stockState.kind === 'committed' || stockState.kind === 'unknown')) ? 'product-card--out-of-stock' : '',
    strictExpiryBlocked ? 'product-card--strict-expiry-blocked' : '',
    selectionDisabled ? 'product-card--read-only' : '',
    isLoadingVariant ? 'product-card--loading-variant' : '',
  ].filter(Boolean).join(' '), [hasPharmacySummary, availabilityPending, isOutOfStock, stockState.kind, strictExpiryBlocked, selectionDisabled, isLoadingVariant]);

  const footerClasses = useMemo(() => [
    'product-card__footer',
    `product-card__footer--${footerState.type}`,
    footerState.detail ? 'product-card__footer--strict-expiry-details' : ''
  ].filter(Boolean).join(' '), [footerState.type, footerState.detail]);

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div
      className={cardClasses}
      onClick={handleClick}
      role="button"
      tabIndex={strictExpiryBlocked || selectionDisabled ? -1 : 0}
      aria-disabled={strictExpiryBlocked || selectionDisabled}
      title={selectionDisabled ? 'Pedido protegido: no se pueden agregar productos.' : undefined}
      aria-label={`${product?.name || ''} precio ${product?.price || 0}. ${pharmacySummaryLabel ? `Información farmacéutica: ${pharmacySummaryLabel}. ` : ''}${product?.availabilityVerificationPending ? footerState.label : stockState.kind === 'committed' ? 'Sin unidades libres: existencias comprometidas, toca para consultar' : stockState.kind === 'unknown' ? 'Inventario por verificar, toca para consultar' : footerState.label}${footerState.detail ? `. ${footerState.detail}` : ''}`}
      onKeyDown={handleKeyDown}
    >
      {/* ── ZONA 1: IMAGEN + OVERLAY DE DEGRADADO ── */}
      <div className="product-card__image-zone">
        {hasProductImage ? (
          <LazyImage
            className="product-card__image"
            src={product?.image}
            alt={product?.name || ''}
          />
        ) : (
          <div
            className="product-card__logo-placeholder"
            aria-label="Producto sin foto"
            role="img"
          >
            <LogoMark className="product-card__logo-mark" />
          </div>
        )}

        {/* Overlay de agotado */}
        {(product?.availabilityVerificationPending || isOutOfStock || stockState.kind === 'committed' || stockState.kind === 'unknown') && (
          <div className="product-card__out-of-stock-overlay">
            <span>{product?.availabilityVerificationPending ? 'Por verificar' : stockState.kind === 'committed' ? 'Comprometido' : stockState.kind === 'unknown' ? 'Por verificar' : 'Agotado'}</span>
          </div>
        )}

        {/* Overlay de carga de variantes */}
        {isLoadingVariant && (
          <div className="product-card__loading-overlay" aria-label="Cargando variantes...">
            <div className="product-card__loading-spinner" />
          </div>
        )}
      </div>

      {/* ── ZONA 3: CONTENIDO (título + precio) ── */}
      <div className="product-card__content-zone">
        {productLabels.length > 0 && (
          <div className="product-card__badges-container" aria-label="Características del producto">
            {productLabels.map(({ key, Icon, className, label, title, ariaLabel }) => (
              <span
                key={key}
                className={className}
                title={title}
                aria-label={ariaLabel}
              >
                <Icon size={11} aria-hidden="true" strokeWidth={2.4} />
                {label}
              </span>
            ))}
          </div>
        )}

        <h3 className="product-card__title">
          {product?.name || ''}
        </h3>

        {hasPharmacySummary && (
          <div className="product-card__pharmacy-summary" aria-label="Información farmacéutica del producto">
            {pharmacyCompositionLabel && <span className="product-card__pharmacy-composition" title={pharmacyCompositionLabel}>{pharmacyCompositionLabel}</span>}
            {pharmacyDetailsLabel && <span className="product-card__pharmacy-details" title={pharmacyDetailsLabel}>{pharmacyDetailsLabel}</span>}
          </div>
        )}

        <div className="product-card__price-row">
          <span className="product-card__price">
            ${(Number(product?.price) || 0).toFixed(2)}
          </span>
          {product?.saleType === 'bulk' && (
            <span className="product-card__unit">
              / {resolveProductSaleUnitLabel(product)}
            </span>
          )}
        </div>
      </div>

      {/* ── ZONA 4: FOOTER DE ESTADO (una sola alerta, jerarquía estricta) ── */}
      <div className={footerClasses} role="status" aria-live="polite">
        <footerState.Icon
          size={13}
          aria-label={footerState.iconAriaLabel}
          strokeWidth={2.5}
          className="product-card__footer-icon"
        />
        <span className={`product-card__footer-label${footerState.detail ? ' product-card__footer-label--detail' : ''}`}>
          <span>{footerState.label}</span>
          {footerState.detail && <small>{footerState.detail}</small>}
        </span>
      </div>
    </div>
  );
});

export default memo(ProductCard, (prevProps, nextProps) => {
  return (
    prevProps.product === nextProps.product &&
    prevProps.onCardClick === nextProps.onCardClick &&
    prevProps.onBlockedClick === nextProps.onBlockedClick &&
    prevProps.isLoadingVariant === nextProps.isLoadingVariant &&
    prevProps.hasAvailableVariants === nextProps.hasAvailableVariants &&
    prevProps.strictExpiryBlocked === nextProps.strictExpiryBlocked &&
    prevProps.strictExpiryStatus === nextProps.strictExpiryStatus &&
    prevProps.showPharmacySummary === nextProps.showPharmacySummary &&
    prevProps.selectionDisabled === nextProps.selectionDisabled &&
    prevProps.features?.activeRubros?.includes('farmacia') === nextProps.features?.activeRubros?.includes('farmacia') &&
    prevProps.features?.hasLabFields === nextProps.features?.hasLabFields &&
    prevProps.features?.hasModifiers === nextProps.features?.hasModifiers &&
    prevProps.features?.hasVariants === nextProps.features?.hasVariants &&
    prevProps.features?.hasWholesale === nextProps.features?.hasWholesale
  );
});
