import { startAdminResumeChecks } from './pwa/adminResumeChecks';
import { useActorRuntimeSnapshot } from './services/auth/useActorRuntimeSnapshot';
import { useLayoutEffect, useEffect, useCallback, useRef, lazy, Suspense, useState } from 'react';
import { Routes, Route, useLocation } from 'react-router-dom';
import { useAppStore } from './store/useAppStore';
import ErrorBoundary from './components/common/ErrorBoundary';
import AppBootRecovery from './components/common/AppBootRecovery';
import AdminLazyRouteRecoveryFallback from './components/common/AdminLazyRouteRecoveryFallback';
import NavigationGuard from './components/common/NavigationGuard';
import Logger from './services/Logger';
import { startCustomerCreditAutoHealLifecycle } from './services/db/customerCreditRepository';
import Layout from './components/layout/Layout';
import WelcomeModal from './components/common/WelcomeModal';
import StaffLoginModal from './components/common/StaffLoginModal';
import AdminLoginModal from './components/common/AdminLoginModal';
import AdminEnrollmentModal from './components/common/AdminEnrollmentModal';
import LicenseAccessChooser from './components/common/LicenseAccessChooser';
import LicenseChangeRequiredModal from './components/common/LicenseChangeRequiredModal';
import LocalTenantMismatchScreen from './components/common/LocalTenantMismatchScreen';
import RenewalModal from './components/common/RenewalModal';
import SetupModal from './components/common/SetupModal';
import PermissionRoute from './components/common/PermissionRoute';
import EcommercePortalRoute from './components/common/EcommercePortalRoute';
import { ROUTE_PERMISSIONS } from './services/auth/routePermissions';
import SettingsRoute from './components/common/SettingsRoute';
import SalesReportsRoute from './components/common/SalesReportsRoute';
import CommercialAIAgentsRoute from './components/ai/CommercialAIAgentsRoute';
import EcommerceOrdersRoute from './components/ecommerce/orders/EcommerceOrdersRoute';
import PosPage from './pages/PosPage';
import CajaPage from './pages/CajaPage';
import OrdersPage from './pages/OrderPage';
import ProductsPage from './pages/ProductsPage';
import CustomersPage from './pages/CustomersPage';
import DashboardPage from './pages/DashboardPage';
import SettingsPage from './pages/SettingsPage';
import AboutPage from './pages/AboutPage';
import { ADMIN_NOT_FOUND_ROUTE } from './router/adminNotFoundRoute';
import { ADMIN_ROUTE_ALIASES, ADMIN_ROUTE_PATHS, isAdminNotFoundPath } from './router/adminRoutePaths';
import { AdminRouteAlias } from './router/adminRouteAliases';
import ServerStatusBanner from './components/common/ServerStatusBanner';
import UpdatePrompt from './components/common/UpdatePrompt';
import InstallPrompt from './components/common/InstallPrompt';
import PersistenceWarningBanner from './components/common/PersistenceWarningBanner';
import BackupReminder from './components/common/BackupReminder';
import BackupRuntime from './components/common/BackupRuntime';
import TermsAndConditionsModal from './components/common/TermsAndConditionsModal';
import { isCloudPosSyncEnabled } from './services/sync/syncConstants';
import { fetchLegalPolicyState, isLegalPolicyPreviewEnabled } from './services/supabase';
import {
  prepareAdminLazyRoute,
  recoverAdminLazyRoute,
} from './pwa/adminLazyRouteRecovery';
import { createRecoveryContextGuard } from './services/diagnostics/recoveryContext';

const APP_BOOT_TIMEOUT_MS = 15_000;
const loadSupplierCatalogModule = () => import('./pages/SupplierCatalogPage.jsx');
const SupplierCatalogPageLazy = lazy(loadSupplierCatalogModule);

