import { operationalSurface } from '../pwa/bootSurface';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  BellRing,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleUserRound,
  Clock3,
  ExternalLink,
  History,
  Package,
  PackageCheck,
  RefreshCw,
  ReceiptText,
  Search,
  ShieldAlert,
  ShoppingBag,
  SlidersHorizontal,
  Store,
  X
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAppStore } from '../store/useAppStore';
import { useCaja } from '../hooks/useCaja';
import { canUseCashRegister } from '../services/cash/cashPermissions';
import {
  canAccessEcommerceOrders,
  canPrepareEcommerceOrderInPos
} from '../services/ecommerce/ecommerceOrderCapabilities';
import { releaseEcommerceOrderPosDraft } from '../services/ecommerce/ecommerceOrderService';
import {
  inspectEcommercePosOrderFinancialState,
  restoreLocalEcommerceConfirmation,
  finalizeReconciledEcommerceSale,
  reconcileEcommercePosFinancialSaleRemote
} from '../services/ecommerce/ecommercePosConversionService';
import {
  getEcommercePosContextIdentity,
  getEcommercePosDraftId,
  prepareEcommerceOrderPosDraft
} from '../services/ecommerce/ecommercePosDraftService';
import { ECOMMERCE_POS_CASH_REQUIRED, verifyEcommercePosPreparationCash } from '../services/ecommerce/ecommercePosCashGate';
import { useActiveOrders } from '../hooks/pos/useActiveOrders';
import { showConfirmModal, showMessageModal } from '../services/utils';
import EcommerceFulfillmentPanel from '../components/ecommerce/orders/EcommerceFulfillmentPanel';
import EcommerceCashPreparationDialog from '../components/ecommerce/orders/EcommerceCashPreparationDialog';
import EcommerceOrderStatusBadge from '../components/ecommerce/orders/EcommerceOrderStatusBadge';
import { formatEcommerceDeliveryAddress } from '../utils/ecommerceDeliveryAddress';
import './EcommerceOrdersPage.css';

const FILTERS = Object.freeze([
  { key: 'all', label: 'Todos' },
  { key: 'pending', label: 'Pendientes' },
  { key: 'new', label: 'Nuevos' },
  { key: 'seen', label: 'Vistos' },
  { key: 'accepted', label: 'Aceptados' },
  { key: 'rejected', label: 'Rechazados' },
  { key: 'closed', label: 'Cerrados' }
]);

const ORDER_GROUPS = Object.freeze([
  {
    key: 'attention',
    title: 'Requieren atención',
    description: 'Nuevos por revisar',
    emptyTitle: 'Todo al día',
    emptyDescription: 'No tienes pedidos nuevos por revisar.',
    icon: BellRing,
    statuses: new Set(['new'])
  },
  {
    key: 'process',
    title: 'En proceso',
    description: 'Vistos y aceptados',
    emptyTitle: 'Sin pedidos en proceso',
    emptyDescription: 'Los pedidos vistos o aceptados aparecerán aquí.',
    icon: Clock3,
    statuses: new Set(['seen', 'accepted', 'preparing', 'ready', 'converted_to_sale'])
  },
  {
    key: 'closed',
    title: 'Cerrados',
    description: 'Rechazados y finalizados',
    emptyTitle: 'Sin pedidos cerrados',
    emptyDescription: 'Los pedidos resueltos aparecerán aquí.',
    icon: Archive,
    statuses: new Set(['rejected', 'cancelled', 'completed'])
  }
]);

const KNOWN_POS_DRAFT_STATES = new Set(['none', 'released', 'claimed', 'prepared']);
const MOBILE_ORDER_BATCH_SIZE = 6;
const DEFAULT_ORDER_PAGE_SIZE = 50;
const MAX_ORDER_PAGE_SIZE = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_TIME_FORMATTER = new Intl.DateTimeFormat('es-MX', {
  dateStyle: 'medium',
  timeStyle: 'short'
});

const normalizeOrderPagination = (pagination = {}) => {
  const rawLimit = Number(pagination.limit);
  const rawOffset = Number(pagination.offset);
  return {
    limit: Math.min(
      Math.max(Number.isFinite(rawLimit) ? rawLimit : DEFAULT_ORDER_PAGE_SIZE, 1),
      MAX_ORDER_PAGE_SIZE
    ),
    offset: Math.max(Number.isFinite(rawOffset) ? rawOffset : 0, 0),
    hasMore: Boolean(pagination.hasMore)
  };
};

const formatMoney = (value, currency = 'MXN') => {
  try {
    return Number(value || 0).toLocaleString('es-MX', {
      style: 'currency',
      currency: currency || 'MXN'
    });
  } catch {
    return `$${Number(value || 0).toFixed(2)} ${currency || 'MXN'}`;
  }
};

const formatDate = (value) => {
  if (!value) return 'Sin fecha';
  try {
    return DATE_TIME_FORMATTER.format(new Date(value));
  } catch {
    return String(value);
  }
};

const fulfillmentLabel = (method) => (
  method === 'delivery' ? 'Entrega a domicilio' : 'Recoger en el negocio'
);

const FINANCIAL_ACTION_BLOCK_STATES = new Set([
  'financial_result_unknown', 'review_protected',
  'sale_confirmed_pending_reconciliation'
]);

const isFinanciallyBlocked = (order = {}) => {
  const financial = order?.financialStatus || {};
  return financial.reviewProtected === true
    || FINANCIAL_ACTION_BLOCK_STATES.has(financial.financialState)
    || ['blocked', 'conflict', 'processing'].includes(financial.operationState);
};

const canReleaseOtherPreparation = (order) => Boolean(
  order?.status === 'accepted'
  && ['claimed', 'prepared'].includes(order.posDraft?.status)
  && order.posDraft?.isClaimedByCurrentActor !== true
  && (order.posConversion?.status || 'idle') === 'idle'
  && !isFinanciallyBlocked(order)
);

const getFinancialStatusLabel = (financial = {}) => {
  switch (financial.financialState) {
    case 'review_protected': return 'Revisión financiera protegida';
    case 'sale_confirmed_pending_reconciliation': return `Venta confirmada · conciliar${financial.saleFolio ? ` · ${financial.saleFolio}` : ''}`;
    case 'converted_sale': return `Venta convertida${financial.saleFolio ? ` · ${financial.saleFolio}` : ''}`;
    case 'financial_result_unknown': return 'Resultado financiero desconocido';
    case 'financial_operation_resolved': return 'Operación financiera resuelta';
    default: return null;
  }
};

const getFinancialContextKey = (order = {}, licenseIdentity = '', actorIdentity = '') => {
  const financial = order.financialStatus || {};
  return JSON.stringify([
    order.id || '', actorIdentity || '', licenseIdentity || '',
    financial.saleId || order.posConversion?.convertedSaleId || order.posDraft?.draftId || '',
    financial.reviewGeneration || financial.review?.generation || '',
    financial.financialState || '', financial.operationState || '',
    order.posConversion?.status || ''
  ]);
};

const FINANCIAL_OUTCOME_LABELS = Object.freeze({
  indeterminate: 'Sin confirmación concluyente',
  receipt_confirmed: 'Recibo original confirmado',
  intent_dispatched: 'Cobro enviado; recibo pendiente',
  prepared_without_dispatch: 'Preparado; sin despacho',
  prepayment_without_intent: 'Checkout sin pago iniciado'
});

const financialOutcomeLabel = (outcome) => FINANCIAL_OUTCOME_LABELS[outcome]
  || (outcome ? 'Estado consultado' : 'Sin consulta en esta terminal');

const getFulfillmentStatus = (order = {}) => (
  order.fulfillmentStatus || order.fulfillment?.internalStatus || order.fulfillment?.status || ''
);

const isClosedOrder = (order = {}) => (
  order.status === 'rejected'
  || ['completed', 'cancelled'].includes(getFulfillmentStatus(order))
  || ['completed', 'cancelled'].includes(order.status)
);

const getOrderGroup = (order = {}) => {
  if (isClosedOrder(order)) return ORDER_GROUPS[2];
  return ORDER_GROUPS.find((group) => group.statuses.has(order.status)) || ORDER_GROUPS[1];
};

const getNextMobileGroup = (orders, currentGroup, { preferFirstMatch = false } = {}) => {
  if (orders.length === 0) return currentGroup;

  const groupsWithOrders = new Set(orders.map((order) => getOrderGroup(order).key));
  if (preferFirstMatch) return getOrderGroup(orders[0]).key;
  if (groupsWithOrders.has(currentGroup)) return currentGroup;

  return ORDER_GROUPS.find((group) => groupsWithOrders.has(group.key))?.key || currentGroup;
};

function useMediaQuery(query) {
  const getMatches = () => (
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(query).matches
  );
  const [matches, setMatches] = useState(getMatches);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;

    const mediaQuery = window.matchMedia(query);
    const updateMatches = () => setMatches(mediaQuery.matches);
    updateMatches();
    mediaQuery.addEventListener?.('change', updateMatches);
    return () => mediaQuery.removeEventListener?.('change', updateMatches);
  }, [query]);

  return matches;
}

