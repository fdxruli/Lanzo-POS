import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useAppStore } from '../../store/useAppStore';
import usePersistentStorage from '../../hooks/usePersistentStorage';
import { useBackupRiskStore } from '../../services/BackupRiskEvaluator';
import { canAccessEcommerceOrders } from '../../services/ecommerce/ecommerceOrderCapabilities';
import { isCloudPosSyncEnabled } from '../../services/sync/syncConstants';
import { evaluateEcommercePortalAccess } from '../../pages/settingsPageAccess';
import { useSettingsAccess } from '../../services/auth/useSettingsAccess';
import { canReadSalesReports } from '../../services/auth/salesPermissionPolicy';
import { useActorAccess } from '../../services/auth/useActorAccess';
import { ROUTE_PERMISSIONS } from '../../services/auth/routePermissions';
import { evaluatePharmacyLoyaltyAccess } from '../../services/auth/pharmacyLoyaltyAccess';
import { hasKitchenContext } from '../../services/restaurant/kitchenAccess';
import { getCommercialAIAgentAccessState } from '../../services/auth/aiAgentAuthorization';
import { assertLocalTransactionAllowed } from '../../store/slices/license/licenseGuards';
import { resolveCommercialTier } from '../../services/license/commercialTier';
import { resolveEffectiveLicenseLifecycle } from '../../utils/licenseStatusPresentation';
import usePostDowngradeCashPending from '../../hooks/usePostDowngradeCashPending';
import Logo from '../common/Logo';
import NotificationBell from '../notifications/NotificationBell';
import StaffLogoutAction from './StaffLogoutAction';
import {
  Store,
  Package,
  Menu,
  X,
  Inbox,
  Users,
  Wallet,
  Settings,
  Info,
  ChefHat,
  TrendingUp,
  Download,
  RefreshCw,
  ShieldAlert,
  AlertCircle,
  ShoppingBag,
  Truck,
  Globe2,
  Sparkles,
  Activity
} from 'lucide-react';
import { canStartTenantRuntimeTrace } from '../../services/diagnostics/tenantRuntimeTraceAccess';
import {
  isTenantRuntimeTraceActive,
  subscribeTenantRuntimeTrace
} from '../../services/diagnostics/tenantRuntimeTrace';
import {
  closeGlobalShellTools,
  createGlobalShellToolContext,
  getGlobalShellToolsSnapshot,
  GLOBAL_SHELL_TOOLS,
  requestGlobalShellTool,
  subscribeGlobalShellTools
} from '../common/globalShellTools';
import MobileBottomNavigation from './MobileBottomNavigation';
import './Navbar.css';
import './NavbarEcommerce.css';