const lazyRetry = (importFn, componentName = 'Component') => (
  lazy(async () => {
    const isContextCurrent = createRecoveryContextGuard();
    try {
      await prepareAdminLazyRoute();
      return await importFn();
    } catch (error) {
      Logger.error(`Error cargando módulo ${componentName}:`, error);

      let recoveryResult = null;
      try {
        recoveryResult = isContextCurrent()
          ? await recoverAdminLazyRoute({ error, isContextCurrent })
          : { status: 'stale-context', reason: 'actor-or-tenant-context-changed' };
      } catch (recoveryError) {
        Logger.error(`Falló la recuperación automática de ${componentName}:`, recoveryError);
      }

      if (recoveryResult?.status === 'reloading') {
        return new Promise(() => {});
      }

      const staleContext = recoveryResult?.status === 'stale-context' || !isContextCurrent();
      const offline = recoveryResult?.status === 'offline' || navigator.onLine === false;
      Logger.error(`No se pudo recuperar automáticamente ${componentName}. Mostrando UI de actualización.`, {
        status: recoveryResult?.status || 'error'
      });

      return {
        default: () => (
          <AdminLazyRouteRecoveryFallback
            error={error}
            isContextCurrent={isContextCurrent}
            initialRecoveryStatus={staleContext ? 'blocked' : 'action_required'}
            initialResult={recoveryResult?.status}
            initiallyOffline={offline}
            initiallyStale={staleContext}
          />
        )
      };
    }
  })
);