function OrderCard({ order, onOpen }) {
  const itemCount = Number(order.itemCount || 0);
  const financialStatus = order.financialStatus || {};
  const financialLabel = getFinancialStatusLabel(financialStatus);
  const financiallyBlocked = isFinanciallyBlocked(order);
  const reservationExpired = order.stockReservationStatus === 'expired';
  const convertedSale = order.status === 'converted_to_sale' || financialStatus.financialState === 'converted_sale';
  const checkoutReservation = order.stockReservationStatus === 'reserved' && order.stockReservationPhase === 'checkout';
  const fulfillmentReservation = order.stockReservationStatus === 'reserved' && order.stockReservationPhase === 'fulfillment';

  return (
    <li className="ecommerce-order-card-shell">
      <button
        type="button"
        className="ecommerce-order-card"
        onClick={() => onOpen(order.id)}
        aria-label={`Abrir ${order.code || 'pedido en línea'} de ${order.customerName || 'Cliente'}`}
      >
        <span className="ecommerce-order-card__topline">
          <strong>{order.code || 'Pedido en línea'}</strong>
          <EcommerceOrderStatusBadge status={order.status} />
        </span>
        <span className="ecommerce-order-card__date">{formatDate(order.createdAt)}</span>
        <span className="ecommerce-order-card__customer">{order.customerName || 'Cliente'}</span>
        <span className="ecommerce-order-card__meta">
          <span><Store size={15} aria-hidden="true" />{fulfillmentLabel(order.fulfillmentMethod)}</span>
          <span><Package size={15} aria-hidden="true" />{itemCount} {itemCount === 1 ? 'artículo' : 'artículos'}</span>
        </span>
        {(reservationExpired || checkoutReservation || fulfillmentReservation) && (
          <small className="ecommerce-order-card__reservation">
            {reservationExpired
              ? convertedSale ? 'Reserva histórica vencida · venta conciliada'
                : `Reserva expirada${financiallyBlocked ? ' · no revalidar mientras se revisa la venta' : ' · requiere revalidación'}`
              : checkoutReservation
                ? `Reserva activa hasta: ${formatDate(order.checkoutReservationExpiresAt)}`
                : `Stock retenido hasta: ${formatDate(order.fulfillmentHoldExpiresAt)}`}
          </small>
        )}
        {financialLabel && <small className="ecommerce-order-card__financial-status">{financialLabel}</small>}
        <strong className="ecommerce-order-card__total">{formatMoney(order.total, order.currency)}</strong>
      </button>
    </li>
  );
}

function OrderGroup({ group, orders, onOpen, mobileActive, mobileExpanded, onToggleMobileExpanded }) {
  const Icon = group.icon;
  const headingId = `ecommerce-orders-group-${group.key}`;
  const remainingOrders = Math.max(orders.length - MOBILE_ORDER_BATCH_SIZE, 0);

  return (
    <section
      id={`ecommerce-orders-panel-${group.key}`}
      className={[
        'ecommerce-orders-group',
        `ecommerce-orders-group--${group.key}`,
        mobileActive ? 'is-mobile-active' : '',
        mobileExpanded ? 'is-mobile-expanded' : ''
      ].filter(Boolean).join(' ')}
      aria-labelledby={headingId}
    >
      <header className="ecommerce-orders-group__header">
        <span className="ecommerce-orders-group__icon" aria-hidden="true"><Icon size={20} /></span>
        <span>
          <span className="ecommerce-orders-group__title-row">
            <h2 id={headingId}>{group.title}</h2>
            <span className="ecommerce-orders-group__count">{orders.length}</span>
          </span>
          <small>{group.description}</small>
        </span>
      </header>

      {orders.length > 0 ? (
        <>
          <ul className="ecommerce-orders-group__list">
            {orders.map((order) => (
              <OrderCard key={order.id} order={order} onOpen={onOpen} />
            ))}
          </ul>
          {remainingOrders > 0 && (
            <button
              type="button"
              className="ecommerce-orders-group__more ui-button ui-button--secondary"
              onClick={() => onToggleMobileExpanded(group.key)}
              aria-expanded={mobileExpanded}
              aria-controls={`ecommerce-orders-panel-${group.key}`}
            >
              {mobileExpanded
                ? 'Mostrar menos'
                : `Mostrar ${Math.min(MOBILE_ORDER_BATCH_SIZE, remainingOrders)} más · ${remainingOrders} restantes`}
            </button>
          )}
        </>
      ) : (
        <div className="ecommerce-orders-group__empty">
          <CheckCircle2 size={28} aria-hidden="true" />
          <strong>{group.emptyTitle}</strong>
          <span>{group.emptyDescription}</span>
        </div>
      )}
    </section>
  );
}

function OrderBoard({
  orders,
  loading,
  error,
  onOpen,
  mobileGroup,
  expandedMobileGroups,
  onToggleMobileExpanded
}) {
  if (loading) {
    return <div className="ecommerce-orders-state" role="status">Cargando pedidos en línea…</div>;
  }
  if (error && orders.length === 0) {
    return <div className="ecommerce-orders-state ecommerce-orders-state--error">{error}</div>;
  }
  if (orders.length === 0) {
    return (
      <div className="ecommerce-orders-state">
        <CheckCircle2 size={34} aria-hidden="true" />
        <strong>No hay pedidos en este filtro</strong>
        <span>Los pedidos nuevos aparecerán aquí.</span>
      </div>
    );
  }

  const groupedOrders = ORDER_GROUPS.map((group) => ({
    ...group,
    orders: orders.filter((order) => getOrderGroup(order).key === group.key)
  }));

  return (
    <div
      className="ecommerce-orders-board"
      aria-busy={loading}
      role="region"
      aria-label="Resultados de pedidos"
    >
      {groupedOrders.map((group) => (
        <OrderGroup
          key={group.key}
          group={group}
          orders={group.orders}
          onOpen={onOpen}
          mobileActive={mobileGroup === group.key}
          mobileExpanded={expandedMobileGroups.has(group.key)}
          onToggleMobileExpanded={onToggleMobileExpanded}
        />
      ))}
    </div>
  );
}

