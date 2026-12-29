import { useId, useState, useMemo } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  CircleDollarSign,
  ListFilter,
  ReceiptText,
  Search,
  SlidersHorizontal,
  WalletCards
} from 'lucide-react';
import BusinessInstantValue from '../BusinessInstantValue';
import { saleMatchesReference } from '../../../services/sales/saleReference';
import {
  getCashMovementPresentation,
  hasNoCashEffect,
  isCashAdjustmentMovement,
  isCashMovementInflow,
  isCashMovementOutflow
} from './cashMovementPresentation';

const CajaMovementsList = ({ movimientos, historical = false, initialFilterType = 'todos', isCloudCash = false, businessTimezone = null, historyCoverage = null }) => {
  const movementIdPrefix = `caja-movements-${useId().replace(/:/g, '')}`;
  const containerId = `${movementIdPrefix}-container`;
  const titleId = `${movementIdPrefix}-title`;
  const listId = `${movementIdPrefix}-list`;
  const [filtroTipo, setFiltroTipo] = useState(initialFilterType);
  const [busqueda, setBusqueda] = useState('');

  const movimientosRender = useMemo(() => {
    let filtrados = movimientos;

    if (filtroTipo !== 'todos') {
      if (filtroTipo === 'entrada') {
        filtrados = filtrados.filter(isCashMovementInflow);
      } else if (filtroTipo === 'salida') {
        filtrados = filtrados.filter(isCashMovementOutflow);
      } else if (filtroTipo === 'ajuste') {
        filtrados = filtrados.filter(isCashAdjustmentMovement);
      } else if (filtroTipo === 'sin_efecto_efectivo') {
        filtrados = filtrados.filter(hasNoCashEffect);
      }
    }

    if (busqueda.trim()) {
      const busquedaLower = busqueda.toLowerCase().trim();
      filtrados = filtrados.filter(m => (
        String(m.concepto || '').toLowerCase().includes(busquedaLower)
        || saleMatchesReference(m.sale || m.metadata || m, busquedaLower)
      ));
    }

    return filtrados.map(mov => {
      const presentation = getCashMovementPresentation(mov, { historical });

      return {
        id: mov.id,
        concepto: presentation.title,
        secondaryReference: presentation.secondaryReference,
        paymentSummary: presentation.paymentSummary,
        salesChannel: presentation.salesChannel,
        monto: presentation.amount,
        occurredAt: mov.fecha || mov.created_at || null,
        actor: mov.actor || mov.actorName || mov.audit?.actor || null,
        origen: mov.origen || mov.source || mov.metadata?.source || (mov.cloudCash || isCloudCash ? 'cloud' : 'local'),
        staff: mov.staffUserId || mov.staff_user_id ? String(mov.staffUserId || mov.staff_user_id) : null,
        actorKey: mov.actorKey || mov.actor_key || null,
        badge: presentation.badge,
        tone: presentation.tone
      };
    });
  }, [movimientos, filtroTipo, busqueda, isCloudCash, historical]);

  const handleLimpiarFiltros = () => {
    setFiltroTipo('todos');
    setBusqueda('');
  };

  const hayFiltrosActivos = filtroTipo !== 'todos' || busqueda;

  return (
    <section id={containerId} className="ui-card ui-card--compact caja-card caja-movements-container" aria-labelledby={titleId}>
      <div className="section-header">
        <div className="section-heading">
          <span className="section-heading-icon" aria-hidden="true">
            <ReceiptText size={19} />
          </span>
          <div>
            <p className="section-eyebrow">{historical ? 'Solo lectura' : 'Actividad reciente'}</p>
            <h3 id={titleId} className="section-title">{historical ? 'Movimientos del turno cerrado' : 'Movimientos del turno'}</h3>
          </div>
        </div>
        <span className="ui-badge ui-badge--neutral items-count">{movimientosRender.length} de {movimientos.length}</span>
      </div>

      <div className="filters-bar">
        <label className="filter-control">
          <ListFilter size={17} aria-hidden="true" />
          <select value={filtroTipo} onChange={(e) => setFiltroTipo(e.target.value)} className="filter-select" aria-label="Filtrar por tipo de movimiento">
            <option value="todos">Todos</option>
            <option value="entrada">Entradas de efectivo</option>
            <option value="salida">Salidas de efectivo</option>
            <option value="ajuste">Ajustes</option>
            <option value="sin_efecto_efectivo">Sin movimiento de efectivo</option>
          </select>
        </label>

        <label className="search-control">
          <Search size={17} aria-hidden="true" />
          <input
            type="text"
            placeholder="Buscar por V-, EC-, cliente o método..."
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            className="search-input"
            aria-label="Buscar movimientos por concepto"
          />
        </label>

        {hayFiltrosActivos && (
          <button type="button" onClick={handleLimpiarFiltros} className="ui-button ui-button--ghost ui-button--sm btn-clear-filters">
            <SlidersHorizontal size={16} aria-hidden="true" />
            Limpiar
          </button>
        )}
      </div>

      <div id={listId} className="movements-list">
        {historical && historyCoverage?.complete === false && (
          <p className="cash-history-status__detail" role="status">
            {historyCoverage.message || 'Consulta parcial. Se muestran los movimientos disponibles; pueden faltar registros.'}
          </p>
        )}
        {movimientosRender.length === 0 ? (
          <div className="ui-empty-state empty-state">
            <ReceiptText className="empty-state-icon" size={30} aria-hidden="true" />
            <p>{movimientos.length === 0
              ? historical && historyCoverage?.complete === false
                ? 'No se pudo confirmar si este turno tiene movimientos. La consulta es parcial.'
                : 'No hay movimientos registrados.'
              : 'No se encontraron movimientos con los filtros actuales.'}</p>
          </div>
        ) : (
          movimientosRender.map(mov => (
            <div key={mov.id} className={`movement-item movement-${mov.tone}`}>
              <span className="movement-icon" aria-hidden="true">
                {mov.tone === 'negative' || mov.tone === 'warning' ? (
                  <ArrowUpRight size={18} />
                ) : mov.tone === 'card' ? (
                  <WalletCards size={18} />
                ) : mov.tone === 'positive' ? (
                  <ArrowDownLeft size={18} />
                ) : (
                  <CircleDollarSign size={18} />
                )}
              </span>
              <div className="movement-header">
                <span className="movement-title">{mov.concepto}</span>
                <span className="movement-amount">{mov.monto}</span>
                <div className="movement-details">
                  {mov.secondaryReference && <small className="movement-reference-secondary">{mov.secondaryReference}</small>}
                  {mov.paymentSummary && <small className="movement-payment-summary">{mov.paymentSummary}</small>}
                  <small className="movement-timestamp">Fecha y hora: <BusinessInstantValue value={mov.occurredAt} timeZone={businessTimezone} /></small>
                  {mov.actor && <small>Responsable: {mov.actor}</small>}
                  {mov.badge && <span className="ui-badge ui-badge--neutral ui-badge--sm movement-badge">{mov.badge}</span>}
                  {mov.salesChannel === 'ecommerce' && <span className="ui-badge ui-badge--info ui-badge--sm movement-badge">Ecommerce</span>}
                </div>
                {(mov.staff || mov.actorKey || mov.origen) && (
                  <details className="movement-technical-details">
                    <summary>Detalles</summary>
                    <div className="movement-technical-meta">
                      {mov.origen && <small>Origen: {mov.origen}</small>}
                      {(mov.staff || mov.actorKey) && (
                        <details className="movement-support-identifiers">
                          <summary>Identificadores para soporte</summary>
                          {mov.staff && <small>ID de personal: {mov.staff}</small>}
                          {mov.actorKey && <small>Clave interna de actor: {mov.actorKey}</small>}
                        </details>
                      )}
                     </div>
                  </details>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
};

export default CajaMovementsList;