function Navbar({ isSuppressed = false, isMobileNavCollapsed = false, onExpandMobileNav = () => {} } = {}) {
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const menuButtonRef = useRef(null);
  const drawerRef = useRef(null);
  const closeButtonRef = useRef(null);
  const drawerGestureRef = useRef(null);
  const { isVolatile } = usePersistentStorage();
  const isVolatileDismissed = useAppStore((state) => state.isVolatileDismissed);
  const setVolatileDismissed = useAppStore((state) => state.setVolatileDismissed);
  const backupRiskLevel = useBackupRiskStore((state) => state.riskLevel);

  const companyProfile = useAppStore((state) => state.companyProfile);
  const companyName = companyProfile?.name;
  const appStatus = useAppStore((state) => state.appStatus);
  const licenseStatus = useAppStore((state) => state.licenseStatus);
  const licenseValidation = useAppStore((state) => state.licenseValidation);
  const gracePeriodEnds = useAppStore((state) => state.gracePeriodEnds);
  const updateAvailable = useAppStore((state) => state.updateAvailable);
  const isInstallable = useAppStore((state) => state.isInstallable);
  const isIOS = useAppStore((state) => state.isIOS);
  const isUpdating = useAppStore((state) => state.isUpdating);
  const isInstalling = useAppStore((state) => state.isInstalling);
  const isBackupLoading = useAppStore((state) => state.isBackupLoading);
  const runUpdate = useAppStore((state) => state.runUpdate);
  const requestInstall = useAppStore((state) => state.requestInstall);
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const kitchenBusinessTypes = companyProfile?.business_type;
  const kitchenAvailable = hasKitchenContext(kitchenBusinessTypes, licenseDetails);
  const showAssistantBot = useAppStore((state) => state.showAssistantBot);
  const ecommerceNewCount = useAppStore((state) => state.ecommerceOrderCounts?.new || 0);
  const settingsAccess = useSettingsAccess();
  const actorAccess = useActorAccess();
  const canAccess = actorAccess.canAccessPermission;
  const actorRuntime = actorAccess.runtimeSnapshot;
  const traceActive = useSyncExternalStore(
    subscribeTenantRuntimeTrace,
    isTenantRuntimeTraceActive,
    () => false
  );
  const globalShellTools = useSyncExternalStore(
    subscribeGlobalShellTools,
    getGlobalShellToolsSnapshot,
    getGlobalShellToolsSnapshot
  );
  const isActiveStaff = actorRuntime?.status === 'granted' && actorRuntime?.actorType === 'staff';
  const postDowngradeCash = usePostDowngradeCashPending();
  const canReadReports = canReadSalesReports(actorRuntime || {});
  const commercialAIAgentAccess = getCommercialAIAgentAccessState({
    licenseDetails,
    actorSnapshot: actorRuntime
  });
  const supplierCatalogLifecycle = resolveEffectiveLicenseLifecycle(licenseDetails, { licenseStatus });
  const supplierCatalogAccess = {
    allowed: actorAccess.isAdmin
      && appStatus === 'ready'
      && licenseDetails?.valid === true
      && Boolean(licenseDetails?.license_key)
      && resolveCommercialTier(licenseDetails) === 'pro'
      && ['active', 'grace_period'].includes(supplierCatalogLifecycle)
      && assertLocalTransactionAllowed(licenseDetails, {
        appStatus,
        licenseStatus,
        gracePeriodEnds,
        currentDeviceRole: actorAccess.isAdmin ? 'admin' : null
      }).ok
  };
  const pharmacyLoyaltyAccess = evaluatePharmacyLoyaltyAccess({
    licenseDetails,
    companyProfile,
    appStatus,
    licenseStatus,
    licenseValidation,
    gracePeriodEnds,
    settingsAccess
  });

  const location = useLocation();
  const isAboutPage = location.pathname === '/acerca-de';
  const canAccessOnlineOrders = canAccessEcommerceOrders(licenseDetails, actorAccess.ecommerceSession);
  const canManageEcommercePortal = evaluateEcommercePortalAccess({
    canAccess,
    licenseDetails
  });
  const isPortalOnlineActive = location.pathname === '/portal-online';
  const normalizedEcommerceNewCount = Math.max(Number(ecommerceNewCount) || 0, 0);
  const ecommerceBadge = normalizedEcommerceNewCount > 99
    ? '99+'
    : String(normalizedEcommerceNewCount);
  const cashPendingCount = (
    postDowngradeCash.eligible
    && Number.isInteger(postDowngradeCash.pendingCount)
    && postDowngradeCash.pendingCount > 0
  ) ? postDowngradeCash.pendingCount : 0;
  const cashNavigationLabel = cashPendingCount > 0
    ? `Caja, ${cashPendingCount} cajas anteriores pendientes de conciliación`
    : 'Caja';

  const toggleMenu = () => {
    if (!isMobileMenuOpen) {
      closeGlobalShellTools();
      onExpandMobileNav();
    }
    setIsMobileMenuOpen((prev) => !prev);
  };
  const closeMenu = () => setIsMobileMenuOpen(false);

  const resetDrawerGesture = () => {
    drawerGestureRef.current = null;
    drawerRef.current?.classList.remove('is-dragging');
    drawerRef.current?.style.removeProperty('--drawer-drag-y');
  };

  const handleHeaderPointerDown = (event) => {
    if (!isMobileMenuOpen || !['touch', 'pen'].includes(event.pointerType)
      || event.isPrimary === false || event.button !== 0
      || event.target.closest?.('button, a, input, select, textarea, [role="button"], [contenteditable="true"]')) {
      return;
    }

    drawerGestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      distance: 0,
      horizontal: 0,
      dragging: false
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleHeaderPointerMove = (event) => {
    const gesture = drawerGestureRef.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;

    const distance = event.clientY - gesture.startY;
    const horizontal = Math.abs(event.clientX - gesture.startX);
    if (!gesture.dragging) {
      if (Math.abs(distance) < 10 && horizontal < 10) return;
      if (distance <= 0 || horizontal >= distance) {
        resetDrawerGesture();
        return;
      }
      gesture.dragging = true;
      drawerRef.current?.classList.add('is-dragging');
    }

    gesture.distance = distance;
    gesture.horizontal = horizontal;
    drawerRef.current?.style.setProperty(
      '--drawer-drag-y',
      `${Math.round(Math.max(0, Math.min(distance, 240)) * 0.8)}px`
    );
  };

  const handleHeaderPointerUp = (event) => {
    const gesture = drawerGestureRef.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    if (gesture.dragging && gesture.distance >= 80 && gesture.horizontal < gesture.distance) {
      drawerGestureRef.current = null;
      drawerRef.current?.classList.remove('is-dragging');
      closeMenu();
    } else {
      resetDrawerGesture();
    }
  };

  useEffect(() => {
    setIsMobileMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!isMobileMenuOpen) {
      drawerGestureRef.current = null;
      drawerRef.current?.classList.remove('is-dragging');
      drawerRef.current?.style.removeProperty('--drawer-drag-y');
    }
  }, [isMobileMenuOpen]);

  useEffect(() => {
    if (!isMobileMenuOpen) return undefined;

    const menuButton = menuButtonRef.current;
    const drawer = drawerRef.current;
    const focusableSelector = [
      'a[href]',
      'button:not([disabled])',
      '[tabindex]:not([tabindex="-1"])'
    ].join(',');

    document.body.classList.add('mobile-menu-open');
    closeButtonRef.current?.focus();

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu();
        return;
      }

      if (event.key !== 'Tab' || !drawer) return;

      const focusableElements = [...drawer.querySelectorAll(focusableSelector)];
      const firstElement = focusableElements[0];
      const lastElement = focusableElements.at(-1);

      if (!firstElement || !lastElement) return;

      if (event.shiftKey && document.activeElement === firstElement) {
        event.preventDefault();
        lastElement.focus();
      } else if (!event.shiftKey && document.activeElement === lastElement) {
        event.preventDefault();
        firstElement.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.body.classList.remove('mobile-menu-open');
      document.removeEventListener('keydown', handleKeyDown);
      menuButton?.focus();
    };
  }, [isMobileMenuOpen]);

  const preventNavigationWhileBackup = (event) => {
    if (!isBackupLoading) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };

  const handleProtectedNavClick = (event) => {
    if (preventNavigationWhileBackup(event)) return;
    closeMenu();
  };

  const handleProtectedMenuToggle = (event) => {
    if (preventNavigationWhileBackup(event)) return;
    toggleMenu();
  };

  const drawerLinks = [
    ...(canAccessOnlineOrders ? [{
      to: '/pedidos-online',
      label: 'Pedidos online',
      description: 'Pedidos recibidos desde la tienda',
      icon: <ShoppingBag size={21} />,
      badge: normalizedEcommerceNewCount > 0 ? ecommerceBadge : null,
      section: 'online'
    }] : []),
    ...(canManageEcommercePortal ? [{
      to: '/portal-online',
      route: '/portal-online',
      label: 'Portal online',
      description: 'Configura tu tienda, catálogo y horarios',
      icon: <Globe2 size={21} />,
      section: 'online',
      portalOnline: true
    }] : []),
    {
      to: '/clientes',
      label: 'Clientes',
      description: 'Directorio, crédito y apartados',
      icon: <Users size={21} />
    },
    {
      to: '/proveedores',
      label: 'Proveedores',
      description: 'Consulta y compara listas de compra locales',
      icon: <Truck size={21} />
    },
    {
      to: '/fidelizacion',
      label: 'Fidelización',
      description: 'Monedero de farmacia',
      icon: <Wallet size={21} />
    },
    ...(commercialAIAgentAccess.canSeeEntry ? [{
      to: '/agentes-ia',
      label: 'Agentes IA',
      description: 'Ventas, rentabilidad y estrategia comercial',
      icon: <Sparkles size={21} />,
      proBadge: !commercialAIAgentAccess.canEnter
    }] : []),
    ...(kitchenAvailable ? [{
      to: '/pedidos',
      label: 'Monitor Cocina',
      description: 'Seguimiento de pedidos activos',
      icon: <ChefHat size={21} />
    }] : []),
    {
      to: '/configuracion',
      label: 'Configuración',
      description: 'Preferencias, respaldos y negocio',
      icon: <Settings size={21} />
    },
    {
      to: '/acerca-de',
      label: 'Acerca de',
      description: 'Información y versión de Lanzo',
      icon: <Info size={21} />
    }
  ];

  const isRouteAllowed = (linkOrPath) => {
    const path = typeof linkOrPath === 'string'
      ? linkOrPath
      : linkOrPath.route || linkOrPath.to.split('?')[0];
    if (path === '/configuracion') return settingsAccess.canEnterSettings;
    if (path === '/ventas') return canReadReports;
    if (path === '/agentes-ia') return commercialAIAgentAccess.canSeeEntry;
    if (path === '/fidelizacion') return pharmacyLoyaltyAccess.canEnter;
    if (path === '/proveedores') return supplierCatalogAccess.allowed;
    const requiredPermissions = ROUTE_PERMISSIONS[path];
    return !requiredPermissions || (Array.isArray(requiredPermissions)
      ? requiredPermissions.some((permission) => canAccess(permission))
      : canAccess(requiredPermissions));
  };
  const visibleDrawerLinks = drawerLinks.filter((link) => isRouteAllowed(link));

  const isSectionFromMenu = visibleDrawerLinks.some((link) => (
    location.pathname.startsWith(link.route || link.to.split('?')[0])
  ));
  // La píldora contraída representa la ruta real (incluidos módulos del menú).
  const compactDrawerLink = visibleDrawerLinks.find((link) => (
    location.pathname.startsWith(link.route || link.to.split('?')[0])
  ));
  const compactNavEntry = location.pathname === '/'
    ? { label: 'Punto V', icon: <Store size={22} /> }
    : location.pathname.startsWith('/caja')
      ? { label: 'Caja', icon: <Inbox size={22} /> }
      : location.pathname.startsWith('/productos')
        ? { label: 'Productos', icon: <Package size={22} /> }
        : location.pathname.startsWith('/ventas')
          ? { label: 'Ventas', icon: <TrendingUp size={22} /> }
          : compactDrawerLink
            ? { label: compactDrawerLink.label, icon: compactDrawerLink.icon }
            : { label: 'Menú', icon: <Menu size={22} /> };
  const isCloudLicense = isCloudPosSyncEnabled(licenseDetails);
  const showLocalBackupIndicators = !isCloudLicense;
  const effectiveBackupRiskLevel = showLocalBackupIndicators ? backupRiskLevel : 0;
  const hasMenuAction = updateAvailable || isInstallable;
  const installButtonLabel = isIOS ? 'Instalar App (iOS)' : 'Instalar App';
  const showAssistantTool = actorRuntime?.status === 'granted' && showAssistantBot;
  const assistantUnavailable = globalShellTools.assistantAvailability === 'unavailable';
  const showDiagnosticsTool = traceActive || canStartTenantRuntimeTrace(actorRuntime);

  const getDesktopClass = ({ isActive }) => (
    `nav-link ${isActive ? 'active' : ''} ${isBackupLoading ? 'disabled' : ''}`
  );
  const getBottomClass = ({ isActive }) => (
    `bottom-nav-item ${isActive ? 'active' : ''} ${isBackupLoading ? 'disabled' : ''}`
  );
  const getDrawerClass = ({ isActive }, link) => {
    const active = link.portalOnline
      ? isPortalOnlineActive
      : isActive;

    return `drawer-link ${active ? 'active' : ''} ${isBackupLoading ? 'disabled' : ''}`;
  };

  const pwaActionBaseStyle = {
    width: '100%',
    justifyContent: 'flex-start',
    border: 'none',
    padding: '12px 14px',
    borderRadius: '10px',
    fontWeight: 700,
    color: '#fff'
  };

  const updateButtonStyle = {
    ...pwaActionBaseStyle,
    backgroundColor: 'var(--error-color)'
  };

  const installButtonStyle = {
    ...pwaActionBaseStyle,
    backgroundColor: 'var(--secondary-color)'
  };

  const menuBadgeStyle = {
    position: 'absolute',
    top: '8px',
    right: '20px',
    width: '10px',
    height: '10px',
    borderRadius: '50%',
    backgroundColor: 'var(--error-color)',
    boxShadow: '0 0 0 2px var(--card-background-color)'
  };

  const handleUpdateClick = async () => {
    // Cerrar drawer antes de abrir la advertencia/confirmación.
    closeMenu();
    await runUpdate();
  };

  const handleInstallClick = async () => {
    await requestInstall();
    closeMenu();
  };

  const globalShellToolContext = createGlobalShellToolContext(
    actorRuntime,
    location.pathname,
    location.search
  );

  const openGlobalTool = (tool) => {
    closeMenu();
    requestGlobalShellTool(tool, globalShellToolContext);
  };

  const renderGlobalTools = (surface) => (
    showAssistantTool || showDiagnosticsTool ? (
      <section className={`global-tools global-tools--${surface}`} aria-labelledby={`global-tools-title-${surface}`}>
        <h3 id={`global-tools-title-${surface}`} className="global-tools__title">Herramientas</h3>
        <div className="global-tools__actions">
          {showAssistantTool && (
            <button
              type="button"
              className="global-tools__action"
              data-global-shell-tool={GLOBAL_SHELL_TOOLS.assistant}
              onClick={() => openGlobalTool(GLOBAL_SHELL_TOOLS.assistant)}
              aria-controls="lanzo-bot-panel"
              aria-busy={globalShellTools.assistantAvailability === 'loading'}
              disabled={assistantUnavailable}
            >
              <Sparkles size={20} aria-hidden="true" />
              <span className="global-tools__copy">
                <span className="global-tools__label">Lanzó Bot</span>
                <span className="global-tools__description">
                  {assistantUnavailable
                    ? 'No disponible temporalmente; el resto del POS sigue disponible'
                    : 'Ayuda contextual y accesos autorizados'}
                </span>
              </span>
            </button>
          )}
          {showDiagnosticsTool && (
            <button
              type="button"
              className={`global-tools__action${traceActive ? ' is-active' : ''}`}
              data-global-shell-tool={GLOBAL_SHELL_TOOLS.diagnostics}
              onClick={() => openGlobalTool(GLOBAL_SHELL_TOOLS.diagnostics)}
              aria-controls="tenant-runtime-trace-panel"
              aria-label={traceActive ? 'Abrir diagnóstico de conexión. Captura activa.' : 'Abrir diagnóstico de conexión'}
            >
              <Activity size={20} aria-hidden="true" />
              <span className="global-tools__copy">
                <span className="global-tools__label">Diagnóstico de conexión</span>
                {traceActive && <span className="global-tools__status">Captura activa</span>}
              </span>
            </button>
          )}
        </div>
      </section>
    ) : null
  );

  if (isSuppressed) return null;

  return (
    <>
      {!isAboutPage && (
        <div className="mobile-top-bar">
          <div
            className="mobile-brand"
            style={{ width: '100%', justifyContent: 'center', position: 'relative' }}
          >
            <Logo style={{ height: '40px', width: 'auto' }} />
          </div>
          <NotificationBell className="notification-bell--mobile-top" localOnly />
        </div>
      )}

      <MobileBottomNavigation isCollapsed={isMobileNavCollapsed}>
        {/* Keep both states mounted for crossfade; inert prevents hidden keyboard interaction. */}
        <div
          className="bottom-nav-expanded-actions"
          inert={isMobileNavCollapsed}
          aria-hidden={isMobileNavCollapsed}
        >
        <NavLink
          to="/caja"
          className={(route) => `${getBottomClass(route)} ${cashPendingCount > 0 ? 'bottom-nav-item--cash-attention' : ''}`.trim()}
          onClick={handleProtectedNavClick}
          hidden={!isRouteAllowed('/caja')}
          aria-label={cashNavigationLabel}
          title={cashPendingCount > 0 ? cashNavigationLabel : undefined}
          aria-disabled={isBackupLoading}
          tabIndex={isBackupLoading ? -1 : 0}
        >
          <Inbox size={22} />
          <span className="cash-nav-label">
            Caja
            {cashPendingCount > 0 && (
              <span className="cash-nav-count" aria-hidden="true">· {cashPendingCount}</span>
            )}
          </span>
        </NavLink>

        <NavLink
          to="/productos"
          className={getBottomClass}
          onClick={handleProtectedNavClick}
          hidden={!isRouteAllowed('/productos')}
          aria-disabled={isBackupLoading}
          tabIndex={isBackupLoading ? -1 : 0}
        >
          <Package size={22} />
          <span>Productos</span>
        </NavLink>

        <NavLink
          to="/"
          className={getBottomClass}
          onClick={handleProtectedNavClick}
          hidden={!isRouteAllowed('/')}
          aria-disabled={isBackupLoading}
          tabIndex={isBackupLoading ? -1 : 0}
          end
        >
          <Store size={22} />
          <span>Punto V</span>
        </NavLink>

        <NavLink
          to="/ventas"
          className={getBottomClass}
          onClick={handleProtectedNavClick}
          hidden={!isRouteAllowed('/ventas')}
          aria-disabled={isBackupLoading}
          tabIndex={isBackupLoading ? -1 : 0}
        >
          <TrendingUp size={22} />
          <span>Ventas</span>
        </NavLink>

        {isBackupLoading && traceActive ? (
          <button
            type="button"
            className="bottom-nav-item bottom-nav-item--trace-active"
            data-global-shell-tool={GLOBAL_SHELL_TOOLS.diagnostics}
            onClick={() => openGlobalTool(GLOBAL_SHELL_TOOLS.diagnostics)}
            aria-controls="tenant-runtime-trace-panel"
            aria-label="Abrir diagnóstico de conexión. Captura activa."
            title="Captura diagnóstica activa"
          >
            <Activity size={22} aria-hidden="true" />
            <span>Diagnóstico</span>
          </button>
        ) : (
          <button
            ref={menuButtonRef}
            type="button"
            className={`bottom-nav-item ${isMobileMenuOpen || isSectionFromMenu ? 'active' : ''} ${isBackupLoading ? 'disabled' : ''}`}
            onClick={handleProtectedMenuToggle}
            disabled={isBackupLoading}
            aria-expanded={isMobileMenuOpen}
            aria-controls="mobile-main-menu"
            aria-label={isMobileMenuOpen ? 'Cerrar menú principal' : 'Abrir menú principal'}
          >
            {isMobileMenuOpen ? <X size={22} /> : <Menu size={22} />}
            <span>Menú</span>
            {hasMenuAction && <span style={menuBadgeStyle} aria-hidden="true" />}
            {hasMenuAction && (
              <span className="sr-only">Hay acciones pendientes en el menú</span>
            )}
          </button>
        )}
        </div>
        <button
          type="button"
          className="bottom-nav-compact-trigger"
          onClick={onExpandMobileNav}
          inert={!isMobileNavCollapsed}
          aria-hidden={!isMobileNavCollapsed}
          tabIndex={isMobileNavCollapsed ? 0 : -1}
          aria-expanded={false}
          aria-label={`Expandir navegación. Módulo actual: ${compactNavEntry.label}`}
          title={`Expandir navegación: ${compactNavEntry.label}`}
        >
          {compactNavEntry.icon}
          {(hasMenuAction || (cashPendingCount > 0 && location.pathname.startsWith('/caja'))) && (
            <span className="bottom-nav-compact-dot" aria-hidden="true" />
          )}
        </button>
      </MobileBottomNavigation>

      <button
        type="button"
        className={`mobile-drawer-overlay ${isMobileMenuOpen ? 'open' : ''}`}
        onClick={closeMenu}
        aria-hidden="true"
        tabIndex={-1}
      />

      <div
        id="mobile-main-menu"
        ref={drawerRef}
        className={`mobile-drawer ${isMobileMenuOpen ? 'open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="mobile-menu-title"
        aria-hidden={!isMobileMenuOpen}
        inert={!isMobileMenuOpen}
      >
        <div
          className="drawer-header"
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onPointerCancel={resetDrawerGesture}
        >
          <h2 id="mobile-menu-title" aria-label="Menú principal">Menú</h2>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={closeMenu}
            className="btn-close-drawer"
            aria-label="Cerrar menú"
          >
            <X size={20} strokeWidth={2.5} />
          </button>
        </div>

        <div className="drawer-notification-slot">
          <NotificationBell className="notification-bell--mobile-menu" showLabel onOpen={closeMenu} renderCloudDrawer={false} />
        </div>

        <div className="drawer-links">
          {visibleDrawerLinks.map((link, index) => {
            const showOnlineHeading = link.section === 'online' && (
              index === 0 || visibleDrawerLinks[index - 1]?.section !== 'online'
            );
            const showOnlineDivider = link.section !== 'online'
              && visibleDrawerLinks[index - 1]?.section === 'online';

            return (
              <Fragment key={link.to}>
                {showOnlineHeading && (
                  <h3 className="drawer-context-heading">
                    <Globe2 size={15} />
                    <span>Portal online</span>
                    <span className="drawer-context-heading-line" aria-hidden="true" />
                  </h3>
                )}
                {showOnlineDivider && (
                  <div className="drawer-context-divider" aria-hidden="true" />
                )}
                <div className={`drawer-link-row ${link.section === 'online' ? 'drawer-link-row--online' : ''}`}>
              <NavLink
                to={link.to}
                className={(navState) => getDrawerClass(navState, link)}
                onClick={handleProtectedNavClick}
                aria-disabled={isBackupLoading}
                tabIndex={isBackupLoading ? -1 : 0}
              >
                <span className="drawer-link-icon">{link.icon}</span>
                <span className="drawer-link-copy">
                  <span className="drawer-link-title">
                    <span className="drawer-link-label">{link.label}</span>
                    {link.proBadge && (
                      <span className="nav-pro-badge">
                        PRO<span className="sr-only">, disponible con Lanzo Nube</span>
                      </span>
                    )}
                  </span>
                  <span className="drawer-link-description">{link.description}</span>
                </span>
                {link.badge && (
                  <span
                    className="ecommerce-nav-badge"
                    aria-label={`${link.badge} pedidos nuevos`}
                  >
                    {link.badge}
                  </span>
                )}
                {link.to === '/configuracion' && effectiveBackupRiskLevel === 1 && (
                  <span className="drawer-link-alert" title="Respaldo recomendado">
                    <AlertCircle size={19} />
                    <span className="sr-only">Respaldo recomendado</span>
                  </span>
                )}
              </NavLink>

              {link.to === '/configuracion' &&
                showLocalBackupIndicators &&
                isVolatile &&
                isVolatileDismissed && (
                  <button
                    type="button"
                    className="drawer-warning-action"
                    onClick={() => {
                      setVolatileDismissed(false);
                      closeMenu();
                    }}
                    aria-label="Mostrar aviso de riesgo de pérdida de datos"
                    title="Riesgo de pérdida de datos"
                  >
                    <ShieldAlert size={20} />
                  </button>
                )}
                </div>
              </Fragment>
            );
          })}

          {renderGlobalTools('mobile')}

          {hasMenuAction && (
            <section className="drawer-system-actions" aria-labelledby="drawer-system-title">
              <div className="drawer-section-heading">
                <span id="drawer-system-title">Acciones del sistema</span>
                <span>Aplicación</span>
              </div>

              {updateAvailable && (
                <button
                  type="button"
                  onClick={handleUpdateClick}
                  disabled={isUpdating || isBackupLoading}
                  className="drawer-system-action drawer-system-action--update"
                  aria-label="Actualizar sistema"
                >
                  <span className="drawer-system-action-icon">
                    <RefreshCw size={18} />
                  </span>
                  {isUpdating ? 'Actualizando...' : 'Actualizar Sistema'}
                </button>
              )}

              {isInstallable && (
                <button
                  type="button"
                  onClick={handleInstallClick}
                  disabled={isInstalling || isBackupLoading}
                  className="drawer-system-action drawer-system-action--install"
                  aria-label="Instalar app"
                >
                  <span className="drawer-system-action-icon">
                    <Download size={18} />
                  </span>
                  {isInstalling ? 'Instalando...' : installButtonLabel}
                </button>
              )}
            </section>
          )}

          {isActiveStaff && (
            <StaffLogoutAction
              className="drawer-link staff-logout-action"
              disabled={isBackupLoading}
              onLogoutConfirmed={closeMenu}
            />
          )}
        </div>
      </div>

      <nav className="desktop-sidebar">
        <div className="sidebar-header">
          <div className="sidebar-brand" title={companyName || 'Tu negocio'}>
            <span className="sidebar-brand-mark">
              <Logo markOnly />
            </span>
            <span className="sidebar-brand-copy">
              <span className="sidebar-brand-product">Lanzo POS</span>
              <strong className="sidebar-business-name">
                {companyName || 'Tu negocio'}
              </strong>
            </span>
          </div>
          <div className="sidebar-notification-slot">
            <NotificationBell className="notification-bell--desktop" showLabel />
          </div>
        </div>

        <div className="sidebar-links">
          <NavLink
            to="/"
            className={getDesktopClass}
            end
            onClick={handleProtectedNavClick}
            hidden={!isRouteAllowed('/')}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
          >
            <Store size={20} /> Punto de Venta
          </NavLink>

          <NavLink
            to="/caja"
            className={({ isActive }) => `${getDesktopClass({ isActive })} ${cashPendingCount > 0 ? 'nav-link--cash-attention' : ''}`.trim()}
            onClick={handleProtectedNavClick}
            hidden={!isRouteAllowed('/caja')}
            aria-label={cashNavigationLabel}
            title={cashPendingCount > 0 ? cashNavigationLabel : undefined}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
          >
            <Inbox size={20} />
            <span>Caja</span>
            {cashPendingCount > 0 && (
              <span className="cash-nav-count cash-nav-count--desktop" aria-hidden="true">· {cashPendingCount}</span>
            )}
          </NavLink>

          {kitchenAvailable && isRouteAllowed('/pedidos') && (
            <NavLink
              to="/pedidos"
              className={getDesktopClass}
              onClick={handleProtectedNavClick}
              aria-disabled={isBackupLoading}
              tabIndex={isBackupLoading ? -1 : 0}
            >
              <ChefHat size={20} /> Pedidos-Rest.
            </NavLink>
          )}

          <NavLink
            to="/productos"
            className={getDesktopClass}
            onClick={handleProtectedNavClick}
            hidden={!isRouteAllowed('/productos')}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
          >
            <Package size={20} /> Productos
          </NavLink>

          <NavLink
            to="/proveedores"
            className={getDesktopClass}
            onClick={handleProtectedNavClick}
            hidden={!isRouteAllowed('/proveedores')}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
          >
            <Truck size={20} /> Proveedores
          </NavLink>

          <NavLink
            to="/clientes"
            className={getDesktopClass}
            onClick={handleProtectedNavClick}
            hidden={!isRouteAllowed('/clientes')}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
          >
            <Users size={20} /> Clientes
          </NavLink>

          <NavLink
            to="/fidelizacion"
            className={getDesktopClass}
            onClick={handleProtectedNavClick}
            hidden={!isRouteAllowed('/fidelizacion')}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
          >
            <Wallet size={20} /> Fidelización
          </NavLink>

          <NavLink
            to="/ventas"
            className={getDesktopClass}
            onClick={handleProtectedNavClick}
            hidden={!isRouteAllowed('/ventas')}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
          >
            <TrendingUp size={20} /> Ventas y Reportes
          </NavLink>

          <NavLink
            to="/agentes-ia"
            className={getDesktopClass}
            onClick={handleProtectedNavClick}
            hidden={!isRouteAllowed('/agentes-ia')}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
          >
            <Sparkles size={20} />
            <span className="nav-link-label">Agentes IA</span>
            {!commercialAIAgentAccess.canEnter && commercialAIAgentAccess.canSeeEntry && (
              <span className="nav-pro-badge">
                PRO<span className="sr-only">, disponible con Lanzo Nube</span>
              </span>
            )}
          </NavLink>

          {(canAccessOnlineOrders || canManageEcommercePortal) && (
            <>
              <div className="sidebar-divider sidebar-divider--online" />
              <h2 className="sidebar-context-heading">
                <Globe2 size={15} />
                <span>Portal online</span>
              </h2>

              {canAccessOnlineOrders && (
                <NavLink
                  to="/pedidos-online"
                  className={({ isActive }) => (
                    `${getDesktopClass({ isActive })} ecommerce-nav-link ecommerce-nav-link--online`
                  )}
                  onClick={handleProtectedNavClick}
                  aria-disabled={isBackupLoading}
                  tabIndex={isBackupLoading ? -1 : 0}
                >
                  <ShoppingBag size={20} />
                  <span className="ecommerce-nav-link-label">Pedidos online</span>
                  {normalizedEcommerceNewCount > 0 && (
                    <span
                      className="ecommerce-nav-badge"
                      aria-label={`${ecommerceBadge} pedidos nuevos`}
                    >
                      {ecommerceBadge}
                    </span>
                  )}
                </NavLink>
              )}

              {canManageEcommercePortal && (
                <NavLink
                  to="/portal-online"
                  className={() => (
                    `${getDesktopClass({ isActive: isPortalOnlineActive })} ecommerce-nav-link ecommerce-nav-link--online`
                  )}
                  onClick={handleProtectedNavClick}
                  aria-disabled={isBackupLoading}
                  tabIndex={isBackupLoading ? -1 : 0}
                >
                  <Globe2 size={20} />
                  <span className="ecommerce-nav-link-label">Configurar portal</span>
                </NavLink>
              )}
            </>
          )}

          <div className="sidebar-divider" />

          <NavLink
            to="/configuracion"
            className={getDesktopClass}
            onClick={handleProtectedNavClick}
            hidden={!isRouteAllowed('/configuracion')}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
            style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Settings size={20} /> Configuracion
            </div>
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              {effectiveBackupRiskLevel === 1 && (
                <span
                  title="Respaldo recomendado"
                  style={{ display: 'flex', alignItems: 'center' }}
                >
                  <AlertCircle size={18} color="#ff4444" />
                </span>
              )}
              {showLocalBackupIndicators && isVolatile && isVolatileDismissed && (
                <button
                  type="button"
                  onClick={(event) => {
                    event.preventDefault();
                    setVolatileDismissed(false);
                  }}
                  title="Riesgo de pérdida de datos"
                  style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: 0,
                    display: 'flex',
                    alignItems: 'center'
                  }}
                >
                  <ShieldAlert size={18} color="#d97706" />
                </button>
              )}
            </div>
          </NavLink>

          <NavLink
            to="/acerca-de"
            className={getDesktopClass}
            onClick={handleProtectedNavClick}
            aria-disabled={isBackupLoading}
            tabIndex={isBackupLoading ? -1 : 0}
          >
            <Info size={20} /> Acerca de
          </NavLink>

          {renderGlobalTools('desktop')}

          {hasMenuAction && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                marginTop: '6px'
              }}
            >
              {updateAvailable && (
                <button
                  type="button"
                  onClick={runUpdate}
                  disabled={isUpdating || isBackupLoading}
                  style={updateButtonStyle}
                  aria-label="Actualizar sistema"
                >
                  <RefreshCw size={16} />
                  {isUpdating ? 'Actualizando...' : 'Actualizar Sistema'}
                </button>
              )}

              {isInstallable && (
                <button
                  type="button"
                  onClick={requestInstall}
                  disabled={isInstalling || isBackupLoading}
                  style={installButtonStyle}
                  aria-label="Instalar app"
                >
                  <Download size={16} />
                  {isInstalling ? 'Instalando...' : installButtonLabel}
                </button>
              )}
            </div>
          )}

          {isActiveStaff && (
            <StaffLogoutAction
              className="nav-link staff-logout-action"
              disabled={isBackupLoading}
            />
          )}
        </div>
      </nav>
    </>
  );
}

export default Navbar;