function OrdersControls({
  searchQuery,
  onSearchChange,
  filter,
  onFilter,
  loading,
  counts,
  totalCount,
  mobileGroups,
  mobileGroup,
  onMobileGroup
}) {
  return (
    <div className="ecommerce-orders-mobile-controls">
      <section className="ecommerce-orders-toolbar" aria-label="Buscar y filtrar pedidos">
        <label className="ecommerce-orders-search">
          <Search size={19} aria-hidden="true" />
          <span className="ecommerce-orders-sr-only">Buscar pedidos</span>
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="Buscar pedido o cliente"
          />
        </label>

        <label className="ecommerce-orders-filter">
          <SlidersHorizontal size={18} aria-hidden="true" />
          <span className="ecommerce-orders-filter__label">Estado</span>
          <select
            value={filter}
            onChange={(event) => onFilter(event.target.value)}
            disabled={loading}
          >
            {FILTERS.map((item) => {
              const count = item.key === 'all' ? totalCount : Number(counts[item.key] || 0);
              return (
                <option key={item.key} value={item.key}>
                  {item.label}{count > 0 ? ` (${count})` : ''}
                </option>
              );
            })}
          </select>
        </label>
      </section>

      <small className="ecommerce-orders-search-scope">
        La búsqueda aplica a la página actual.
      </small>

      <nav className="ecommerce-orders-mobile-nav" aria-label="Grupos de pedidos">
        <div role="tablist" aria-label="Cambiar grupo de pedidos">
          {mobileGroups.map((group) => {
            const label = group.key === 'attention' ? 'Atención' : group.title;
            return (
              <button
                key={group.key}
                type="button"
                role="tab"
                aria-selected={mobileGroup === group.key}
                aria-controls={`ecommerce-orders-panel-${group.key}`}
                aria-label={`${label}, ${group.count} ${group.count === 1 ? 'pedido' : 'pedidos'}`}
                className={mobileGroup === group.key ? 'is-active' : ''}
                onClick={() => onMobileGroup(group.key)}
              >
                <span>{label}</span>
                <strong>{group.count}</strong>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

function OrdersPagination({ pagination, loading, refreshing, onPageChange }) {
  const { limit, offset, hasMore } = normalizeOrderPagination(pagination);
  const pageNumber = Math.floor(offset / limit) + 1;
  const busy = Boolean(loading || refreshing);

  return (
    <nav className="ecommerce-orders-pagination" aria-label="Paginación de pedidos">
      <button
        type="button"
        className="ui-button ui-button--ghost ecommerce-orders-pagination__button"
        onClick={() => onPageChange?.('previous')}
        disabled={busy || offset === 0}
        aria-label="Página anterior"
        title="Página anterior"
      >
        <ChevronLeft size={18} aria-hidden="true" />
      </button>
      <span className="ecommerce-orders-pagination__page" aria-current="page">
        Página {pageNumber}
      </span>
      <button
        type="button"
        className="ui-button ui-button--ghost ecommerce-orders-pagination__button"
        onClick={() => onPageChange?.('next')}
        disabled={busy || !hasMore}
        aria-label="Página siguiente"
        title="Página siguiente"
      >
        <ChevronRight size={18} aria-hidden="true" />
      </button>
    </nav>
  );
}

function OrdersInbox({
  loading,
  refreshing,
  error,
  orders,
  visibleOrders,
  refreshOrders,
  searchQuery,
  setSearchQuery,
  filter,
  handleFilter,
  counts,
  totalCount,
  mobileGroups,
  mobileGroup,
  handleMobileGroup,
  expandedMobileGroups,
  handleToggleMobileExpanded,
  handleOpenOrder,
  pagination,
  handlePageChange
}) {
  return (
    <>
      <header className="ecommerce-orders-page__header">
        <div>
          <h1>Pedidos en línea</h1>
          <p>Revisa y gestiona cada pedido según su estado para mantener tu operación al día.</p>
        </div>
        <button
          type="button"
          className="ui-button ui-button--ghost"
          onClick={() => refreshOrders?.()}
          disabled={loading || refreshing}
        >
          <RefreshCw size={17} className={refreshing ? 'is-spinning' : ''} />
          <span>{refreshing ? 'Actualizando…' : 'Actualizar'}</span>
        </button>
      </header>

      <OrdersControls
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        filter={filter}
        onFilter={handleFilter}
        loading={loading}
        counts={counts}
        totalCount={totalCount}
        mobileGroups={mobileGroups}
        mobileGroup={mobileGroup}
        onMobileGroup={handleMobileGroup}
      />

      {error && orders.length > 0 && <div className="ecommerce-orders-inline-error" role="alert">{error}</div>}
      {searchQuery.trim() && !loading && orders.length > 0 && visibleOrders.length === 0 ? (
        <div className="ecommerce-orders-state">
          <Search size={32} aria-hidden="true" />
          <strong>No encontramos pedidos</strong>
          <span>Prueba con otro número de pedido o nombre de cliente.</span>
        </div>
      ) : (
        <OrderBoard
          orders={visibleOrders}
          loading={loading}
          error={error}
          onOpen={handleOpenOrder}
          mobileGroup={mobileGroup}
          expandedMobileGroups={expandedMobileGroups}
          onToggleMobileExpanded={handleToggleMobileExpanded}
        />
      )}

      <OrdersPagination
        pagination={pagination}
        loading={loading}
        refreshing={refreshing}
        onPageChange={handlePageChange}
      />
    </>
  );
}

function DetailSection({ title, summary, variant = 'default', icon: Icon, children }) {
  const [open, setOpen] = useState(false);
  const usesWideLayout = useMediaQuery('(min-width: 960px)');
  const triggerContent = (
    <>
      {Icon && <Icon size={18} aria-hidden="true" />}
      <span>
        <strong>{title}</strong>
        {summary && <small>{summary}</small>}
      </span>
      <ChevronDown className="ecommerce-order-detail__section-chevron" size={18} aria-hidden="true" />
    </>
  );

  return (
    <section className={`ecommerce-order-detail__section ecommerce-order-detail__section--${variant} ${open ? 'is-open' : ''}`}>
      {usesWideLayout ? (
        <div className="ecommerce-order-detail__section-trigger">
          {triggerContent}
        </div>
      ) : (
        <button
          type="button"
          className="ecommerce-order-detail__section-trigger"
          aria-label={summary ? `${title}: ${summary}` : title}
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          {triggerContent}
        </button>
      )}
      <div className="ecommerce-order-detail__section-content">{children}</div>
    </section>
  );
}

export function OrderDetail({
  order,
  loading,
  error,
  onClose,
  onAccept,
  onRevalidateStock,
  onReject,
  onPrepare,
  onRestoreLocalConfirmation,
  onProtectExpiredReview,
  onRestoreReview,
  onReconcileFinancialSale,
  onRelease,
  canPrepareInPos,
  isAdmin,
  showCashPreparationHint = false,
  prepareButtonRef = null,
  actionLoading,
  posActionLoading,
  financialVerification,
  financialVerificationStale,
  financialVerificationLoading,
  onVerifyFinancialState,
  onFulfillmentTerminalSuccess
}) {
  const [currentTime, setCurrentTime] = useState(0);
  const claimExpiry = order?.posDraft?.expiresAt;

  useEffect(() => {
    const expiresAt = Date.parse(claimExpiry || '');
    const delay = Number.isFinite(expiresAt)
      ? Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now()))
      : 0;
    const timer = setTimeout(() => setCurrentTime(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [claimExpiry, order?.id]);

  if (!order && !loading && !error) return null;

  const posDraftStatus = order?.posDraft?.status || 'none';
  const hasOwnedClaim = Boolean(
    order?.posDraft?.isClaimedByCurrentActor === true
    && order?.posDraft?.claimToken
  );
  const isClaimedByCurrentActor = posDraftStatus === 'claimed' && hasOwnedClaim;
  const isClaimedByAnotherActor = posDraftStatus === 'claimed' && !hasOwnedClaim;
  const isPreparedByCurrentActor = Boolean(
    posDraftStatus === 'prepared'
    && hasOwnedClaim
    && order?.posDraft?.draftId
  );
  const isCloudPrepared = order?.cloudPreparationRequired === true && posDraftStatus === 'prepared';
  const isPreparedByAnotherActor = posDraftStatus === 'prepared' && !isPreparedByCurrentActor && !isCloudPrepared;
  const hasUnknownPosDraftState = Boolean(
    order?.status === 'accepted'
    && !KNOWN_POS_DRAFT_STATES.has(posDraftStatus)
  );
  const deliveryAddress = order?.customer?.deliveryAddress;
  const customerAddress = order?.customer?.address
    || (deliveryAddress ? formatEcommerceDeliveryAddress(deliveryAddress) : '');
  const deliveryLocation = deliveryAddress
    ? [
      deliveryAddress.municipality,
      deliveryAddress.state,
      deliveryAddress.postalCode ? `CP ${deliveryAddress.postalCode}` : ''
    ].filter(Boolean).join(' · ')
    : '';
  const paymentLabel = order?.payment?.status === 'paid'
    ? 'Pagado'
    : order?.fulfillment?.paymentRegistered
      ? 'Registrado en Punto de Venta'
      : 'Pendiente al entregar';
  const posConversion = order?.posConversion;
  const financialStatus = order?.financialStatus || {};
  const financiallyBlocked = isFinanciallyBlocked(order);
  const financialStatusLabel = getFinancialStatusLabel(financialStatus);
  const saleConfirmedPending = financialStatus.financialState === 'sale_confirmed_pending_reconciliation';
  const protectedReview = financialStatus.financialState === 'review_protected'
    && financialStatus.reviewProtected === true && financialStatus.review;
  const stockReservation = order?.stockReservation || {};
  const reservationExpired = stockReservation.status === 'expired';
  const convertedSale = order?.status === 'converted_to_sale' || financialStatus.financialState === 'converted_sale';
  const claimExpiresAt = Date.parse(order?.posDraft?.expiresAt || '');
  const preparedClaimExpired = Number.isFinite(claimExpiresAt) && claimExpiresAt <= currentTime;
  const hasCheckoutReservation = stockReservation.status === 'reserved' && stockReservation.phase === 'checkout';
  const hasFulfillmentReservation = stockReservation.status === 'reserved' && stockReservation.phase === 'fulfillment';

  return (
    <div
      className="ecommerce-order-detail-shell"
      role="dialog"
      aria-modal="true"
      aria-label="Detalle del pedido online"
      aria-busy={loading}
    >
      <button type="button" className="ecommerce-order-detail-backdrop" onClick={onClose} aria-label="Cerrar detalle" />
      <aside className="ecommerce-order-detail">
        <header className="ecommerce-order-detail__header">
          <div>
            <small>Pedido en línea</small>
            <h2>{order?.code || 'Cargando…'}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="Cerrar detalle"><X size={20} /></button>
        </header>

        {loading && <div className="ecommerce-orders-state" role="status">Cargando detalle…</div>}
        {error && <div className="ecommerce-orders-state ecommerce-orders-state--error">{error}</div>}

        {order && !loading && (
          <>
            <div className="ecommerce-order-detail__status-row">
              <EcommerceOrderStatusBadge status={order.status} />
              <span>{formatDate(order.timestamps?.createdAt)}</span>
            </div>

            <DetailSection
              title="Modalidad"
              summary={fulfillmentLabel(order.fulfillmentMethod)}
              variant="fulfillment"
              icon={Store}
            >
              <p>{fulfillmentLabel(order.fulfillmentMethod)}</p>
            </DetailSection>

            <DetailSection
              title="Cliente"
              summary={order.customer?.name || 'Sin nombre'}
              variant="customer"
              icon={CircleUserRound}
            >
              <dl className="ecommerce-order-detail__definition-list">
                <div><dt>Nombre</dt><dd>{order.customer?.name || 'Sin nombre'}</dd></div>
                <div><dt>Teléfono</dt><dd>{order.customer?.phone || 'Sin teléfono'}</dd></div>
                {customerAddress && <div><dt>Dirección</dt><dd>{customerAddress}</dd></div>}
                {deliveryLocation && <div><dt>Municipio / estado / CP</dt><dd>{deliveryLocation}</dd></div>}
                {deliveryAddress?.reference && <div><dt>Referencia para llegar</dt><dd>{deliveryAddress.reference}</dd></div>}
                {order.customer?.notes && <div><dt>Notas</dt><dd>{order.customer.notes}</dd></div>}
              </dl>
            </DetailSection>

            <DetailSection
              title="Artículos y total"
              summary={`${order.items.length} ${order.items.length === 1 ? 'artículo' : 'artículos'} · ${formatMoney(order.totals?.total, order.totals?.currency)}`}
              variant="items"
              icon={ShoppingBag}
            >
              <div className="ecommerce-order-detail__items">
                {order.items.map((item) => (
                  <article key={item.id || `${item.productName}-${item.quantity}`}>
                    <div>
                      <strong>{item.productName}</strong>
                      <span>{item.quantity} × {formatMoney(item.unitPrice, order.totals?.currency)}</span>
                    </div>
                    <strong>{formatMoney(item.lineTotal, order.totals?.currency)}</strong>
                  </article>
                ))}
              </div>
            </DetailSection>

            <DetailSection title="Totales" variant="totals">
              <dl className="ecommerce-order-detail__totals">
                <div><dt>Subtotal</dt><dd>{formatMoney(order.totals?.subtotal, order.totals?.currency)}</dd></div>
                {Number(order.totals?.deliveryFee || 0) !== 0 && <div><dt>Envío</dt><dd>{formatMoney(order.totals.deliveryFee, order.totals.currency)}</dd></div>}
                {Number(order.totals?.discountTotal || 0) !== 0 && <div><dt>Descuento</dt><dd>-{formatMoney(order.totals.discountTotal, order.totals.currency)}</dd></div>}
                {Number(order.totals?.taxTotal || 0) !== 0 && <div><dt>Impuestos</dt><dd>{formatMoney(order.totals.taxTotal, order.totals.currency)}</dd></div>}
                <div className="is-total"><dt>Total</dt><dd>{formatMoney(order.totals?.total, order.totals?.currency)}</dd></div>
                <div><dt>Pago comercial del pedido</dt><dd>{paymentLabel}</dd></div>
                {posConversion && (
                  <div>
                    <dt>Conversión POS</dt>
                    <dd>
                      {posConversion.status === 'completed'
                        ? `Registrada${posConversion.convertedSaleId ? ` · ${posConversion.convertedSaleId}` : ''}`
                        : posConversion.status === 'reserved' ? 'En revisión' : 'Sin conversión'}
                    </dd>
                  </div>
                )}
              </dl>
            </DetailSection>

            {(order.posDraft?.status === 'prepared'
              || ['reserved', 'completed'].includes(posConversion?.status)
              || order.status === 'converted_to_sale'
              || financialStatusLabel) && (
              <>
                <DetailSection
                  title="Estado financiero"
                  summary={financialStatusLabel || financialOutcomeLabel(financialVerification?.outcome)}
                  variant="financial"
                  icon={ReceiptText}
                >
                {financialStatusLabel && <p><strong>{financialStatusLabel}</strong></p>}
                {saleConfirmedPending && (
                  <p role="status">
                    FIN01 acredita la venta asociada como pagada. El estado comercial de pago del pedido se conserva por separado; no vuelvas a cobrar ni revalides esta reserva.
                    {financialStatus.saleFolio && <> Folio original: <strong>{financialStatus.saleFolio}</strong>.</>}
                  </p>
                )}
                {protectedReview && (
                  <p role="status">La revisión histórica conserva su generación y las referencias originales. Restaurarla en esta terminal solo recupera la vista local; no crea una autorización de cobro.</p>
                )}
                <dl className="ecommerce-order-detail__definition-list">
                  <div><dt>Claim POS</dt><dd>{financialStatus.claimState === 'active' ? 'Vigente' : financialStatus.claimState === 'expired' ? 'Vencido' : 'Sin claim'}</dd></div>
                  <div><dt>Reserva de inventario</dt><dd>{financialStatus.reservationState === 'active' ? 'Vigente' : financialStatus.reservationState === 'expired' ? 'Vencida' : financialStatus.reservationState}</dd></div>
                  {financialStatus.operationState && <div><dt>Operación financiera</dt><dd>{financialStatus.operationResolved ? `Resuelta · ${financialStatus.operationState}` : financialStatus.operationState}</dd></div>}
                </dl>
                {financialStatus.saleFolio && financialStatus.salePaymentStatus && (
                  <dl className="ecommerce-order-detail__definition-list">
                    <div><dt>Venta POS</dt><dd>{financialStatus.saleId || 'Venta existente'}</dd></div>
                    <div><dt>Folio financiero original</dt><dd>{financialStatus.saleFolio}</dd></div>
                    <div><dt>Pago de la venta POS</dt><dd>{financialStatus.salePaymentStatus === 'paid' ? 'Pagado' : financialStatus.salePaymentStatus}</dd></div>
                    {financialStatus.saleTotal !== null && <div><dt>Total FIN01</dt><dd>{formatMoney(financialStatus.saleTotal, order.totals?.currency)}</dd></div>}
                    {financialStatus.evidenceAt && <div><dt>Confirmado en</dt><dd>{formatDate(financialStatus.evidenceAt)}</dd></div>}
                  </dl>
                )}
                <p>La consulta de esta terminal es temporal y de solo lectura; no vuelve a reservar inventario ni inicia un cobro.</p>
                {saleConfirmedPending && financialStatus.reconciliationAuthorized === true && (
                  <button
                    type="button"
                    className="ui-button ui-button--primary"
                    onClick={onReconcileFinancialSale}
                    disabled={Boolean(actionLoading) || Boolean(posActionLoading) || loading}
                  >
                    <CheckCircle2 size={16} />
                    {posActionLoading === 'reconcile-financial-sale' ? 'Conciliando venta existente…' : 'Conciliar venta existente'}
                  </button>
                )}
                {protectedReview && canPrepareInPos && (
                  <button
                    type="button"
                    className="ui-button ui-button--secondary"
                    onClick={onRestoreReview}
                    disabled={Boolean(posActionLoading) || loading}
                  >
                    <Archive size={16} />
                    {posActionLoading === 'restore-review' ? 'Restaurando revisión…' : 'Restaurar revisión en esta terminal'}
                  </button>
                )}
                <button
                  type="button"
                  className="ui-button ui-button--secondary"
                  onClick={onVerifyFinancialState}
                  disabled={financialVerificationLoading || loading}
                >
                  <ReceiptText size={16} />
                  {financialVerificationLoading ? 'Verificando recibo…' : 'Consultar intento local'}
                </button>
                {financialVerification?.message && (
                  <p className="ecommerce-order-detail__financial-consultation" role="status" aria-live="polite">
                    {financialVerificationStale ? 'Consulta anterior; la referencia financiera cambió. ' : 'Última consulta de esta terminal. '}
                    {financialVerification.message}
                    {financialVerification.queriedAt && <> · {formatDate(financialVerification.queriedAt)}</>}
                  </p>
                )}
                </DetailSection>
              </>
            )}

            {(hasCheckoutReservation || reservationExpired || hasFulfillmentReservation) && (
              <DetailSection title="Reserva de inventario" variant="reservation" icon={PackageCheck}>
                {hasCheckoutReservation && (
                  <p>Reserva activa hasta: <strong>{formatDate(stockReservation.checkoutExpiresAt)}</strong><br />Fase: Esperando aceptación</p>
                )}
                {reservationExpired && (
                  <p><strong>{convertedSale ? 'Reserva histórica vencida · venta conciliada' : 'Reserva expirada'}</strong><br />{convertedSale
                    ? 'Se conserva el historial de la reserva original.'
                    : financiallyBlocked
                    ? 'Se conserva el historial de la reserva. No se reactivará mientras la venta o la revisión financiera siga bloqueada.'
                    : 'El stock debe verificarse nuevamente antes de aceptar o continuar.'}</p>
                )}
                {hasFulfillmentReservation && (
                  <p>Reserva confirmada<br />Retención de stock hasta: <strong>{formatDate(stockReservation.fulfillmentHoldExpiresAt)}</strong></p>
                )}
              </DetailSection>
            )}

            <EcommerceFulfillmentPanel
              financiallyBlocked={financiallyBlocked}
              financialBlockMessage={saleConfirmedPending
                ? 'La venta POS ya está pagada. Concilia la venta existente antes de continuar con el pedido.'
                : 'La revisión financiera protege este pedido. No cambies su fulfillment ni su reserva.'}
              onTerminalSuccess={onFulfillmentTerminalSuccess}
            />

            <DetailSection
              title="Historial"
              summary={order.events.at(-1)?.message || 'Sin movimientos registrados'}
              variant="history"
              icon={History}
            >
              <ol className="ecommerce-order-detail__timeline">
                {order.events.map((event) => (
                  <li key={event.id || `${event.eventType}-${event.createdAt}-${event.actorLabel || ''}-${event.message || ''}`}>
                    <span>{formatDate(event.createdAt)}</span>
                    <strong>{event.message || event.eventType}</strong>
                    <small>{event.actorLabel}</small>
                    {event.eventType === 'order_rejected' && event.payload?.reason && <p>{event.payload.reason}</p>}
                  </li>
                ))}
              </ol>
            </DetailSection>

            <footer className="ecommerce-order-detail__actions">
              {order.contact?.whatsappUrl && (
                <a
                  href={order.contact.whatsappUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="ui-button ui-button--secondary"
                >
                  Abrir WhatsApp <ExternalLink size={16} />
                </a>
              )}
              {!financiallyBlocked && ['new', 'seen'].includes(order.status) && (
                <>
                  <button
                    type="button"
                    className="ui-button ui-button--primary"
                    onClick={onAccept}
                    disabled={Boolean(actionLoading) || loading}
                  >
                    <PackageCheck size={17} />
                    {actionLoading === 'accept' ? 'Aceptando…' : reservationExpired ? 'Aceptar y reservar nuevamente' : 'Aceptar pedido'}
                  </button>
                  <button
                    type="button"
                    className="ui-button ui-button--danger"
                    onClick={onReject}
                    disabled={Boolean(actionLoading) || loading}
                  >
                    Rechazar pedido
                  </button>
                </>
              )}

              {order.status === 'accepted' && reservationExpired && !financiallyBlocked && (
                <button
                  type="button"
                  className="ui-button ui-button--primary"
                  onClick={onRevalidateStock}
                  disabled={Boolean(actionLoading) || loading}
                >
                  <RefreshCw size={17} />
                  {actionLoading === 'revalidate-stock' ? 'Revalidando…' : 'Revalidar stock y reservar nuevamente'}
                </button>
              )}

              {order.status === 'accepted' && reservationExpired && preparedClaimExpired && !financiallyBlocked
                && posDraftStatus === 'prepared' && canPrepareInPos && isAdmin && (
                  <button
                    type="button"
                    className="ui-button ui-button--secondary"
                    onClick={onProtectExpiredReview}
                    disabled={Boolean(posActionLoading) || loading}
                  >
                    <ShieldAlert size={17} />
                    {posActionLoading === 'protect_review' ? 'Protegiendo revisión…' : 'Proteger revisión y continuar vendiendo'}
                  </button>
                )}

              {canPrepareInPos && !order.cloudPreparationRequired && ['reserved', 'completed'].includes(posConversion?.status) && (
                <button type="button" className="ui-button ui-button--secondary"
                  onClick={onRestoreLocalConfirmation} disabled={Boolean(posActionLoading) || loading}>
                  Recuperar confirmación local
                </button>
              )}

              {order.status === 'accepted' && !reservationExpired && !financiallyBlocked && canPrepareInPos && ['none', 'released'].includes(posDraftStatus) && (
                <>
                  {showCashPreparationHint && (
                    <p className="ecommerce-order-cash-note" role="note">
                      Abre Caja para pasar pedidos en línea al Punto de Venta
                    </p>
                  )}
                  <button
                    ref={prepareButtonRef}
                    type="button"
                    className="ui-button ui-button--primary"
                    onClick={onPrepare}
                    disabled={Boolean(actionLoading) || Boolean(posActionLoading) || loading}
                  >
                    <Store size={17} />
                    {posActionLoading === 'prepare' ? 'Preparando…' : 'Preparar en Punto de Venta'}
                  </button>
                </>
              )}

              {order.status === 'accepted' && !reservationExpired && !financiallyBlocked && canPrepareInPos && isClaimedByCurrentActor && (
                <>
                  {showCashPreparationHint && (
                    <p className="ecommerce-order-cash-note" role="note">
                      Abre Caja para pasar pedidos en línea al Punto de Venta
                    </p>
                  )}
                  <button
                    ref={prepareButtonRef}
                    type="button"
                    className="ui-button ui-button--primary"
                    onClick={onPrepare}
                    disabled={Boolean(posActionLoading) || loading}
                  >
                    <Store size={17} />
                    {posActionLoading === 'prepare' ? 'Preparando…' : 'Continuar preparación'}
                  </button>
                </>
              )}

              {order.status === 'accepted' && !reservationExpired && canPrepareInPos
                && isCloudPrepared && posConversion?.status === 'reserved'
                && financialStatus.reviewProtected !== true && !saleConfirmedPending && !convertedSale && (
                <button
                  ref={prepareButtonRef}
                  type="button"
                  className="ui-button ui-button--primary"
                  onClick={onPrepare}
                  disabled={Boolean(posActionLoading) || loading}
                >
                  <Store size={17} />
                  {posActionLoading === 'prepare' ? 'Preparando…' : 'Continuar preparación'}
                </button>
              )}

              {order.status === 'accepted' && !reservationExpired && !financiallyBlocked && canPrepareInPos && isClaimedByAnotherActor && (
                <button type="button" className="ui-button ui-button--secondary" disabled>
                  En preparación en otro dispositivo
                </button>
              )}

              {order.status === 'accepted' && !reservationExpired && !financiallyBlocked && canPrepareInPos && isPreparedByCurrentActor && (
                <>
                  <button
                    type="button"
                    className="ui-button ui-button--primary"
                    onClick={onPrepare}
                    disabled={Boolean(posActionLoading) || loading}
                  >
                    <Store size={17} />
                    {posActionLoading === 'prepare' ? 'Abriendo…' : 'Abrir en Punto de Venta'}
                  </button>
                  <button
                    type="button"
                    className="ui-button ui-button--danger"
                    onClick={() => onRelease({ administrative: false })}
                    disabled={Boolean(posActionLoading) || loading}
                  >
                    {posActionLoading === 'release' ? 'Liberando…' : 'Liberar borrador'}
                  </button>
                </>
              )}

              {order.status === 'accepted' && !reservationExpired && !financiallyBlocked && canPrepareInPos && isCloudPrepared && (
                <button type="button" className="ui-button ui-button--primary" onClick={onPrepare}
                  disabled={Boolean(posActionLoading) || loading}>
                  <Store size={17} />
                  {posActionLoading === 'prepare' ? 'Verificando…' : 'Recuperar preparación Cloud'}
                </button>
              )}

              {order.status === 'accepted' && !financiallyBlocked && canPrepareInPos && isPreparedByAnotherActor && (
                <button type="button" className="ui-button ui-button--secondary" disabled>
                  Preparado en otro dispositivo
                </button>
              )}

              {isAdmin && canPrepareInPos && canReleaseOtherPreparation(order) && (
                <button type="button" className="ui-button ui-button--danger"
                  onClick={() => onRelease({ administrative: true })} disabled={Boolean(posActionLoading) || loading}>
                  {posActionLoading === 'release' ? 'Liberando…' : 'Liberar administrativamente'}
                </button>
              )}

              {hasUnknownPosDraftState && (
                <button type="button" className="ui-button ui-button--secondary" disabled>
                  Estado en conflicto. Actualiza el pedido.
                </button>
              )}
            </footer>
          </>
        )}
      </aside>
    </div>
  );
}

function ActionDialog({ mode, orderCode, busy, onCancel, onConfirm }) {
  const [reason, setReason] = useState('');
  const isReject = mode === 'reject';
  const normalizedReason = reason.trim();
  const reasonInvalid = isReject && (normalizedReason.length < 3 || normalizedReason.length > 300);

  return (
    <div className="ecommerce-order-dialog-shell" role="dialog" aria-modal="true" aria-labelledby="ecommerce-order-dialog-title">
      <button type="button" className="ecommerce-order-detail-backdrop" onClick={onCancel} aria-label="Cancelar" />
      <section className="ecommerce-order-dialog">
        <h2 id="ecommerce-order-dialog-title">{isReject ? 'Rechazar pedido' : 'Aceptar pedido'}</h2>
        <p>
          {isReject
            ? `Indica por qué se rechazará ${orderCode}. El motivo quedará en el historial interno.`
            : `¿Confirmas que deseas aceptar ${orderCode}? Aún no se creará una venta ni se descontará inventario.`}
        </p>
        {isReject && (
          <label>
            Motivo
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={300}
              rows={4}
              autoFocus
            />
            <small>{normalizedReason.length}/300 · mínimo 3 caracteres</small>
          </label>
        )}
        <div className="ecommerce-order-dialog__actions">
          <button type="button" className="ui-button ui-button--secondary" onClick={onCancel} disabled={busy}>Cancelar</button>
          <button
            type="button"
            className={`ui-button ${isReject ? 'ui-button--danger' : 'ui-button--primary'}`}
            onClick={() => onConfirm(normalizedReason)}
            disabled={busy || reasonInvalid}
          >
            {busy ? 'Procesando…' : (isReject ? 'Confirmar rechazo' : 'Confirmar aceptación')}
          </button>
        </div>
      </section>
    </div>
  );
}

export default function EcommerceOrdersPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [dialogMode, setDialogMode] = useState(null);
  const [posAction, setPosAction] = useState(null);
  const [cashPreparationDialog, setCashPreparationDialog] = useState(null);
  const cashPreparationFocusReturnRef = useRef(false);
  const [cashOpeningBusy, setCashOpeningBusy] = useState(false);
  const [financialVerification, setFinancialVerification] = useState(null);
  const [financialVerificationLoadingOrderId, setFinancialVerificationLoadingOrderId] = useState(null);
  const financialVerificationRequestRef = useRef(0);
  const prepareActionRef = useRef(false);
  const cashOpeningActionRef = useRef(false);
  const pendingCashPreparationRef = useRef(null);
  const prepareButtonRef = useRef(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [mobileGroup, setMobileGroup] = useState('attention');
  const [expandedMobileGroups, setExpandedMobileGroups] = useState(() => new Set());
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const currentDeviceRole = useAppStore((state) => state.currentDeviceRole);
  const currentStaffUser = useAppStore((state) => state.currentStaffUser);
  const orders = useAppStore((state) => state.ecommerceOrders);
  const counts = useAppStore((state) => state.ecommerceOrderCounts);
  const loading = useAppStore((state) => state.ecommerceOrdersLoading);
  const refreshing = useAppStore((state) => state.ecommerceOrdersRefreshing);
  const error = useAppStore((state) => state.ecommerceOrdersError);
  const filter = useAppStore((state) => state.ecommerceOrdersFilter);
  const pagination = useAppStore((state) => state.ecommerceOrdersPagination);
  const selectedOrder = useAppStore((state) => state.selectedEcommerceOrder);
  const selectedLoading = useAppStore((state) => state.selectedEcommerceOrderLoading);
  const selectedError = useAppStore((state) => state.selectedEcommerceOrderError);
  const actionLoading = useAppStore((state) => state.ecommerceOrderActionLoading);
  const loadOrders = useAppStore((state) => state.loadEcommerceOrders);
  const openOrder = useAppStore((state) => state.openEcommerceOrder);
  const refreshOrders = useAppStore((state) => state.refreshEcommerceOrders);
  const setFilter = useAppStore((state) => state.setEcommerceOrdersFilter);
  const clearSelectedOrder = useAppStore((state) => state.clearSelectedEcommerceOrder);
  const acceptOrder = useAppStore((state) => state.acceptEcommerceOrder);
  const revalidateOrderStock = useAppStore((state) => state.revalidateEcommerceOrderStock);
  const rejectOrder = useAppStore((state) => state.rejectEcommerceOrder);
  const selectedOrderLicenseIdentity = useAppStore((state) => state.selectedEcommerceOrderLicenseIdentity);
  const selectedOrderActorIdentity = useAppStore((state) => state.selectedEcommerceOrderActorIdentity);
  const caja = useCaja();
  const ecommercePosContextIdentity = getEcommercePosContextIdentity(useAppStore.getState());

  const staffSession = useMemo(() => ({ currentDeviceRole, currentStaffUser }), [currentDeviceRole, currentStaffUser]);
  const canAccess = canAccessEcommerceOrders(licenseDetails, staffSession);
  const canPrepareInPos = canPrepareEcommerceOrderInPos(licenseDetails, staffSession);
  const isAdmin = currentDeviceRole === 'admin';
  const showCashPreparationHint = caja.estadoCaja === 'needs_opening'
    && !caja.isCashAuthorityUnavailable
    && !caja.isCloudCashReadOnly
    && canUseCashRegister();
  const visibleOrders = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase('es-MX');
    if (!query) return orders;

    return orders.filter((order) => (
      String(order.code || '').toLocaleLowerCase('es-MX').includes(query)
      || String(order.customerName || '').toLocaleLowerCase('es-MX').includes(query)
    ));
  }, [orders, searchQuery]);
  const totalCount = Number(
    counts.total
    ?? (
      Number(counts.new || 0)
      + Number(counts.seen || 0)
      + Number(counts.accepted || 0)
      + Number(counts.rejected || 0)
    )
  );
  const mobileGroups = useMemo(() => ORDER_GROUPS.map((group) => ({
    ...group,
    count: visibleOrders.filter((order) => getOrderGroup(order).key === group.key).length
  })), [visibleOrders]);
  const selectedFinancialContextKey = selectedOrder
    ? getFinancialContextKey(selectedOrder, selectedOrderLicenseIdentity, selectedOrderActorIdentity)
    : null;
  const scopedFinancialVerification = financialVerification
    && financialVerification.orderId === selectedOrder?.id
    && financialVerification.licenseIdentity === selectedOrderLicenseIdentity
    && financialVerification.actorIdentity === selectedOrderActorIdentity
    ? financialVerification
    : null;
  const financialVerificationStale = Boolean(scopedFinancialVerification
    && scopedFinancialVerification.contextKey !== selectedFinancialContextKey);

  useEffect(() => {
    if (!canAccess) return;
    loadOrders?.({ filter, force: false });
  }, [canAccess, filter, loadOrders]);

  useEffect(() => {
    if (!canAccess) return;
    const orderId = searchParams.get('order');
    if (!orderId) return;

    const next = new URLSearchParams(searchParams);
    next.delete('order');
    setSearchParams(next, { replace: true });

    if (!UUID_PATTERN.test(orderId)) return;

    setDialogMode(null);
    openOrder?.(orderId, { force: true, markSeen: true });
  }, [canAccess, openOrder, searchParams, setSearchParams]);

  useEffect(() => {
    if (selectedLoading) setDialogMode(null);
  }, [selectedLoading]);

  useEffect(() => {
    financialVerificationRequestRef.current += 1;
    setFinancialVerificationLoadingOrderId(null);
  }, [selectedOrder?.id, selectedOrderLicenseIdentity, selectedOrderActorIdentity,
    selectedOrder?.financialStatus?.saleId, selectedOrder?.financialStatus?.reviewGeneration,
    selectedOrder?.financialStatus?.financialState, selectedOrder?.financialStatus?.operationState,
    selectedOrder?.posConversion?.status]);

  useEffect(() => {
    const preferFirstMatch = Boolean(searchQuery.trim());
    setMobileGroup((currentGroup) => getNextMobileGroup(visibleOrders, currentGroup, { preferFirstMatch }));
  }, [searchQuery, visibleOrders]);

  const handleOpenOrder = (orderId) => {
    setDialogMode(null);
    openOrder?.(orderId, { markSeen: true });
  };

  const handleCloseDetail = () => {
    setDialogMode(null);
    clearSelectedOrder?.();
  };

  const handleFilter = async (nextFilter) => {
    if (nextFilter === filter) return;

    const { limit } = normalizeOrderPagination(pagination);

    setDialogMode(null);
    clearSelectedOrder?.();

    if (searchParams.has('order')) {
      const next = new URLSearchParams(searchParams);
      next.delete('order');
      setSearchParams(next, { replace: true });
    }

    setFilter?.(nextFilter);
    await loadOrders?.({ filter: nextFilter, limit, offset: 0, force: true });
  };

  const handlePageChange = async (direction) => {
    const { limit, offset, hasMore } = normalizeOrderPagination(pagination);
    if (loading || refreshing) return;
    if (direction === 'next' && !hasMore) return;
    if (direction === 'previous' && offset === 0) return;

    const nextOffset = direction === 'next'
      ? offset + limit
      : Math.max(offset - limit, 0);
    await loadOrders?.({
      filter,
      limit,
      offset: nextOffset,
      force: true
    });
  };

  const handleMobileGroup = (groupKey) => {
    setMobileGroup(groupKey);
    setExpandedMobileGroups((current) => {
      const next = new Set(current);
      next.delete(groupKey);
      return next;
    });
  };

  const handleToggleMobileExpanded = (groupKey) => {
    setExpandedMobileGroups((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  const handleConfirmAction = async (reason) => {
    const visibleOrderId = selectedOrder?.id;
    if (!visibleOrderId || selectedLoading || actionLoading || isFinanciallyBlocked(selectedOrder)) return;

    const result = dialogMode === 'reject'
      ? await rejectOrder?.(visibleOrderId, reason)
      : await acceptOrder?.(visibleOrderId);
    if (result?.success !== false) setDialogMode(null);
  };

  const handleRestoreLocalConfirmation = async () => {
    const orderId = selectedOrder?.id;
    if (!orderId || posAction || selectedLoading) return;
    const isCurrent = () => useAppStore.getState().selectedEcommerceOrder?.id === orderId;
    setPosAction({ type: 'restore_local_confirmation', orderId });
    try {
      const result = await restoreLocalEcommerceConfirmation({ ecommerceOrderId: orderId, isCurrent });
      if (!isCurrent()) return;
      if (!result.success) showMessageModal(result.message, null, { type: 'warning' });
      else if (result.completed) await openOrder?.(orderId, { force: true, markSeen: false });
      else navigate('/');
    } finally {
      setPosAction(current => current?.orderId === orderId ? null : current);
    }
  };

  const capturePreparationScope = (order) => {
    const state = useAppStore.getState();
    return {
      orderId: order?.id || null,
      contextIdentity: getEcommercePosContextIdentity(state),
      licenseIdentity: state.selectedEcommerceOrderLicenseIdentity || null,
      actorIdentity: state.selectedEcommerceOrderActorIdentity || null
    };
  };

  const isPreparationScopeCurrent = (scope) => {
    const state = useAppStore.getState();
    return Boolean(scope?.orderId
      && state.selectedEcommerceOrder?.id === scope.orderId
      && getEcommercePosContextIdentity(state) === scope.contextIdentity
      && (state.selectedEcommerceOrderLicenseIdentity || null) === scope.licenseIdentity
      && (state.selectedEcommerceOrderActorIdentity || null) === scope.actorIdentity);
  };

  const clearCashPreparationDialog = ({ restoreFocus = true } = {}) => {
    pendingCashPreparationRef.current = null;
    cashPreparationFocusReturnRef.current = restoreFocus;
    setCashPreparationDialog(null);
    setCashOpeningBusy(false);
  };

  useLayoutEffect(() => {
    if (cashPreparationDialog || !cashPreparationFocusReturnRef.current) return;
    cashPreparationFocusReturnRef.current = false;
    prepareButtonRef.current?.focus();
  }, [cashPreparationDialog]);

  useEffect(() => () => {
    prepareActionRef.current = null;
    pendingCashPreparationRef.current = null;
  }, []);

  useEffect(() => {
    const pending = pendingCashPreparationRef.current;
    if (!pending || isPreparationScopeCurrent(pending.scope)) return;
    clearCashPreparationDialog({ restoreFocus: false });
    showMessageModal(
      'Cambió el pedido, el negocio o el operador mientras esperabas. Selecciona el mismo pedido y verifica Caja antes de continuar.',
      null,
      { type: 'warning' }
    );
  }, [selectedOrder?.id, selectedOrderLicenseIdentity, selectedOrderActorIdentity, ecommercePosContextIdentity]);

  const runPrepareAttempt = async ({ order, scope, expectedCashContext = null, pendingPreparation = null }) => {
    if (prepareActionRef.current) return false;
    const operation = {};
    prepareActionRef.current = operation;
    const isRequestCurrent = () => prepareActionRef.current === operation
      && isPreparationScopeCurrent(scope)
      && (!pendingPreparation || pendingCashPreparationRef.current === pendingPreparation);
    setPosAction({ type: 'prepare', orderId: scope.orderId });
    try {
      let result;
      try {
        result = await prepareEcommerceOrderPosDraft({ order, expectedCashContext, isRequestCurrent });
      } catch (error) {
        if (!isRequestCurrent()) return false;
        pendingCashPreparationRef.current = null;
        setCashPreparationDialog(null);
        showMessageModal(
          error?.message || 'No se pudo preparar el pedido en Punto de Venta.',
          null,
          { type: 'warning' }
        );
        await openOrder?.(scope.orderId, { force: true, markSeen: false });
        return false;
      }
      if (!isRequestCurrent()) return false;

      if (result?.success === false && result.code === ECOMMERCE_POS_CASH_REQUIRED) {
        pendingCashPreparationRef.current = {
          order,
          scope,
          cashContext: result.cashContext || null
        };
        setCashPreparationDialog({ stage: 'prompt' });
        return 'cash-required';
      }

      if (result?.success === false) {
        const missing = (result.missingProducts || []).map((item) => item.productName).join(', ');
        showMessageModal(
          missing ? `No se creó el borrador. Productos faltantes: ${missing}.` : (result.message || 'No se pudo preparar el pedido en Punto de Venta.'),
          null,
          { type: 'warning' }
        );
        pendingCashPreparationRef.current = null;
        setCashPreparationDialog(null);
        await openOrder?.(scope.orderId, { force: true, markSeen: false });
        window.setTimeout(() => prepareButtonRef.current?.focus(), 0);
        return false;
      }

      pendingCashPreparationRef.current = null;
      setCashPreparationDialog(null);
      navigate('/');
      showMessageModal(`Pedido ${order.code || 'online'} preparado en Punto de Venta.`, null, { type: 'success' });
      return true;
    } finally {
      if (prepareActionRef.current === operation) prepareActionRef.current = false;
      setPosAction((current) => current?.orderId === scope.orderId ? null : current);
    }
  };

  const handlePrepareInPos = async () => {
    const visibleOrder = selectedOrder;
    const canReadCloudPreparationRecovery = visibleOrder?.cloudPreparationRequired === true
      && visibleOrder?.posDraft?.status === 'prepared'
      && visibleOrder?.posConversion?.status === 'reserved'
      && visibleOrder?.financialStatus?.reviewProtected !== true
      && !['sale_confirmed_pending_reconciliation', 'converted_sale']
        .includes(visibleOrder?.financialStatus?.financialState);
    if (!visibleOrder?.id || selectedLoading || actionLoading || posAction
      || prepareActionRef.current || pendingCashPreparationRef.current
      || (isFinanciallyBlocked(visibleOrder) && !canReadCloudPreparationRecovery)) return;
    await runPrepareAttempt({ order: visibleOrder, scope: capturePreparationScope(visibleOrder) });
  };

  const handleStartCashOpening = async () => {
    const pending = pendingCashPreparationRef.current;
    if (!pending) return;
    if (!isPreparationScopeCurrent(pending.scope)) {
      clearCashPreparationDialog({ restoreFocus: false });
      showMessageModal('Cambió el pedido, el negocio o el operador. Selecciona el pedido de nuevo antes de continuar.', null, { type: 'warning' });
      return;
    }

    const cash = await verifyEcommercePosPreparationCash({ expectedContext: pending.cashContext });
    if (pendingCashPreparationRef.current !== pending || !isPreparationScopeCurrent(pending.scope)) return;
    if (cash.status === 'open') {
      await runPrepareAttempt({ order: pending.order, scope: pending.scope,
        expectedCashContext: pending.cashContext, pendingPreparation: pending });
      return;
    }
    if (cash.status === 'closed') {
      pendingCashPreparationRef.current = { ...pending, cashContext: cash.context || pending.cashContext };
      setCashPreparationDialog({ stage: 'opening' });
      return;
    }

    clearCashPreparationDialog();
    showMessageModal(cash.message || 'No pudimos verificar tu Caja. Intenta de nuevo.', null, { type: 'warning' });
  };

  const handleConfirmCashOpening = async (openingData) => {
    if (cashOpeningActionRef.current) return false;
    const pending = pendingCashPreparationRef.current;
    if (!pending || !isPreparationScopeCurrent(pending.scope)) {
      clearCashPreparationDialog({ restoreFocus: false });
      showMessageModal('Cambió el pedido, el negocio o el operador. Selecciona el pedido de nuevo antes de continuar.', null, { type: 'warning' });
      return false;
    }

    cashOpeningActionRef.current = true;
    setCashOpeningBusy(true);
    try {
      const beforeOpen = await verifyEcommercePosPreparationCash({ expectedContext: pending.cashContext });
      if (pendingCashPreparationRef.current !== pending || !isPreparationScopeCurrent(pending.scope)) {
        if (pendingCashPreparationRef.current === pending) {
          clearCashPreparationDialog({ restoreFocus: false });
          showMessageModal('Cambió el pedido, el negocio o el operador. Selecciona el pedido de nuevo antes de continuar.', null, { type: 'warning' });
        }
        return false;
      }
      if (beforeOpen.status === 'open') {
        return runPrepareAttempt({ order: pending.order, scope: pending.scope, expectedCashContext: pending.cashContext,
          pendingPreparation: pending });
      }
      if (beforeOpen.status !== 'closed') {
        clearCashPreparationDialog();
        showMessageModal(beforeOpen.message || 'No pudimos verificar tu Caja. Intenta de nuevo.', null, { type: 'warning' });
        return false;
      }

      const opened = await caja.abrirCaja(openingData);
      if (!opened) return false;
      if (pendingCashPreparationRef.current !== pending || !isPreparationScopeCurrent(pending.scope)) {
        clearCashPreparationDialog({ restoreFocus: false });
        showMessageModal('Caja se abrió, pero cambió el pedido o el contexto. La Caja permanece abierta; vuelve a seleccionar el pedido.', null, { type: 'warning' });
        return false;
      }

      const afterOpen = await verifyEcommercePosPreparationCash({ expectedContext: pending.cashContext });
      if (pendingCashPreparationRef.current !== pending || !isPreparationScopeCurrent(pending.scope)) {
        if (pendingCashPreparationRef.current === pending) {
          clearCashPreparationDialog({ restoreFocus: false });
          showMessageModal('Caja se abrió, pero cambió el pedido o el contexto. La Caja permanece abierta; vuelve a seleccionar el pedido.', null, { type: 'warning' });
        }
        return false;
      }
      if (afterOpen.status !== 'open') {
        clearCashPreparationDialog();
        showMessageModal(afterOpen.message || 'Caja se abrió, pero no pudimos verificarla en esta terminal. El pedido permanece en la bandeja.', null, { type: 'warning' });
        return false;
      }

      const prepared = await runPrepareAttempt({
        order: pending.order,
        scope: pending.scope,
        expectedCashContext: pending.cashContext,
        pendingPreparation: pending
      });
      return prepared === true;
    } finally {
      cashOpeningActionRef.current = false;
      setCashOpeningBusy(false);
    }
  };

  const handleProtectExpiredHistoricalReview = async () => {
    const visibleOrder = selectedOrder;
    const claimExpiresAt = Date.parse(visibleOrder?.posDraft?.expiresAt || '');
    if (!visibleOrder?.id || selectedLoading || actionLoading || posAction
      || isFinanciallyBlocked(visibleOrder)
      || !isAdmin || visibleOrder.status !== 'accepted'
      || visibleOrder.posDraft?.status !== 'prepared'
      || visibleOrder.stockReservation?.status !== 'expired'
      || !Number.isFinite(claimExpiresAt) || claimExpiresAt > Date.now()) return;

    const requestScope = {
      orderId: visibleOrder.id,
      licenseIdentity: selectedOrderLicenseIdentity,
      actorIdentity: selectedOrderActorIdentity
    };
    const confirmed = await showConfirmModal(
      'El claim del borrador y su reserva de inventario vencieron. Esta acción conservará el pedido para revisión financiera sin reactivar el claim, liberar ni recrear reservas, iniciar un cobro o resolver el resultado. Después podrás continuar en un carrito comercial independiente.',
      {
        title: 'Proteger revisión histórica',
        initialFocus: 'cancel', cancelOnEscape: true,
        type: 'warning',
        confirmButtonText: 'Proteger y continuar',
        cancelButtonText: 'Volver'
      }
    );
    const latest = useAppStore.getState();
    if (!confirmed
      || latest.selectedEcommerceOrder?.id !== requestScope.orderId
      || latest.selectedEcommerceOrderLicenseIdentity !== requestScope.licenseIdentity
      || latest.selectedEcommerceOrderActorIdentity !== requestScope.actorIdentity) return;

    const localOrderId = getEcommercePosDraftId(visibleOrder.id);
    setPosAction({ type: 'protect_review', orderId: visibleOrder.id });
    try {
      const { protectHistoricalEcommerceFinancialReview } = await import('../services/ecommerce/ecommerceHistoricalReviewProtection');
      const result = await protectHistoricalEcommerceFinancialReview({
        orderId: localOrderId,
        remoteOrder: visibleOrder
      });
      const current = useAppStore.getState();
      if (current.selectedEcommerceOrder?.id !== requestScope.orderId
        || current.selectedEcommerceOrderLicenseIdentity !== requestScope.licenseIdentity
        || current.selectedEcommerceOrderActorIdentity !== requestScope.actorIdentity) return;
      if (result?.success !== true) {
        const suffix = result?.code ? ` (${result.code})` : '';
        const message = result?.protected === true
          ? 'El servidor protegió la revisión, pero falta confirmar su persistencia local. El pedido conserva una valla durable; vuelve a verificarlo antes de continuar.'
          : `No se pudo proteger la revisión. El pedido permanece sin despacho mientras se verifica su estado${suffix}.`;
        showMessageModal(message, null, { type: 'warning' });
        await openOrder?.(visibleOrder.id, { force: true, markSeen: false });
        return;
      }

      navigate('/');
      showMessageModal(
        'Revisión protegida con resultado financiero desconocido. No se modificó la reserva ni se inició una venta; ya puedes vender desde el carrito comercial independiente.',
        null,
        { type: 'success' }
      );
    } finally {
      setPosAction((current) => current?.orderId === visibleOrder.id ? null : current);
    }
  };

  const handleRevalidateStock = async () => {
    const visibleOrderId = selectedOrder?.id;
    if (!visibleOrderId || selectedLoading || actionLoading || isFinanciallyBlocked(selectedOrder)) return;
    const result = await revalidateOrderStock?.(visibleOrderId);
    if (result?.success === false) {
      showMessageModal(result.message || 'No hay existencia disponible para aceptar este pedido.', null, { type: 'warning' });
    }
  };

  const handleVerifyFinancialState = async () => {
    const visibleOrder = selectedOrder;
    if (!visibleOrder?.id || selectedLoading || financialVerificationLoadingOrderId === visibleOrder.id) return;
    const requestId = financialVerificationRequestRef.current + 1;
    financialVerificationRequestRef.current = requestId;
    const requestContext = {
      orderId: visibleOrder.id,
      licenseIdentity: selectedOrderLicenseIdentity,
      actorIdentity: selectedOrderActorIdentity,
      contextKey: getFinancialContextKey(visibleOrder, selectedOrderLicenseIdentity, selectedOrderActorIdentity)
    };
    setFinancialVerificationLoadingOrderId(visibleOrder.id);

    try {
      const result = await inspectEcommercePosOrderFinancialState({
        order: visibleOrder,
        licenseDetails: useAppStore.getState().licenseDetails
      });
      const latest = useAppStore.getState();
      if (
        financialVerificationRequestRef.current !== requestId
        || latest.selectedEcommerceOrder?.id !== requestContext.orderId
        || latest.selectedEcommerceOrderLicenseIdentity !== requestContext.licenseIdentity
        || latest.selectedEcommerceOrderActorIdentity !== requestContext.actorIdentity
        || getFinancialContextKey(latest.selectedEcommerceOrder, latest.selectedEcommerceOrderLicenseIdentity,
          latest.selectedEcommerceOrderActorIdentity) !== requestContext.contextKey
      ) return;
      setFinancialVerification({
        orderId: visibleOrder.id,
        licenseIdentity: requestContext.licenseIdentity,
        actorIdentity: requestContext.actorIdentity,
        contextKey: requestContext.contextKey,
        queriedAt: new Date().toISOString(),
        outcome: result?.outcome || 'indeterminate',
        protected: result?.protected === true,
        message: result?.message && result.message !== 'indeterminate'
          ? result.message
          : 'No se pudo confirmar el resultado en esta consulta. El pedido conserva su protección.'
      });
    } catch {
      const latest = useAppStore.getState();
      if (
        financialVerificationRequestRef.current === requestId
        && latest.selectedEcommerceOrder?.id === requestContext.orderId
        && latest.selectedEcommerceOrderLicenseIdentity === requestContext.licenseIdentity
        && latest.selectedEcommerceOrderActorIdentity === requestContext.actorIdentity
        && getFinancialContextKey(latest.selectedEcommerceOrder, latest.selectedEcommerceOrderLicenseIdentity,
          latest.selectedEcommerceOrderActorIdentity) === requestContext.contextKey
      ) {
        setFinancialVerification({
          orderId: visibleOrder.id,
          outcome: 'indeterminate',
          protected: true,
          licenseIdentity: requestContext.licenseIdentity,
          actorIdentity: requestContext.actorIdentity,
          contextKey: requestContext.contextKey,
          queriedAt: new Date().toISOString(),
          message: 'No se pudo completar la consulta desde esta terminal. El pedido permanece protegido.'
        });
      }
    } finally {
      if (financialVerificationRequestRef.current === requestId) {
        setFinancialVerificationLoadingOrderId(null);
      }
    }
  };

  const handleFulfillmentTerminalSuccess = (nextState) => {
    showMessageModal(
      nextState === 'completed' ? 'Pedido completado' : 'Pedido cancelado',
      null,
      { type: 'success' }
    );
  };

  const handleReleaseDraft = async ({ administrative = false } = {}) => {
    const visibleOrder = selectedOrder;
    if (!visibleOrder?.id || selectedLoading || actionLoading || posAction || isFinanciallyBlocked(visibleOrder)) return;

    if (administrative ? !isAdmin || !canReleaseOtherPreparation(visibleOrder) : visibleOrder.cloudPreparationRequired === true) {
      showMessageModal('La preparación Cloud debe conservarse para revisión.', null, { type: 'warning' });
      return;
    }

    const confirmationMessage = administrative
      ? 'Este borrador fue preparado en otro dispositivo. Al liberarlo, ese dispositivo perderá su reserva local y el pedido podrá prepararse nuevamente.'
      : 'El pedido seguirá aceptado en la bandeja y podrá prepararse nuevamente. No se registrará ninguna venta.';
    const confirmed = await showConfirmModal(
      confirmationMessage,
      {
        title: administrative ? 'Liberar borrador de otro dispositivo' : 'Liberar borrador',
        type: 'warning',
        confirmButtonText: administrative ? 'Liberar administrativamente' : 'Liberar borrador',
        cancelButtonText: 'Volver'
      }
    );
    if (!confirmed || useAppStore.getState().selectedEcommerceOrder?.id !== visibleOrder.id) return;

    const visibleOrderId = visibleOrder.id;
    setPosAction({ type: 'release', orderId: visibleOrderId });
    try {
      const localDraftId = getEcommercePosDraftId(visibleOrderId);
      const localDraft = useActiveOrders.getState().activeOrders.get(localDraftId);
      const remoteToken = visibleOrder.posDraft?.claimToken || null;
      const ownsRemoteClaim = visibleOrder.posDraft?.isClaimedByCurrentActor === true && Boolean(remoteToken);
      const localMatchesRemote = Boolean(
        !administrative
        && ownsRemoteClaim
        && localDraft?.origin === 'ecommerce'
        && localDraft.ecommerceOrderId === visibleOrderId
        && localDraft.ecommerceClaimToken === remoteToken
        && localDraft.ecommerceDraftStatus === 'prepared'
      );

      const result = localMatchesRemote
        ? await useActiveOrders.getState().releaseEcommerceDraft(localDraftId, 'released_from_inbox')
        : await releaseEcommerceOrderPosDraft({
          licenseDetails,
          orderId: visibleOrderId,
          claimToken: administrative ? null : remoteToken,
          reason: administrative ? 'administrative_release_other_device' : 'released_from_inbox'
        });

      if (useAppStore.getState().selectedEcommerceOrder?.id !== visibleOrderId) return;
      if (result?.success === false) {
        showMessageModal(result.message || 'No se pudo liberar el borrador. Intenta nuevamente.', null, { type: 'error' });
        return;
      }

      if (localDraft?.origin === 'ecommerce') {
        useActiveOrders.getState().removeEcommerceDraftLocal(localDraftId);
      }
      await openOrder?.(visibleOrderId, { force: true, markSeen: false });
      await refreshOrders?.({ background: true });
      showMessageModal('Borrador liberado. El pedido continúa aceptado.', null, { type: 'success' });
    } finally {
      setPosAction((current) => current?.orderId === visibleOrderId ? null : current);
    }
  };

  const handleRestoreReview = async () => {
    const visibleOrder = selectedOrder;
    const review = visibleOrder?.financialStatus?.review;
    if (!visibleOrder?.id || selectedLoading || actionLoading || posAction || !canPrepareInPos
      || visibleOrder.financialStatus?.financialState !== 'review_protected' || !review) return;
    const visibleOrderId = visibleOrder.id;
    setPosAction({ type: 'restore-review', orderId: visibleOrderId });
    try {
      const { restoreProtectedEcommerceFinancialReview } = await import('../services/ecommerce/ecommerceHistoricalReviewProtection');
      const result = await restoreProtectedEcommerceFinancialReview({
        orderId: getEcommercePosDraftId(visibleOrderId),
        financialReview: review,
        remoteOrder: visibleOrder
      });
      if (useAppStore.getState().selectedEcommerceOrder?.id !== visibleOrderId) return;
      if (result?.success !== true) {
        showMessageModal('No se pudo restaurar la vista protegida en esta terminal. La generación de revisión del servidor permanece sin cambios.', null, { type: 'warning' });
        return;
      }
      navigate('/');
      showMessageModal('Revisión protegida restaurada en esta terminal. No se generó una autorización ni se inició un cobro.', null, { type: 'success' });
    } finally {
      setPosAction((current) => current?.orderId === visibleOrderId ? null : current);
    }
  };

  const handleReconcileFinancialSale = async () => {
    const visibleOrder = selectedOrder;
    if (!visibleOrder?.id || selectedLoading || actionLoading || posAction
      || visibleOrder.financialStatus?.financialState !== 'sale_confirmed_pending_reconciliation'
      || visibleOrder.financialStatus?.reconciliationAuthorized !== true) return;
    const scope = {
      orderId: visibleOrder.id,
      licenseIdentity: selectedOrderLicenseIdentity,
      actorIdentity: selectedOrderActorIdentity
    };
    const confirmed = await showConfirmModal(
      `FIN01 confirma la venta existente${visibleOrder.financialStatus?.saleFolio ? ` ${visibleOrder.financialStatus.saleFolio}` : ''}. Esta acción solo finalizará la conciliación del pedido online; no crea una venta, cobra, mueve inventario ni cambia el folio.`,
      {
        title: 'Conciliar venta existente',
        initialFocus: 'cancel', cancelOnEscape: true,
        type: 'warning',
        confirmButtonText: 'Conciliar sin volver a cobrar',
        cancelButtonText: 'Volver'
      }
    );
    const latest = useAppStore.getState();
    if (!confirmed || latest.selectedEcommerceOrder?.id !== scope.orderId
      || latest.selectedEcommerceOrderLicenseIdentity !== scope.licenseIdentity
      || latest.selectedEcommerceOrderActorIdentity !== scope.actorIdentity) return;

    setPosAction({ type: 'reconcile-financial-sale', orderId: scope.orderId });
    try {
      const result = await reconcileEcommercePosFinancialSaleRemote({
        orderId: scope.orderId,
        licenseDetails: useAppStore.getState().licenseDetails
      });
      const current = useAppStore.getState();
      if (current.selectedEcommerceOrder?.id !== scope.orderId
        || current.selectedEcommerceOrderLicenseIdentity !== scope.licenseIdentity
        || current.selectedEcommerceOrderActorIdentity !== scope.actorIdentity) return;
      if (result?.success !== true) {
        showMessageModal('No se pudo verificar el resultado de la conciliación. Actualiza el pedido antes de reintentar. No vuelvas a cobrar.', null, { type: 'warning' });
        await openOrder?.(scope.orderId, { force: true, markSeen: false });
        return;
      }
      const local = await finalizeReconciledEcommerceSale(result);
      const latestScope = useAppStore.getState();
      if (latestScope.selectedEcommerceOrder?.id !== scope.orderId
        || latestScope.selectedEcommerceOrderLicenseIdentity !== scope.licenseIdentity
        || latestScope.selectedEcommerceOrderActorIdentity !== scope.actorIdentity) return;
      await openOrder?.(scope.orderId, { force: true, markSeen: false });
      await refreshOrders?.({ background: true });
      if (local.code === 'ECOMMERCE_LOCAL_NOT_PRESENT') {
        showMessageModal(`Venta conciliada. Folio original ${result.saleFolio}. Esta terminal no tiene registro local del intento.`, null, { type: 'info' });
        return;
      }
      if (!local.success) {
        const pending = local.code === 'ECOMMERCE_CLOUD_PROJECTION_PENDING'
          ? 'Falta aplicar la venta en esta terminal.' : 'Falta verificar el cierre de la pestaña en esta terminal.';
        showMessageModal(`Venta conciliada. Folio original ${result.saleFolio}. ${pending} No vuelvas a cobrar.`, null, { type: 'warning' });
        return;
      }
      showMessageModal(`Venta existente conciliada con el pedido. Folio original ${result.saleFolio}. No se repitieron efectos financieros ni de inventario.`, null, { type: 'success' });
    } finally {
      setPosAction((current) => current?.orderId === scope.orderId ? null : current);
    }
  };

  return (
    <main ref={loading ? undefined : operationalSurface} className="ecommerce-orders-page">
      <OrdersInbox
        loading={loading}
        refreshing={refreshing}
        error={error}
        orders={orders}
        visibleOrders={visibleOrders}
        refreshOrders={refreshOrders}
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        filter={filter}
        handleFilter={handleFilter}
        counts={counts}
        totalCount={totalCount}
        mobileGroups={mobileGroups}
        mobileGroup={mobileGroup}
        handleMobileGroup={handleMobileGroup}
        expandedMobileGroups={expandedMobileGroups}
        handleToggleMobileExpanded={handleToggleMobileExpanded}
        handleOpenOrder={handleOpenOrder}
        pagination={pagination}
        handlePageChange={handlePageChange}
      />

      <OrderDetail
        order={selectedOrder}
        loading={selectedLoading}
        error={selectedError}
        actionLoading={actionLoading}
        posActionLoading={posAction && posAction.orderId === selectedOrder?.id ? posAction.type : null}
        financialVerification={scopedFinancialVerification}
        financialVerificationStale={financialVerificationStale}
        financialVerificationLoading={financialVerificationLoadingOrderId === selectedOrder?.id}
        onVerifyFinancialState={handleVerifyFinancialState}
        canPrepareInPos={canPrepareInPos}
        isAdmin={isAdmin}
        showCashPreparationHint={showCashPreparationHint}
        prepareButtonRef={prepareButtonRef}
        onClose={handleCloseDetail}
        onAccept={() => {
          if (!selectedLoading && !actionLoading) setDialogMode('accept');
        }}
        onRevalidateStock={handleRevalidateStock}
        onReject={() => {
          if (!selectedLoading && !actionLoading) setDialogMode('reject');
        }}
        onPrepare={handlePrepareInPos}
        onRestoreLocalConfirmation={handleRestoreLocalConfirmation}
        onProtectExpiredReview={handleProtectExpiredHistoricalReview}
        onRestoreReview={handleRestoreReview}
        onReconcileFinancialSale={handleReconcileFinancialSale}
        onRelease={handleReleaseDraft}
        onFulfillmentTerminalSuccess={handleFulfillmentTerminalSuccess}
      />

      {dialogMode && selectedOrder && !selectedLoading && (
        <ActionDialog
          mode={dialogMode}
          orderCode={selectedOrder.code}
          busy={Boolean(actionLoading)}
          onCancel={() => setDialogMode(null)}
          onConfirm={handleConfirmAction}
        />
      )}

      {cashPreparationDialog && (
        <EcommerceCashPreparationDialog
          stage={cashPreparationDialog.stage}
          onStartOpening={handleStartCashOpening}
          onCancel={() => { if (!cashOpeningActionRef.current) clearCashPreparationDialog(); }}
          onConfirmOpening={handleConfirmCashOpening}
          openingBusy={cashOpeningBusy}
          suggestedAmount={caja.aperturaPendiente?.montoSugerido || '0'}
          hasSuggestedAmount={Boolean(caja.aperturaPendiente?.referenceAvailable
            || (!caja.isCloudCash && caja.aperturaPendiente?.ultimaCajaId))}
          referenceLabel={caja.isCloudCash
            ? 'Fondo declarado en el cierre anterior'
            : 'Fondo sugerido por el cierre anterior'}
          responsibleName={caja.cashActor?.responsibleName || caja.cashActor?.displayName || ''}
          lockResponsible={Boolean(caja.cashActor?.isStaff)}
          readOnly={Boolean(caja.isCloudCashReadOnly)}
          requirePhysicalCount={Boolean(caja.isCloudCash)}
        />
      )}
    </main>
  );
}
