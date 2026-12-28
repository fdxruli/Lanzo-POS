import { Suspense, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { X } from 'lucide-react';
import { ADMIN_ROUTE_PATHS, isAdminNotFoundPath } from '../../router/adminRoutePaths';
import GlobalToaster from './GlobalToaster';
import Navbar from './Navbar';
import useMobileNavCollapse from '../../hooks/useMobileNavCollapse';
import Ticker from './Ticker';
import MessageModal from '../common/MessageModal';
import DataSafetyModal from '../common/DataSafetyModal';
import PostDowngradeRecoveryBanner from '../common/PostDowngradeRecoveryBanner';
import CloudProtocolUpdateNotice from '../common/CloudProtocolUpdateNotice';
import AdminRouteRecoveryRegion from '../common/AdminRouteRecoveryRegion';
import EcommerceOrdersRuntime from '../ecommerce/orders/EcommerceOrdersRuntime';
import EcommercePublishedStockAlertRuntime from '../ecommerce/EcommercePublishedStockAlertRuntime';
import EcommerceCatalogSyncRuntime from '../ecommerce/EcommerceCatalogSyncRuntime';
import LocalInventoryOperationalAlertsRuntime from '../inventory/LocalInventoryOperationalAlertsRuntime';
import { useStatsStore } from '../../store/useStatsStore';
import { useSalesStore } from '../../store/useSalesStore';
import { useInventoryCatalogStore } from '../../store/useInventoryCatalogStore';
import { useAppStore } from '../../store/useAppStore';
import { useOrderStore } from '../../store/useOrderStore';
import Logger from '../../services/Logger';
import {
  GLOBAL_ALERT,
  hasAcknowledgedGlobalAlert,
  isGlobalAlertEligible,
} from '../../config/botContext';
import {
  hasAcknowledgedDataSafety,
  isDataSafetyModalEligible,
} from '../../utils/noticePolicy';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { db, STORES } from '../../services/db/dexie';
import { getAvailableStock } from '../../services/db/utils';
import { getSortedBatchesForProduct } from '../../services/sales/inventoryFlow';
import { isCommercialVariantProduct } from '../../services/products/commercialVariants';
import {
  registerActorOperationalActiveOrders,
  registerActorOperationalOrderStore
} from '../../services/auth/actorOperationalHandoff';
import { canReadSalesReports } from '../../services/auth/salesPermissionPolicy';
import { useActorRuntimeSnapshot } from '../../services/auth/useActorRuntimeSnapshot';
import { evaluateActorAccess } from '../../services/auth/actorAccessPolicy';
import { getLicenseStatusPresentation } from '../../utils/licenseStatusPresentation';
import { isValidBusinessTimezone } from '../../utils/layawayCalendar';
import { createOptionalAdminLazy } from '../../pwa/adminOptionalLazy';
import { BotScreenProvider } from '../../hooks/useBotScreenContext';
import {
  cancelGlobalShellToolFeedback,
  consumeGlobalShellToolRequest,
  createGlobalShellToolContext,
  focusGlobalShellLauncher,
  getGlobalShellToolsSnapshot,
  reconcileGlobalShellToolContext,
  setGlobalShellAssistantAvailability,
  subscribeGlobalShellTools,
  GLOBAL_SHELL_TOOLS
} from '../common/globalShellTools';
import './Layout.css';

registerActorOperationalActiveOrders({ useActiveOrders, db, STORES });
registerActorOperationalOrderStore({
  useOrderStore,
  useActiveOrders,
  db,
  STORES,
  getAvailableStock,
  getSortedBatchesForProduct,
  isCommercialVariantProduct
});

const AssistantBot = createOptionalAdminLazy(
  () => import('../common/AssistantBot'),
  {
    surfaceName: 'AssistantBot',
    onAvailabilityChange: setGlobalShellAssistantAvailability
  }
);

function GlobalShellToolFeedback({ context }) {
  const shellTools = useSyncExternalStore(
    subscribeGlobalShellTools,
    getGlobalShellToolsSnapshot,
    getGlobalShellToolsSnapshot
  );
  const request = shellTools.request;
  const requestMatches = request?.tool === GLOBAL_SHELL_TOOLS.assistant
    && request.actorScopeKey === context.actorScopeKey
    && request.routeKey === context.routeKey;
  const feedback = shellTools.feedback?.actorScopeKey === context.actorScopeKey
    && shellTools.feedback?.routeKey === context.routeKey
    ? shellTools.feedback
    : null;

  if (!requestMatches && !feedback) return null;

  return (
    <aside className="global-shell-tool-feedback" role="status" aria-live="polite">
      <span>
        {requestMatches
          ? 'Abriendo Lanzó Bot…'
          : 'Lanzó Bot no está disponible temporalmente. El resto del POS sigue disponible.'}
      </span>
      {requestMatches ? (
        <button
          type="button"
          className="ui-button ui-button--ghost"
          onClick={() => {
            consumeGlobalShellToolRequest(request.id, GLOBAL_SHELL_TOOLS.assistant);
            focusGlobalShellLauncher(GLOBAL_SHELL_TOOLS.assistant);
          }}
        >
          Cancelar apertura
        </button>
      ) : (
        <button
          type="button"
          className="ui-button ui-button--ghost"
          aria-label="Cerrar aviso de Lanzó Bot"
          onClick={() => cancelGlobalShellToolFeedback(feedback.id)}
        >
          Cerrar
        </button>
      )}
    </aside>
  );
}

function LayoutContent() {
  const loadStats = useStatsStore((state) => state.loadStats);
  const loadProducts = useInventoryCatalogStore((state) => state.loadInitialProducts);
  const loadSales = useSalesStore((state) => state.loadRecentSales);
  const reconcileOrphanedOrders = useActiveOrders((state) => state.reconcileOrphanedOrders);
  const showAssistantBot = useAppStore((state) => state.showAssistantBot);
  const showTicker = useAppStore((state) => state.showTicker);
  const licenseStatus = useAppStore((state) => state.licenseStatus);
  const gracePeriodEnds = useAppStore((state) => state.gracePeriodEnds);
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const companyProfile = useAppStore((state) => state.companyProfile);
  const currentDeviceRole = useAppStore((state) => state.currentDeviceRole);
  const currentAdminUser = useAppStore((state) => state.currentAdminUser);
  const currentStaffUser = useAppStore((state) => state.currentStaffUser);
  const actorRuntime = useActorRuntimeSnapshot();
  const canReadReports = canReadSalesReports(actorRuntime);
  const location = useLocation();
  const { pathname } = location;
  const { isCollapsed: isMobileNavCollapsed, expand: expandMobileNav } = useMobileNavCollapse(pathname);
  const [noticeRevision, setNoticeRevision] = useState(0);
  const [dismissedTimezoneNoticeKey, setDismissedTimezoneNoticeKey] = useState(null);
  const isPosPage = pathname === '/';
  const isNotFoundPage = isAdminNotFoundPath(pathname);
  const isAboutPage = pathname === '/acerca-de';
  const needsBusinessTimezone = !isNotFoundPage && companyProfile?.license_key
    && companyProfile.license_key === licenseDetails?.license_key
    && !isValidBusinessTimezone(companyProfile.timezone)
    && evaluateActorAccess({ runtimeSnapshot: actorRuntime, currentDeviceRole, currentAdminUser }).isAdmin;
  const timezoneNoticeScopeKey = needsBusinessTimezone
    ? JSON.stringify([companyProfile.license_key, actorRuntime.sessionId])
    : null;
  const showBusinessTimezoneNotice = needsBusinessTimezone
    && dismissedTimezoneNoticeKey !== timezoneNoticeScopeKey;
  const globalShellToolContext = useMemo(
    () => createGlobalShellToolContext(actorRuntime, location.pathname, location.search),
    [actorRuntime, location.pathname, location.search]
  );
  const assistantEnabled = actorRuntime.status === 'granted' && showAssistantBot;

  useEffect(() => {
    reconcileGlobalShellToolContext({
      ...globalShellToolContext,
      assistantEnabled,
      isSuppressed: isNotFoundPage
    });
  }, [globalShellToolContext, assistantEnabled, isNotFoundPage]);

  const effectiveLicenseStatus = getLicenseStatusPresentation({
    ...licenseDetails,
    grace_period_ends: licenseDetails?.grace_period_ends || gracePeriodEnds || null
  }, new Date(), { licenseStatus }).status;
  const isLicenseCritical = (
    effectiveLicenseStatus === 'grace_period' ||
    effectiveLicenseStatus === 'expired' ||
    effectiveLicenseStatus === 'locked_renewal'
  );
  const shouldShowTicker = !isAboutPage && (showTicker || isLicenseCritical);
  const dataSafetyEligible = isDataSafetyModalEligible({
    licenseDetails,
    currentDeviceRole,
    currentStaffUser,
    acknowledged: hasAcknowledgedDataSafety(),
  });
  const globalAlertEligible = !dataSafetyEligible && isGlobalAlertEligible(GLOBAL_ALERT, {
    licenseDetails,
    acknowledged: hasAcknowledgedGlobalAlert(GLOBAL_ALERT),
  });

  useEffect(() => {
    const handleDataSafetyAcknowledged = () => setNoticeRevision((revision) => revision + 1);
    window.addEventListener('lanzo-data-safety-acknowledged', handleDataSafetyAcknowledged);
    return () => window.removeEventListener('lanzo-data-safety-acknowledged', handleDataSafetyAcknowledged);
  }, []);

  // La lectura de localStorage anterior a este punto es deliberada: sólo
  // recalcula la política de avisos después del evento de acknowledgment.
  void noticeRevision;

  useEffect(() => {
    window.scrollTo(0, 0);
    const contentWrapper = document.querySelector('.content-wrapper');
    const pageContainer = document.querySelector('.page-container');
    if (contentWrapper) contentWrapper.scrollTo(0, 0);
    if (pageContainer) pageContainer.scrollTo(0, 0);
  }, [pathname]);

  useEffect(() => {
    const initializeData = async () => {
      Logger.log('🚀 Inicializando stores modulares y auditoría...');

      try {
        const result = await reconcileOrphanedOrders();
        if (result?.count > 0) {
          Logger.warn(`${result.count} órdenes inactivas requieren revisión manual.`);
        }
        if (result?.recovered > 0) {
          Logger.warn(`${result.recovered} órdenes ocultas se restauraron al listado de mesas.`);
        }
        if (result?.repairedBatchParents > 0) {
          Logger.warn(`${result.repairedBatchParents} productos se resincronizaron desde sus lotes.`);
        }
      } catch (error) {
        Logger.error('Fallo durante la reconciliación de órdenes:', error);
      }

      loadProducts();
    };

    initializeData();
  }, [loadProducts, reconcileOrphanedOrders]);

  useEffect(() => {
    if (!canReadReports) return;
    loadStats();
    loadSales();
  }, [canReadReports, loadSales, loadStats]);

  return (
    <div className={`app-layout ${isNotFoundPage ? 'app-layout--not-found' : ''} ${isMobileNavCollapsed ? 'app-layout--mobile-nav-collapsed' : ''}`.trim()}>
      <GlobalToaster />

      <LocalInventoryOperationalAlertsRuntime />
      <Navbar isSuppressed={isNotFoundPage} isMobileNavCollapsed={isMobileNavCollapsed} onExpandMobileNav={expandMobileNav} />
      <EcommerceOrdersRuntime />
      <EcommercePublishedStockAlertRuntime />
      <EcommerceCatalogSyncRuntime />

      <div className={`content-wrapper ${isPosPage ? 'content-wrapper--pos' : ''} ${isNotFoundPage ? 'content-wrapper--not-found' : ''}`.trim()}>
        <GlobalShellToolFeedback context={globalShellToolContext} />
        {shouldShowTicker && <Ticker isSuppressed={isNotFoundPage} criticalOnly={/^\/caja\/?$/i.test(pathname)} licenseCritical={isLicenseCritical} />}
        <PostDowngradeRecoveryBanner isSuppressed={isNotFoundPage} />
        <CloudProtocolUpdateNotice isSuppressed={isNotFoundPage} />
        {showBusinessTimezoneNotice && (
          <aside className="business-timezone-notice" aria-labelledby="business-timezone-notice-title">
            <div className="business-timezone-notice__copy">
              <h2 id="business-timezone-notice-title">Zona horaria pendiente</h2>
              <p>Configura la zona horaria de tu negocio. Es necesaria para algunas funciones que utilizan fechas y horarios</p>
            </div>
            <div className="business-timezone-notice__actions">
              <Link className="ui-button ui-button--ghost" to={`/${ADMIN_ROUTE_PATHS.settings}?tab=general`}>
                Ir a Configuración
              </Link>
              <button
                type="button"
                className="ui-button ui-button--ghost business-timezone-notice__dismiss"
                aria-label="Cerrar aviso"
                onClick={() => setDismissedTimezoneNoticeKey(timezoneNoticeScopeKey)}
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
          </aside>
        )}
        <div className={`page-container ${isPosPage ? 'page-container-pos' : ''} ${pathname.startsWith('/clientes') ? 'page-container-customers' : ''} ${isNotFoundPage ? 'page-container--not-found' : ''}`.trim()}>
          {isNotFoundPage ? (
            <Outlet />
          ) : (
            <AdminRouteRecoveryRegion>
              <Outlet />
            </AdminRouteRecoveryRegion>
          )}
        </div>
      </div>

      <MessageModal />
      <DataSafetyModal />

      {((actorRuntime.status === 'granted' && showAssistantBot) || globalAlertEligible) && (
        <Suspense fallback={null}>
          <AssistantBot
            key={actorRuntime.generation}
            enabled={showAssistantBot}
            reportsAllowed={canReadReports}
            globalAlertEligible={globalAlertEligible}
            isSuppressed={isNotFoundPage}
            showLauncher={false}
          />
        </Suspense>
      )}
    </div>
  );
}

export default function Layout() {
  return <BotScreenProvider><LayoutContent /></BotScreenProvider>;
}
