import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock3,
  FileDown,
  MapPin,
  Pencil,
  Printer,
  Save,
  ShieldCheck,
  UserRound,
  WalletCards
} from 'lucide-react';
import { Money } from '../../../utils/moneyMath';
import { resolveCashSessionAmounts } from '../../../services/cajaProjection';
import { hasHistoricalIntegrityWarning } from '../../../services/layawayFinancialProjection';
import { formatBusinessInstant } from '../../../utils/businessTime';
import { formatCurrencyMXN } from '../../../utils/formatCurrencyMXN';
import { getCashSessionStationLabel } from '../../../services/cash/businessCashSummary';
import BusinessInstantValue from '../BusinessInstantValue';

const formatMoney = (value) => formatCurrencyMXN(Money.toNumber(value ?? 0), 'Dato no disponible');

const CajaStatusCard = ({
  cajaActual,
  totalesTurno,
  excesoLiquidez,
  porcentajeLiquidez,
  lastSyncTime,
  lastActivity,
  CAJA_CONFIG,
  isBackupLoading,
  isCloudCash = false,
  isReadOnly = false,
  balancePending = false,
  showReadOnlyStatus = true,
  cashActor = null,
  businessTimezone = null,
  onEditarFondoInicial,
  onBackup,
  onReporte,
  onResumen,
  onImprimir
}) => {
  const cashAmounts = cajaActual
    ? resolveCashSessionAmounts(cajaActual, totalesTurno, { isCloudCash })
    : null;

  const cashAwaitingVerification = ['cloud_unavailable', 'cloud_conflict'].includes(cashAmounts?.source);
  const pendingCloud = isCloudCash && (isReadOnly || balancePending || cashAwaitingVerification);
  const cachedCloudCash = cashAmounts?.source === 'cloud_aggregate' && pendingCloud;
  const hasExpectedCashAmount = cashAmounts?.totalTeorico !== null
    && cashAmounts?.totalTeorico !== undefined
    && cashAmounts?.totalTeorico !== '';
  const totalEnCajaSafe = hasExpectedCashAmount ? Money.init(cashAmounts.totalTeorico) : null;
  const entradasTotalesSafe = Money.init(cashAmounts?.entradasEfectivo || 0);
  const ventasTurnoSafe = Money.init(cashAmounts?.ventasContado || 0);
  const abonosTurnoSafe = Money.init(cashAmounts?.abonosFiado || 0);
  const salidasTotalesSafe = Money.init(cashAmounts?.salidasEfectivo || 0);
  const openedAt = cajaActual?.fecha_apertura || cajaActual?.opened_at || null;
  const reconciliation = cashAmounts?.reconciliation || null;
  const unlinkedTechnicalPaymentsCount = Number(reconciliation?.unlinkedTechnicalPayments?.length || 0);
  const missingCashMovementRecords = reconciliation?.paymentsWithMissingCashMovementRecord || [];
  const missingCashMovementRecordsAmount = missingCashMovementRecords.reduce(
    (total, item) => Money.add(total, item.amount || 0),
    Money.init(0)
  );
  const invalidCashMovementLinks = reconciliation?.paymentsWithInvalidCashMovementLink || [];
  const hasIntegrityWarning = Boolean(reconciliation && hasHistoricalIntegrityWarning(reconciliation));

  const liquidityLevel = porcentajeLiquidez >= 100
    ? 'danger'
    : porcentajeLiquidez >= 70
      ? 'warning'
      : 'safe';
  const maxCashThreshold = CAJA_CONFIG?.MAX_CASH_THRESHOLD || 0;
  const responsibleName = cajaActual?.responsable_apertura
    || cajaActual?.responsibleName
    || cashActor?.responsibleName
    || cashActor?.displayName;

  return (
    <section className="ui-card ui-card--compact caja-card status-card" aria-labelledby="cash-total-title">
      <div className="status-ribbon">
        <div className="status-ribbon-main">
          <div className="status-badges">
            <span className={pendingCloud ? 'ui-badge ui-badge--info status-badge' : 'ui-badge ui-badge--success status-badge open'}>
              <span className="status-badge-dot" aria-hidden="true" />
              {pendingCloud ? 'Turno abierto' : 'Turno activo'}
            </span>
          </div>
        </div>
      </div>

      <div className="cash-hero">
        <div className="cash-hero-heading">
          <span className="cash-hero-icon" aria-hidden="true">
            <WalletCards size={22} />
          </span>
          <div>
            <p className="cash-hero-eyebrow">{pendingCloud ? 'Mi caja · saldo por confirmar' : 'Mi caja · disponible en este turno'}</p>
            <h2 id="cash-total-title">{cachedCloudCash ? 'Último saldo Cloud disponible' : 'Efectivo teórico de mi caja'}</h2>
          </div>
        </div>

        {cashAwaitingVerification ? (
          <p role="status">
            {cashAmounts?.source === 'cloud_conflict'
              ? 'El importe esperado recibido de Cloud es contradictorio. Saldo no disponible hasta verificar.'
              : 'Cloud no devolvió un importe esperado verificable. Saldo no disponible.'}
          </p>
        ) : (
          <>
            <strong className="cash-hero-amount">
              {totalEnCajaSafe ? formatMoney(totalEnCajaSafe) : 'No disponible'}
            </strong>
            {cashAmounts?.source === 'cloud_aggregate' ? (
              <p className="cash-hero-source" role="status">
                {isReadOnly || balancePending
                  ? 'Último saldo Cloud disponible; pendiente de verificación.'
                  : 'Efectivo esperado recibido de Cloud.'}
              </p>
            ) : cashAmounts?.source?.startsWith('local_') ? (
              <p className="cash-hero-source">Importe calculado con datos locales.</p>
            ) : null}
            {hasExpectedCashAmount && (
              <div className="liquidity-progress">
                <div className="liquidity-header">
                  <span>% del límite sugerido de efectivo</span>
                  <strong className={`liquidity-value ${liquidityLevel}`}>
                    {porcentajeLiquidez.toFixed(1)}%
                  </strong>
                </div>
                <div
                  className="liquidity-bar"
                  role="progressbar"
                  aria-label="% del límite sugerido de efectivo"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  aria-valuenow={Math.min(Math.round(porcentajeLiquidez), 100)}
                >
                  <div
                    className={`liquidity-fill ${liquidityLevel}`}
                    style={{ '--liquidity-width': `${Math.min(porcentajeLiquidez, 100)}%` }}
                  />
                </div>
                <p className="liquidity-limit">
                  Límite sugerido: {formatMoney(maxCashThreshold)}
                </p>
              </div>
            )}
          </>
        )}
      </div>

      <div className="status-meta" aria-label="Datos del turno">
        <span><MapPin size={14} aria-hidden="true" />Estación: {getCashSessionStationLabel(cajaActual)}</span>
        {responsibleName && <span><UserRound size={14} aria-hidden="true" />Responsable: {responsibleName}</span>}
        <span><Clock3 size={14} aria-hidden="true" />Fecha y hora de apertura: <BusinessInstantValue
          value={openedAt}
          timeZone={businessTimezone}
          missingText="Fecha de apertura no disponible"
          invalidText="Fecha de apertura inválida"
          futureText="Fecha de apertura inconsistente"
        /></span>
        {lastSyncTime && <span><Activity size={14} aria-hidden="true" />Sincronización: {formatBusinessInstant(lastSyncTime, businessTimezone, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>}
        {lastActivity && <span className="activity-indicator">Actividad reciente: {formatBusinessInstant(lastActivity, businessTimezone, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>}
      </div>

      {(isReadOnly || (!cashAwaitingVerification && (excesoLiquidez || porcentajeLiquidez >= 70))) && (
        <div className="status-badges status-alerts" aria-label="Alertas de Caja">
          {isReadOnly && showReadOnlyStatus && <span className="ui-badge ui-badge--warning status-badge warning"><ShieldCheck size={14} aria-hidden="true" />Solo consulta</span>}
          {!cashAwaitingVerification && excesoLiquidez && (
            <span className="ui-badge ui-badge--danger status-badge danger" title={`Excede el límite sugerido de ${formatMoney(maxCashThreshold)}`}>
              <AlertTriangle size={14} aria-hidden="true" />Exceso de liquidez
            </span>
          )}
          {!cashAwaitingVerification && !excesoLiquidez && porcentajeLiquidez >= 70 && (
            <span className="ui-badge ui-badge--warning status-badge warning" title={`Alcanzaste el ${porcentajeLiquidez.toFixed(0)}% del límite sugerido`}>
              <AlertTriangle size={14} aria-hidden="true" />{porcentajeLiquidez.toFixed(0)}% del límite
            </span>
          )}
        </div>
      )}

      {hasIntegrityWarning && (
        <div className="ui-alert ui-alert--warning caja-integrity-warning" role="alert">
          <div className="caja-integrity-warning__heading">
            <AlertTriangle size={19} aria-hidden="true" />
            <div>
              <strong>Advertencia de integridad histórica</strong>
              <p>Hay información histórica de caja que requiere atención. Los valores financieros no fueron modificados.</p>
            </div>
          </div>
          <div className="caja-integrity-warning__summary">
            {unlinkedTechnicalPaymentsCount > 0 && (
              <span>Pagos sin vínculo técnico: {unlinkedTechnicalPaymentsCount} por {formatMoney(reconciliation.unlinkedTechnicalPaymentsAmount)}</span>
            )}
            {missingCashMovementRecords.length > 0 && (
              <span>Pagos con movimiento de Caja no localizado: {missingCashMovementRecords.length} por {formatMoney(missingCashMovementRecordsAmount)}</span>
            )}
            {invalidCashMovementLinks.length > 0 && (
              <span>Pagos con vínculo de Caja inválido: {invalidCashMovementLinks.length} por {formatMoney(reconciliation.paymentsWithInvalidCashMovementLinkAmount)}</span>
            )}
            {Number(reconciliation.probableLegacyCashBackingAmount || 0) > 0 && (
              <span>Probable respaldo en movimientos históricos: {formatMoney(reconciliation.probableLegacyCashBackingAmount)}</span>
            )}
            {Number(reconciliation.unverifiedHistoricalPaymentsAmount || 0) > 0 && (
              <strong>Monto sin respaldo verificable: {formatMoney(reconciliation.unverifiedHistoricalPaymentsAmount)}</strong>
            )}
          </div>
        </div>
      )}

      <details className="caja-disclosure caja-breakdown-disclosure">
        <summary>Ver desglose del turno</summary>
        <div className="caja-disclosure__body">
          <div className="cash-breakdown" aria-label="Desglose del efectivo">
            <div className="cash-metric">
              <div className="cash-metric-label">
                <span>Fondo inicial</span>
                <button type="button"
                  className="btn-icon-small"
                  onClick={onEditarFondoInicial}
                  title="Corregir fondo inicial calculado"
                  aria-label="Editar fondo inicial"
                  disabled={isReadOnly || isBackupLoading}
                >
                  <Pencil size={15} aria-hidden="true" />
                </button>
              </div>
              <strong className="amount neutral">
                {formatMoney(cashAmounts?.fondoInicial || 0)}
              </strong>
            </div>

            <div className="cash-metric">
              <span className="cash-metric-label">Ventas en efectivo</span>
              <strong className="amount positive">
                + {formatMoney(ventasTurnoSafe)}
              </strong>
            </div>

            {abonosTurnoSafe.gt(0) && (
              <div className="cash-metric">
                <span className="cash-metric-label">Abonos</span>
                <strong className="amount warning">
                  + {formatMoney(abonosTurnoSafe)}
                </strong>
              </div>
            )}

            {reconciliation ? (
              <>
                <div className="cash-metric">
                  <span className="cash-metric-label">Cobros de apartados respaldados por Caja</span>
                  <strong className="amount warning">+ {formatMoney(reconciliation.layawayCashCollected ?? reconciliation.layawayPaymentsCollected)}</strong>
                </div>
                <div className="cash-metric">
                  <span className="cash-metric-label">Cobros de clientes / fiado</span>
                  <strong className="amount positive">+ {formatMoney(reconciliation.customerCreditCollections)}</strong>
                </div>
                <div className="cash-metric">
                  <span className="cash-metric-label">Entradas manuales y ajustes</span>
                  <strong className="amount positive">+ {formatMoney(Money.add(reconciliation.manualEntries, reconciliation.positiveAdjustments))}</strong>
                </div>
              </>
            ) : (
              <div className="cash-metric">
                <span className="cash-metric-label">Entradas</span>
                <strong className="amount positive">+ {formatMoney(entradasTotalesSafe)}</strong>
              </div>
            )}

            <div className="cash-metric">
              <span className="cash-metric-label">Salidas</span>
              <strong className="amount negative">
                - {formatMoney(salidasTotalesSafe)}
              </strong>
            </div>
          </div>

          {reconciliation && (
            <div className="cash-breakdown" aria-label="Conciliación de ingresos">
              <p className="cash-breakdown-heading">Conciliación de ingresos</p>
              <div className="cash-metric"><span className="cash-metric-label">Ventas reconocidas</span><strong className="amount positive">{formatMoney(reconciliation.recognizedSales)}</strong></div>
              <div className="cash-metric"><span className="cash-metric-label">Apartados entregados</span><strong className="amount positive">{formatMoney(reconciliation.layawayCompletedRevenue)}</strong></div>
              <div className="cash-metric"><span className="cash-metric-label">Anticipos pendientes</span><strong className="amount warning">{formatMoney(reconciliation.layawayPendingAdvances)}</strong></div>
              <div className="cash-metric"><span className="cash-metric-label">Ganancia bruta reconocida (apartados)</span><strong className="amount positive">{formatMoney(reconciliation.layawayCompletedGrossProfit)}</strong></div>
              <div className="cash-metric"><span className="cash-metric-label">Diferencia sin clasificar</span><strong className="amount neutral">{formatMoney(reconciliation.unclassifiedDifference)}</strong></div>
              {hasIntegrityWarning && (
                <details className="caja-subdisclosure">
                  <summary>Ver detalles técnicos de integridad</summary>
                  <div className="caja-integrity-details" role="status">
                    {unlinkedTechnicalPaymentsCount > 0 && <span>Pagos sin vínculo técnico: {unlinkedTechnicalPaymentsCount} por {formatMoney(reconciliation.unlinkedTechnicalPaymentsAmount)}</span>}
                    {missingCashMovementRecords.length > 0 && <span>Pagos con movimiento de Caja no localizado: {missingCashMovementRecords.length} por {formatMoney(missingCashMovementRecordsAmount)}</span>}
                    {invalidCashMovementLinks.length > 0 && <span>Pagos con vínculo de Caja inválido: {invalidCashMovementLinks.length} por {formatMoney(reconciliation.paymentsWithInvalidCashMovementLinkAmount)}</span>}
                    {Number(reconciliation.probableLegacyCashBackingAmount || 0) > 0 && <span>Probable respaldo en movimientos históricos: {formatMoney(reconciliation.probableLegacyCashBackingAmount)}</span>}
                    {Number(reconciliation.unverifiedHistoricalPaymentsAmount || 0) > 0 && <strong>Monto sin respaldo verificable: {formatMoney(reconciliation.unverifiedHistoricalPaymentsAmount)}</strong>}
                    <span>Los movimientos históricos no fueron modificados ni vinculados automáticamente.</span>
                  </div>
                </details>
              )}
            </div>
          )}
        </div>
      </details>

      <details className="caja-disclosure status-utilities-disclosure">
        <summary>Más herramientas</summary>
        <div className="status-utilities" aria-label="Utilidades de caja">
          <button type="button" className="ui-button ui-button--primary utility-button utility-button-primary" onClick={onBackup} disabled={isBackupLoading} title="Guardar copia de seguridad ahora">
            {isBackupLoading ? <><span className="spinner-small" aria-hidden="true" /><span>Respaldo</span></> : <><Save size={17} aria-hidden="true" /><span>Respaldo</span></>}
          </button>
          <button type="button" className="ui-button ui-button--neutral utility-button" onClick={onReporte} disabled={isBackupLoading || !onReporte} title="Descargar reporte del turno en CSV">
            <FileDown size={17} aria-hidden="true" /><span>Reporte</span>
          </button>
          <button type="button" className="ui-button ui-button--neutral utility-button" onClick={onResumen} disabled={isBackupLoading || !onResumen} title="Ver resumen estadístico del turno">
            <BarChart3 size={17} aria-hidden="true" /><span>Resumen</span>
          </button>
          <button type="button" className="ui-button ui-button--neutral utility-button" onClick={onImprimir} disabled={isBackupLoading} title="Imprimir vista actual de Caja" aria-label="Imprimir vista actual de Caja">
            <Printer size={17} aria-hidden="true" /><span>Imprimir vista actual</span>
          </button>
        </div>
      </details>
    </section>
  );
};

export default CajaStatusCard;