function SupplierCatalogRouteGate() {
  const [online, setOnline] = useState(typeof navigator === 'undefined' || navigator.onLine !== false);
  const [route, setRoute] = useState({ status: 'loading', Component: null, moduleLoadStartedAt: 0, moduleAssetUrls: [] });
  const loadToken = useRef(0);
  const loadModule = useCallback(async () => {
    const token = ++loadToken.current;
    const moduleLoadStartedAt = globalThis.performance?.now?.() ?? 0;
    const existingPreloads = new Set(Array.from(document.querySelectorAll('link[rel="modulepreload"], link[rel="stylesheet"]'))
      .map((link) => link.href));
    setRoute({ status: 'loading', Component: null, moduleLoadStartedAt, moduleAssetUrls: [] });
    try {
      // Keep this literal dynamic import at the guarded route boundary. Vite
      // must emit the module as an optional chunk, never into the POS shell.
      const module = await loadSupplierCatalogModule();
      if (token !== loadToken.current) return;
      const moduleAssetUrls = Array.from(document.querySelectorAll('link[rel="modulepreload"], link[rel="stylesheet"]'))
        .map((link) => link.href).filter((href) => !existingPreloads.has(href));
      setRoute({ status: 'ready', Component: module.default, moduleLoadStartedAt, moduleAssetUrls });
    } catch {
      if (token !== loadToken.current) return;
      setRoute({ status: 'unavailable', Component: null, moduleLoadStartedAt, moduleAssetUrls: [] });
    }
  }, []);

  useEffect(() => {
    void loadModule();
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      loadToken.current += 1;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [loadModule]);

  if (route.status === 'ready' && route.Component) {
    return <SupplierCatalogPageLazy moduleLoadStartedAt={route.moduleLoadStartedAt} moduleAssetUrls={route.moduleAssetUrls} />;
  }
  if (route.status === 'loading') return <PageLoader />;
  return (
    <main className="ui-page supplier-catalog-page" aria-labelledby="supplier-offline-title">
      <section className="ui-card supplier-catalog-gate" role="alert">
        <h1 id="supplier-offline-title">Proveedores no preparado</h1>
        <p>{online
          ? 'No se pudieron cargar todos los recursos de Proveedores. Reintenta para preparar este módulo con conexión.'
          : 'Este módulo no está disponible en la caché offline de este dispositivo. Conéctate para preparar sus recursos opcionales; las listas locales siguen intactas.'}</p>
        <button type="button" className="btn btn-primary" disabled={!online} onClick={() => void loadModule()}>
          {online ? 'Reintentar preparación online' : 'Conéctate para preparar el módulo'}
        </button>
      </section>
    </main>
  );
}

// Las rutas operativas Local se importan de forma estática para que, una vez
// que Lanzo POS terminó de arrancar con Internet, navegar entre ellas no
// dependa de resolver un chunk lazy durante una caída de red.
const EcommerceOrdersPage = lazyRetry(() => import('./pages/EcommerceOrdersPage'), 'EcommerceOrdersPage');
const PharmacyLoyaltyPage = lazyRetry(() => import('./pages/PharmacyLoyaltyPage'), 'PharmacyLoyaltyPage');
const CommercialAIAgentsPage = lazyRetry(() => import('./components/ai/CommercialAIAgentsPage'), 'CommercialAIAgentsPage');
const EcommercePortalPage = lazyRetry(() => import('./pages/EcommercePortalPage'), 'EcommercePortalPage');

const PageLoader = () => (
  <div style={{
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    minHeight: '50vh',
    gap: '1rem'
  }}>
    <div className="loader-spinner" />
    <p style={{ color: 'var(--text-light)', fontSize: '0.9rem' }}>Cargando módulo...</p>
  </div>
);

function App() {
  const { pathname, key: routeKey } = useLocation();
  const isNotFoundRoute = isAdminNotFoundPath(pathname);

  if (!import.meta.env.VITE_SUPABASE_URL || !import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY) {
    throw new Error('Faltan las variables de entorno de Supabase (VITE_SUPABASE_URL o VITE_SUPABASE_PUBLISHABLE_KEY). Revisa la configuración de Vercel.');
  }

  const appStatus = useAppStore((state) => state.appStatus);
  const initializeApp = useAppStore((state) => state.initializeApp);
  const pendingTermsUpdate = useAppStore((state) => state.pendingTermsUpdate);
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const [legalPolicyState, setLegalPolicyState] = useState(null);
  const legalLicenseKey = licenseDetails?.license_key || null;
  const startLicenseSync = useAppStore((state) => state.startLicenseSync);
  const stopLicenseSync = useAppStore((state) => state.stopLicenseSync);
  const startNotificationRealtime = useAppStore((state) => state.startNotificationRealtime);
  const stopNotificationRealtime = useAppStore((state) => state.stopNotificationRealtime);
  const isCloudLicense = isCloudPosSyncEnabled(licenseDetails);
  const shouldMountLocalBackupRuntime = !isCloudLicense;
  const [bootTimedOut, setBootTimedOut] = useState(false);

  const clearTermsNotification = () => {
    useAppStore.setState({ pendingTermsUpdate: null });
    setLegalPolicyState((current) => (
      current?.licenseKey === legalLicenseKey
        ? { ...current, pending_documents: [] }
        : current
    ));
  };

  useEffect(() => {
    if (appStatus !== 'ready' || !legalLicenseKey || isLegalPolicyPreviewEnabled()) return undefined;

    let isActive = true;
    let latestRequest = 0;

    const refreshLegalPolicyState = async () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

      const requestId = ++latestRequest;
      setLegalPolicyState((current) => (
        current?.licenseKey === legalLicenseKey
          ? { ...current, status: 'loading' }
          : { licenseKey: legalLicenseKey, status: 'loading' }
      ));

      const result = await fetchLegalPolicyState(legalLicenseKey);
      if (!isActive || requestId !== latestRequest) return;

      if (result?.success) {
        setLegalPolicyState({
          ...result,
          licenseKey: legalLicenseKey,
          status: 'ready'
        });
      } else {
        setLegalPolicyState({
          success: false,
          licenseKey: legalLicenseKey,
          status: 'error',
          pending_documents: [],
          accepted_documents: []
        });
      }
    };

    void refreshLegalPolicyState();
    window.addEventListener('online', refreshLegalPolicyState);

    return () => {
      isActive = false;
      window.removeEventListener('online', refreshLegalPolicyState);
    };
  }, [appStatus, legalLicenseKey]);

  useEffect(() => {
    let isActive = true;
    const timeoutId = window.setTimeout(() => {
      if (isActive && useAppStore.getState().appStatus === 'loading') {
        Logger.error(`La inicialización de Lanzo POS superó ${APP_BOOT_TIMEOUT_MS / 1000} segundos.`);
        setBootTimedOut(true);
      }
    }, APP_BOOT_TIMEOUT_MS);

    Promise.resolve(initializeApp()).catch((error) => {
      Logger.error('Error no controlado durante la inicialización de Lanzo POS:', error);
      if (isActive) setBootTimedOut(true);
    });

    return () => {
      isActive = false;
      window.clearTimeout(timeoutId);
    };
  }, [initializeApp]);

  useEffect(() => {
    if (appStatus !== 'ready') return undefined;
    return startCustomerCreditAutoHealLifecycle({ appStatus });
  }, [appStatus]);

  useEffect(() => {
    if (appStatus === 'ready') {
      startLicenseSync();
      startNotificationRealtime?.();
      return () => {
        stopNotificationRealtime?.();
        stopLicenseSync();
      };
    }

    stopNotificationRealtime?.();
    stopLicenseSync();
    return undefined;
  }, [appStatus, startLicenseSync, startNotificationRealtime, stopLicenseSync, stopNotificationRealtime]);

  useEffect(() => startAdminResumeChecks({
    performHealthCheck: (reason) => useAppStore.getState().performSystemHealthCheck(reason)
  }), []);

  const actor = useActorRuntimeSnapshot();
  const backup = useAppStore(state => state.isBackupLoading);
  useLayoutEffect(() => {
    const current = createRecoveryContextGuard();
    const locationAtMount = window.location.pathname;
    window.lanzoBoot?.(appStatus === 'ready' ? 'shell' : 'pending');
    return window.lanzoScope?.(kind => {
      if (backup) return 'protected';
      if (window.location.pathname !== locationAtMount || !current() ||
          useAppStore.getState().appStatus !== appStatus) return false;
      if (kind === 'operational') return appStatus === 'ready' && actor.status === 'granted';
      return kind === 'auth' && ['unauthenticated','staff_login_required','admin_login_required',
        'license_access_required','setup_required','admin_initial_setup_required','admin_enrollment_required'].includes(appStatus);
    });
  }, [appStatus, pathname, routeKey, actor.generation, actor.status, backup]);

  if (bootTimedOut && appStatus === 'loading') {
    return <AppBootRecovery initializeApp={initializeApp} />;
  }

  switch (appStatus) {
    case 'loading':
      return (
        <div id="app-loader" role="status" aria-live="polite">
          <div className="loader-spinner" aria-hidden="true" />
          <p>Iniciando Lanzo POS...</p>
        </div>
      );

    case 'license_change_required':
      return (
        <ErrorBoundary>
          <LicenseChangeRequiredModal />
        </ErrorBoundary>
      );

    case 'local_tenant_mismatch':
      return (
        <ErrorBoundary>
          <LocalTenantMismatchScreen />
        </ErrorBoundary>
      );

    case 'unauthenticated':
      return (
        <ErrorBoundary recoverySurface="welcome">
          <WelcomeModal />
        </ErrorBoundary>
      );

    case 'admin_enrollment_required':
      if (useAppStore.getState().ownerEnrollmentContext !== 'new_license_setup') {
        return <ErrorBoundary><AdminEnrollmentModal /></ErrorBoundary>;
      }
      // New licenses keep the draft while enrollment transitions into setup.
      return (
        <ErrorBoundary>
          <SetupModal key={licenseDetails?.license_key} />
        </ErrorBoundary>
      );
    case 'admin_initial_setup_required':
      return <ErrorBoundary><AdminEnrollmentModal requiresInvitation /></ErrorBoundary>;
    case 'setup_required':
      return (
        <ErrorBoundary>
          <SetupModal key={licenseDetails?.license_key} />
        </ErrorBoundary>
      );

    case 'staff_login_required':
      return (
        <ErrorBoundary>
          <StaffLoginModal />
        </ErrorBoundary>
      );

    case 'license_access_required':
      return <ErrorBoundary><LicenseAccessChooser /></ErrorBoundary>;

    case 'admin_login_required':
      return <ErrorBoundary><AdminLoginModal /></ErrorBoundary>;


    case 'locked_renewal':
      return (
        <ErrorBoundary>
          <div style={{ position: 'relative', height: '100vh', overflow: 'hidden' }}>
            <RenewalModal />
          </div>
        </ErrorBoundary>
      );

    case 'ready':
      return (
        <>
          <PersistenceWarningBanner showWarningBanner={false} suppressSecondaryBanner={isNotFoundRoute} />
          {shouldMountLocalBackupRuntime && <BackupRuntime />}
          {shouldMountLocalBackupRuntime && <BackupReminder suppressSecondaryBanner={isNotFoundRoute} />}
          <ServerStatusBanner isSuppressed={isNotFoundRoute} />
          <UpdatePrompt isSuppressed={isNotFoundRoute} />
          <InstallPrompt isSuppressed={isNotFoundRoute} />
          <Suspense fallback={<Layout><PageLoader /></Layout>}>
            {(pendingTermsUpdate || (
              legalPolicyState?.licenseKey === legalLicenseKey
              && legalPolicyState.status === 'ready'
              && legalPolicyState.pending_documents?.length > 0
            )) && (
              <TermsAndConditionsModal
                isOpen
                onClose={clearTermsNotification}
                isUpdateNotification
                showDocumentIndex
                updateDocuments={legalPolicyState?.licenseKey === legalLicenseKey
                  ? legalPolicyState.pending_documents || []
                  : []}
                updateCheckStatus={legalPolicyState?.licenseKey === legalLicenseKey
                  ? legalPolicyState.status
                  : 'loading'}
                legalPolicyState={legalPolicyState?.licenseKey === legalLicenseKey
                  ? legalPolicyState
                  : undefined}
              />
            )}
            <NavigationGuard />

            <ErrorBoundary>
              <Routes>
                <Route
                  path={ADMIN_ROUTE_PATHS.urgentRenewal}
                  element={(
                    <div style={{ width: '100vw', height: '100vh', background: '#000' }}>
                      <RenewalModal />
                    </div>
                  )}
                />
                <Route path="/" element={<Layout />}>
                  <Route index element={<PermissionRoute permission={ROUTE_PERMISSIONS['/']}><Suspense fallback={<PageLoader />}><PosPage /></Suspense></PermissionRoute>} />
                  <Route path={ADMIN_ROUTE_PATHS.cashRegister} element={<PermissionRoute permission={ROUTE_PERMISSIONS['/caja']}><Suspense fallback={<PageLoader />}><CajaPage /></Suspense></PermissionRoute>} />
                  <Route path={ADMIN_ROUTE_PATHS.orders} element={<PermissionRoute permission={ROUTE_PERMISSIONS['/pedidos']}><Suspense fallback={<PageLoader />}><OrdersPage /></Suspense></PermissionRoute>} />
                  <Route path={ADMIN_ROUTE_PATHS.onlineOrders} element={<EcommerceOrdersRoute><Suspense fallback={<PageLoader />}><EcommerceOrdersPage /></Suspense></EcommerceOrdersRoute>} />
                  <Route path={ADMIN_ROUTE_PATHS.products} element={<PermissionRoute permission={ROUTE_PERMISSIONS['/productos']}><Suspense fallback={<PageLoader />}><ProductsPage /></Suspense></PermissionRoute>} />
                  <Route path={ADMIN_ROUTE_PATHS.customers} element={<PermissionRoute permission={ROUTE_PERMISSIONS['/clientes']}><Suspense fallback={<PageLoader />}><CustomersPage /></Suspense></PermissionRoute>} />
                  <Route path={ADMIN_ROUTE_PATHS.loyalty} element={<Suspense fallback={<PageLoader />}><PharmacyLoyaltyPage /></Suspense>} />
                  <Route path={ADMIN_ROUTE_PATHS.sales} element={<SalesReportsRoute><Suspense fallback={<PageLoader />}><DashboardPage /></Suspense></SalesReportsRoute>} />
                  {Object.entries(ADMIN_ROUTE_ALIASES).map(([path, to]) => (
                    <Route key={path} path={path} element={<AdminRouteAlias to={to} />} />
                  ))}
                  <Route path={ADMIN_ROUTE_PATHS.aiAgents} element={<CommercialAIAgentsRoute><Suspense fallback={<PageLoader />}><CommercialAIAgentsPage /></Suspense></CommercialAIAgentsRoute>} />
                  <Route path={ADMIN_ROUTE_PATHS.onlinePortal} element={<EcommercePortalRoute><Suspense fallback={<PageLoader />}><EcommercePortalPage /></Suspense></EcommercePortalRoute>} />
                  <Route path={ADMIN_ROUTE_PATHS.supplierCatalog} element={<SupplierCatalogRouteGate />} />
                  <Route path={ADMIN_ROUTE_PATHS.settings} element={<SettingsRoute><Suspense fallback={<PageLoader />}><SettingsPage /></Suspense></SettingsRoute>} />
                  <Route path={ADMIN_ROUTE_PATHS.about} element={<Suspense fallback={<PageLoader />}><AboutPage /></Suspense>} />
                  <Route {...ADMIN_NOT_FOUND_ROUTE} />
                </Route>
              </Routes>
            </ErrorBoundary>
          </Suspense>
        </>
      );

    default:
      return <div role="alert">Error al cargar la aplicación. <a href="/conoce-lanzo/recuperacion" target="_blank" rel="noopener">Abrir centro de recuperación</a></div>;
  }
}

export default App;
