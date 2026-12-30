import { operationalSurface, recoverySurface } from '../../pwa/bootSurface';
import { usePublishBotScreen } from '../../hooks/useBotScreenContext';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { UNSAFE_DataRouterContext } from 'react-router-dom';
import { useNavigationGuard } from '../../hooks/useNavigationGuard';
import { showConfirmModal, showMessageModal } from '../../services/utils';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import { getAvailabilityDetail, getAvailabilityLabel } from '../../utils/ecommerceAvailability';
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Cloud,
  Eye,
  EyeOff,
  LoaderCircle,
  Lock,
  PackagePlus,
  Palette,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Store
} from 'lucide-react';
import toast from 'react-hot-toast';
import { useAppStore } from '../../store/useAppStore';
import { evaluateEcommercePortalAccess } from '../../pages/settingsPageAccess';
import { productRepository } from '../../services/products/productRepository';
import {
  getEcommercePortal,
  listPublishedProducts,
  saveEcommercePortal,
  savePublishedProduct,
  setProductSharePromotionEligibility,
  setProductPublished
} from '../../services/ecommerce/ecommerceAdminService';
import {
  ECOMMERCE_CATALOG_SYNC_REQUEST_EVENT
} from '../../services/ecommerce/ecommerceCatalogSyncService';
import { buildPublicStoreUrl } from '../../config/publicOrigins';
import { copyTextWithFallback } from '../../utils/copyTextWithFallback';
import { getLicenseKeyFromDetails } from '../../services/sync/syncConstants';
import { IMAGE_UPLOAD_PURPOSES, uploadImageFile } from '../../services/storage/imageUploadService';
import { reconcileLocalProductImageUploads } from '../../services/products/productImageLifecycleCoordinator';
import Logger from '../../services/Logger';
import EcommerceProductPublishModal from './EcommerceProductPublishModal';
import ProductShareMenu from './ProductShareMenu';
import EcommerceCatalogSyncPanel, {
  EcommerceCatalogSyncBadge
} from './EcommerceCatalogSyncPanel';
import EcommerceBusinessInformationPanel from './EcommerceBusinessInformationPanel';
import EcommerceOperatingHoursSettings from './EcommerceOperatingHoursSettings';
import EcommerceOrderPauseControl from './EcommerceOrderPauseControl';
import EcommercePortalCustomizationPanel from './EcommercePortalCustomizationPanel';
import EcommerceSiteBuilderFoundation from './EcommerceSiteBuilderFoundation';
import EcommerceProBenefitsPanel from './EcommerceProBenefitsPanel';
import EcommerceProHint from './EcommerceProHint';
import './EcommercePortalSettings.css';

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,62})[a-z0-9]$/;
const POSTAL_CODE_PATTERN = /^\d{5}$/;
const UNKNOWN_ADDRESS_PART_PATTERN = /^(?:s\/?n|sin n[uú]mero)$/i;
const STATUS_LABELS = {
  draft: 'Borrador',
  published: 'Publicado',
  paused: 'Pausado',
  disabled: 'Deshabilitado'
};
const STOCK_WARNING_COPY = Object.freeze({
  out_of_stock: 'Publicado sin stock',
  source_missing: 'Producto original no encontrado',
  inactive_source: 'Producto original inactivo',
  unverified: 'No se pudo verificar el stock'
});
const SHARE_PROMOTION_STATUS_COPY = Object.freeze({
  approval_required: 'La revisión publicitaria de este producto está pendiente.',
  approval_stale: 'La ficha o clasificación cambió; revisa de nuevo su publicidad.',
  approved: 'La revisión publicitaria está confirmada para esta ficha.',
  source_unverified: 'No se comparte sin un producto original verificable de esta licencia.',
  source_inactive: 'El producto original está inactivo o eliminado.',
  classification_unknown: 'No se comparte con clasificación sanitaria desconocida.',
  classification_pending: 'La clasificación sanitaria está pendiente de confirmar.',
  classification_contradictory: 'La clasificación sanitaria contradice los datos de receta.',
  prescription_restricted: 'Los medicamentos con receta o controlados no se comparten.'
});
const LOCAL_CATALOG_PAGE_SIZE = 50;

const numberOr = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const publicUrl = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^https:\/\//i.test(text) ? text : '';
};

const IMAGE_INTENT_PRESERVE = 'preserve';
const IMAGE_INTENT_SET = 'set';
const IMAGE_INTENT_CLEAR = 'clear';
const PORTAL_SECTIONS = Object.freeze([
  { id: 'information', label: 'Información', Icon: Store },
  { id: 'catalog', label: 'Catálogo', Icon: PackagePlus },
  { id: 'operation', label: 'Operación', Icon: Clock3 },
  { id: 'design', label: 'Diseño', Icon: Palette },
  { id: 'nube', label: 'Lanzo Nube', Icon: Cloud }
]);

const DEFAULT_PORTAL_FEATURES = Object.freeze({
  customSlug: false,
  deliveryPickupSettings: 'basic',
  maxPublishedProducts: 10,
  cloudCatalogSource: false,
  brandingCustomization: 'basic',
  layoutCustomization: 'template_only',
  stockVisibility: false,
  realtimeOrders: false,
  productSharing: false
});
const hasMissingNubeBenefits = (features = {}) => {
  const rawProductLimit = features.maxPublishedProducts;
  const productLimit = Number(rawProductLimit);
  const hasFiniteProductLimit = rawProductLimit !== null
    && rawProductLimit !== undefined
    && rawProductLimit !== ''
    && Number.isFinite(productLimit)
    && productLimit >= 0;

  return features.layoutCustomization === 'template_only'
    || features.brandingCustomization === 'basic'
    || features.deliveryPickupSettings === 'basic'
    || features.customSlug === false
    || features.cloudCatalogSource === false
    || features.stockVisibility === false
    || features.realtimeOrders === false
    || hasFiniteProductLimit;
};

const isPlainObject = (value) => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const portalCustomization = (portal) => ({
  templateCode: portal?.templateCode || 'classic',
  theme: portal?.theme || {},
  logo: { value: publicUrl(portal?.logoUrl) || null, intent: IMAGE_INTENT_PRESERVE },
  cover: { value: publicUrl(portal?.coverImageUrl) || null, intent: IMAGE_INTENT_PRESERVE },
  valid: true
});

const portalForm = (portal, profile) => ({
  name: portal?.name || (!portal ? profile?.name : '') || '',
  headline: portal?.headline || '',
  description: portal?.description || '',
  whatsappPhone: portal?.whatsappPhone || (!portal ? profile?.phone : '') || '',
  contactEmail: portal?.contactEmail || (!portal ? profile?.email : '') || '',
  addressStreet: portal?.addressStreet || '',
  addressNeighborhood: portal?.addressNeighborhood || '',
  addressMunicipality: portal?.addressMunicipality || '',
  addressState: portal?.addressState || '',
  addressPostalCode: portal?.addressPostalCode || '',
  pickupEnabled: portal?.pickupEnabled !== false,
  deliveryEnabled: portal?.deliveryEnabled === true,
  minOrderTotal: String(portal?.minOrderTotal ?? 0),
  status: portal?.status || 'draft',
  slug: portal?.slug || '',
  logoUrl: portal?.logoUrl || publicUrl(profile?.logo)
});

function StateMessage({ error, onRetry }) {
  return (
    <div
      className={`ecom-admin-state ${error ? 'is-error' : ''}`}
      role={error ? 'alert' : 'status'}
    >
      {error
        ? <AlertTriangle size={30} />
        : <LoaderCircle className="ecom-admin-spin" size={30} />}
      <strong>{error ? 'No se pudo cargar el portal' : 'Cargando portal online...'}</strong>
      <span>{error || 'Validando la licencia y la configuracion publicada.'}</span>
      {error && (
        <button type="button" className="btn btn-secondary" ref={recoverySurface} onClick={onRetry}>
          <RefreshCw size={16} /> Reintentar
        </button>
      )}
    </div>
  );
}

function StockReviewBanner({ snapshot }) {
  const outOfStockCount = Number(snapshot?.outOfStockCount || 0);
  const reviewCount = (
    Number(snapshot?.sourceMissingCount || 0)
    + Number(snapshot?.inactiveSourceCount || 0)
    + Number(snapshot?.unverifiedCount || 0)
  );

  if (outOfStockCount <= 0 && reviewCount <= 0) return null;

  return (
    <div className="ecom-admin-stock-alerts" aria-live="polite">
      {outOfStockCount > 0 && (
        <div className="ecom-admin-stock-alert" role="alert">
          <AlertTriangle size={21} aria-hidden="true" />
          <div>
            <strong>Productos publicados sin stock</strong>
            <p>
              {outOfStockCount === 1
                ? 'Tienes 1 producto publicado sin stock.'
                : `Tienes ${outOfStockCount} productos publicados que no cuentan con inventario disponible.`}
              {' '}Agrega existencias o despublicalos para evitar pedidos que no puedas completar.
            </p>
          </div>
        </div>
      )}
      {reviewCount > 0 && (
        <div className="ecom-admin-stock-alert is-review" role="status">
          <AlertTriangle size={21} aria-hidden="true" />
          <div>
            <strong>Algunos productos publicados requieren revision</strong>
            <p>
              Hay {reviewCount === 1 ? '1 producto' : `${reviewCount} productos`} cuya referencia o inventario no pudo confirmarse.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

function BusinessCapabilityReviewBanner({ products }) {
  const reviewCount = products.filter(
    (product) => product.businessCapabilityStatus === 'requires_review'
  ).length;

  if (reviewCount === 0) return null;

  return (
    <div className="ecom-admin-stock-alerts" aria-live="polite">
      <div className="ecom-admin-stock-alert is-review" role="alert">
        <AlertTriangle size={21} aria-hidden="true" />
        <div>
          <strong>
            {reviewCount === 1
              ? '1 producto requiere revisión por rubro'
              : `${reviewCount} productos requieren revisión por rubro`}
          </strong>
          <p>
            Algunos productos utilizan funciones que no están disponibles para el
            rubro actual del negocio. Revisa su publicación o publícalos sin extras.
          </p>
        </div>
      </div>
    </div>
  );
}

function PublicationBadge({ product }) {
  return (
    <span className={`ecom-admin-mini-status ${product.isPublished ? 'is-on' : ''}`}>
      {product.isPublished ? 'Publicado' : 'Despublicado'}
    </span>
  );
}

const needsCatalogAttention = (product, stockById, canSyncCatalog) => (
  Boolean(STOCK_WARNING_COPY[stockById.get(String(product.id))?.status] && product.isPublished)
  || ['requires_review', 'hidden_incompatible'].includes(
    product.businessCapabilityStatus || product.publicConfigurationMode
  )
  || (canSyncCatalog && ['review', 'error'].includes(product.syncStatus))
);

export const filterPublicCatalog = (products, search, status, stockById, canSyncCatalog) => {
  const query = search.trim().toLocaleLowerCase('es-MX');
  return products.filter((product) => {
    if (status === 'published' && !product.isPublished) return false;
    if (status === 'hidden' && product.isPublished) return false;
    if (status === 'attention' && !needsCatalogAttention(product, stockById, canSyncCatalog)) return false;
    return !query || [
      product.publicName, product.categoryName, product.description
    ].some((value) => String(value || '').toLocaleLowerCase('es-MX').includes(query));
  });
};

function PortalLeaveGuard({ informationDirty, catalogDirty, operationDirty, designDirty }) {
  const sections = [
    informationDirty && 'Información',
    catalogDirty && 'Catálogo',
    operationDirty && 'Operación',
    designDirty && 'Diseño'
  ].filter(Boolean);
  useNavigationGuard({
    enabled: sections.length > 0,
    title: '¿Salir sin guardar?',
    message: sections.length > 1
      ? 'Tienes cambios sin guardar en ' + sections.join(', ') + '.'
      : designDirty
        ? 'Tienes modificaciones de Diseño que todavía no se han guardado.'
        : operationDirty
          ? 'Tienes horarios modificados que todavía no se han guardado.'
          : catalogDirty
            ? 'Tienes cambios sin guardar en un producto del Catálogo.'
            : 'Tienes cambios en Información que todavía no se han guardado.',
    confirmButtonText: 'Salir sin guardar',
    cancelButtonText: 'Continuar editando'
  });
  return null;
}

function StoreHealth({ portal, requirements, products, operations, hasUnsavedChanges, onNavigate }) {
  const eligiblePublished = products.some((product) => (
    product.isPublished
    && !['requires_review', 'hidden_incompatible'].includes(product.businessCapabilityStatus)
    && !['requires_review', 'hidden_incompatible'].includes(product.publicConfigurationMode)
  ));
  const addressComplete = requirements.street && requirements.neighborhood
    && requirements.municipality && requirements.state && requirements.postalCode;
  const hoursReady = portal.businessHoursEnabled !== true
    || (operations?.hours?.weekly || []).some((day) => day?.isOpen === true);
  const problems = [
    ...(!requirements.whatsapp
      ? [{ category: 'Preparación', label: 'Falta un WhatsApp válido', section: 'information' }]
      : []),
    ...(!addressComplete
      ? [{ category: 'Preparación', label: 'Completa la dirección', section: 'information' }]
      : []),
    ...(!hoursReady
      ? [{ category: 'Operación', label: 'Revisa los horarios', section: 'operation' }]
      : []),
    ...(!eligiblePublished
      ? [{ category: 'Catálogo', label: 'No hay productos publicados elegibles', section: 'catalog' }]
      : []),
    ...(portal.status === 'published' && portal.ordersPaused === true
      ? [{ category: 'Operación', label: 'Los pedidos están pausados', section: 'operation' }]
      : [])
  ];
  const statusLabel = STATUS_LABELS[portal.status] || portal.status;
  const summary = problems.length > 0
    ? `${problems.length} ${problems.length === 1 ? 'aspecto por revisar' : 'aspectos por revisar'}`
    : portal.status === 'published'
      ? 'Sin pendientes detectados'
      : portal.status === 'paused'
        ? 'No recibe pedidos'
        : portal.status === 'draft'
          ? 'Aún sin publicar'
          : 'Sin pendientes de preparación';
  return (
    <div className="ecom-info-health" aria-label="Estado de la tienda">
      <details>
        <summary>
          <span className="ecom-info-health__summary">
            <span className={`ecom-admin-status status-${portal.status}`}>{statusLabel}</span>
            <span>{summary}</span>
            {hasUnsavedChanges && <span className="ecom-info-health__draft">Cambios sin guardar</span>}
          </span>
          <span className="ecom-info-health__toggle">Ver detalles</span>
        </summary>
        <ul>
          {problems.length === 0 && <li><span>Sin aspectos pendientes en los datos confirmados.</span></li>}
          {problems.map((issue) => (
            <li key={issue.label}>
              <span><strong>{issue.category}</strong> · {issue.label}</span>
              <button type="button" onClick={() => onNavigate(issue.section)}>Revisar</button>
            </li>
          ))}
          {!(portal.status === 'published' && portal.ordersPaused === true) && (
            <li>
              <span><strong>Pedidos</strong> · {portal.status === 'published'
                ? 'Activos'
                : 'No disponibles mientras la tienda no esté publicada'}</span>
              {portal.status === 'published' && (
                <button type="button" onClick={() => onNavigate('operation')}>Revisar</button>
              )}
            </li>
          )}
          {hasUnsavedChanges && <li><span>Los cambios locales no están incluidos en este estado.</span></li>}
        </ul>
      </details>
    </div>
  );
}

export default function EcommercePortalSettings({ requestedSection = null }) {
  const companyProfile = useAppStore((state) => state.companyProfile);
  const canAccess = useAppStore((state) => state.canAccess);
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const currentDeviceRole = useAppStore((state) => state.currentDeviceRole);
  const currentStaffUser = useAppStore((state) => state.currentStaffUser);
  const isLicenseInitializing = useAppStore((state) => state._isInitializing);
  const licenseStatus = useAppStore((state) => state.licenseStatus);
  const stockSnapshot = useAppStore(
    (state) => state.ecommercePublishedStockAlertSnapshot
  );
  const stockLoading = useAppStore(
    (state) => state.ecommercePublishedStockAlertLoading
  );
  const loadStockAlerts = useAppStore(
    (state) => state.loadEcommercePublishedStockAlerts
  );
  const invalidateStockAlerts = useAppStore(
    (state) => state.invalidateEcommercePublishedStockAlerts
  );
  const reconcileStockProducts = useAppStore(
    (state) => state.reconcileEcommercePublishedStockAlertProducts
  );

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [savingPortal, setSavingPortal] = useState(false);
  const [portal, setPortal] = useState(null);
  const [plan, setPlan] = useState(null);
  const [features, setFeatures] = useState(DEFAULT_PORTAL_FEATURES);
  const [confirmedPlanContext, setConfirmedPlanContext] = useState(null);
  const [isOnline, setIsOnline] = useState(() => (
    typeof navigator === 'undefined' || navigator.onLine !== false
  ));
  const [form, setForm] = useState(() => portalForm(null, companyProfile));
  const [savedForm, setSavedForm] = useState(() => portalForm(null, companyProfile));
  const [products, setProducts] = useState([]);
  const [busyProductId, setBusyProductId] = useState(null);
  const [busySharePromotionProductId, setBusySharePromotionProductId] = useState(null);
  const sharePromotionOperationRef = useRef(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalDirty, setModalDirty] = useState(false);
  const [editingProduct, setEditingProduct] = useState(null);
  const [openingCatalog, setOpeningCatalog] = useState(false);
  const [searchingCatalog, setSearchingCatalog] = useState(false);
  const [loadingMoreCatalog, setLoadingMoreCatalog] = useState(false);
  const [localProducts, setLocalProducts] = useState([]);
  const [localCatalogHasMore, setLocalCatalogHasMore] = useState(false);
  const [categoriesById, setCategoriesById] = useState(new Map());
  const [operations, setOperations] = useState(null);
  const [operationDirty, setOperationDirty] = useState(false);
  const [designDirty, setDesignDirty] = useState(false);
  const [customization, setCustomization] = useState(() => portalCustomization(null));
  const [customizationBusy, setCustomizationBusy] = useState(false);
  const [customizationResetKey, setCustomizationResetKey] = useState(0);
  const [activeSection, setActiveSection] = useState('information');
  usePublishBotScreen('/portal-online', activeSection);
  const [productSearch, setProductSearch] = useState('');
  const [productFilter, setProductFilter] = useState('all');
  const nubeBenefitsHeadingRef = useRef(null);
  const focusNubeBenefitsAfterNavigationRef = useRef(false);
  const catalogRequestSeqRef = useRef(0);
  const latestRequestByKindRef = useRef({
    opening: 0,
    search: 0,
    'load-more': 0
  });
  const catalogSessionRef = useRef(0);
  const localCatalogCursorRef = useRef(null);
  const localCatalogSearchTermRef = useRef('');
  const categoriesByIdRef = useRef(new Map());
  const reservedLink = portal?.slug ? buildPublicStoreUrl(portal.slug) : '';
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  const hasUnsavedChanges = Object.keys(form).some((key) => form[key] !== savedForm[key]);
  const unsavedChangesRef = useRef(false);
  const tabConfirmOpenRef = useRef(false);
  unsavedChangesRef.current = hasUnsavedChanges || (modalOpen && modalDirty) || operationDirty || designDirty;

  useEffect(() => {
    if (!hasUnsavedChanges || typeof window === 'undefined') return undefined;
    const warnBeforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnsavedChanges]);

  const authorizationPending = isLicenseInitializing
    || currentDeviceRole === null
    || (
      currentDeviceRole === 'staff'
      && currentStaffUser === null
      && licenseDetails === null
    );
  const canManageEcommercePortal = evaluateEcommercePortalAccess({
    canAccess,
    currentDeviceRole,
    licenseDetails
  });
  const canUseSiteBuilder = features.layoutCustomization === 'advanced';
  const canUseAdvancedBranding = features.brandingCustomization === 'advanced';
  const canSyncCatalog = features.cloudCatalogSource === true;
  const canReviewSharePromotion = features.productSharing === true
    && portal?.status === 'published'
    && isOnline
    && currentDeviceRole === 'admin';
  const canEditCustomSlug = features.customSlug === true;
  const licenseKey = getLicenseKeyFromDetails(licenseDetails);
  useEffect(() => () => {
    sharePromotionOperationRef.current?.abort();
  }, [licenseKey, portal?.id, canReviewSharePromotion, activeSection, authorizationPending, canManageEcommercePortal]);

  const publishedCount = products.filter((product) => product.isPublished).length;
  const rawProductLimit = Number(features.maxPublishedProducts);
  const hasUnlimitedPublishedProducts = rawProductLimit < 0;
  const maxProducts = hasUnlimitedPublishedProducts
    ? Number.MAX_SAFE_INTEGER
    : Number.isFinite(rawProductLimit)
      ? Math.max(0, Math.floor(rawProductLimit))
      : 10;
  const limitReached = !hasUnlimitedPublishedProducts && publishedCount >= maxProducts;
  const licenseLifecycle = String(
    licenseStatus
    || licenseDetails?.lifecycle_state
    || licenseDetails?.status
    || ''
  ).trim().toLowerCase();
  const confirmedFreeLocal = String(confirmedPlanContext?.plan?.code || '').toLowerCase() === 'free_trial'
    && confirmedPlanContext?.plan?.isPro !== true;
  const hasConfirmedEntitlementGap = isPlainObject(confirmedPlanContext?.features)
    && hasMissingNubeBenefits(confirmedPlanContext.features);
  const showNubeBenefits = !authorizationPending
    && canManageEcommercePortal
    && isOnline
    && !loading
    && !error
    && licenseDetails?.valid !== false
    && licenseLifecycle === 'active'
    && confirmedFreeLocal
    && hasConfirmedEntitlementGap;
  const visibleSections = showNubeBenefits
    ? PORTAL_SECTIONS
    : PORTAL_SECTIONS.filter(({ id }) => id !== 'nube');
  const showAdvancedBrandingEditor = !canUseSiteBuilder && canUseAdvancedBranding;

  useEffect(() => {
    if (!requestedSection) return;
    if (requestedSection === 'nube') {
      setActiveSection(showNubeBenefits ? 'nube' : 'information');
    } else if (PORTAL_SECTIONS.some(({ id }) => id === requestedSection)) {
      setActiveSection(requestedSection);
    }
  }, [requestedSection, showNubeBenefits]);

  useEffect(() => {
    if (activeSection === 'nube' && !showNubeBenefits) {
      setActiveSection('information');
    }
  }, [activeSection, showNubeBenefits]);

  useEffect(() => {
    if (activeSection !== 'nube' || !focusNubeBenefitsAfterNavigationRef.current) return;
    focusNubeBenefitsAfterNavigationRef.current = false;
    nubeBenefitsHeadingRef.current?.focus();
  }, [activeSection]);

  const openNubeBenefits = useCallback(() => {
    if (!showNubeBenefits) return;
    focusNubeBenefitsAfterNavigationRef.current = true;
    setActiveSection('nube');
  }, [showNubeBenefits]);

  const requestSection = (nextId, focusTab = false) => {
    if (!nextId || nextId === activeSection || tabConfirmOpenRef.current) return;
    const move = () => {
      tabConfirmOpenRef.current = false;
      if (activeSection === 'catalog' && nextId !== 'catalog' && !modalOpen) {
        catalogSessionRef.current += 1;
        catalogRequestSeqRef.current += 1;
        setOpeningCatalog(false);
      }
      setOperationDirty(false);
      setDesignDirty(false);
      setActiveSection(nextId);
      if (focusTab) document.getElementById('ecom-portal-tab-' + nextId)?.focus();
    };
    const hasDirtyDesign = activeSection === 'design' && designDirty;
    const hasDirtyOperation = activeSection === 'operation' && operationDirty;
    if (!hasDirtyDesign && !hasDirtyOperation) return move();
    tabConfirmOpenRef.current = true;
    showMessageModal(
      hasDirtyDesign
        ? 'Tienes modificaciones de Diseño que todavía no se han guardado.'
        : 'Tienes horarios modificados que todavía no se han guardado.',
      move,
      {
        type: 'warning',
        title: '¿Salir sin guardar?',
        confirmButtonText: 'Salir sin guardar',
        cancelButtonText: 'Continuar editando',
        showCancel: true,
        isDismissible: false,
        onCancel: () => { tabConfirmOpenRef.current = false; }
      }
    );
  };

  const handleTabKeyDown = (event, currentId) => {
    const currentIndex = visibleSections.findIndex(({ id }) => id === currentId);
    let nextIndex = currentIndex;

    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % visibleSections.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + visibleSections.length) % visibleSections.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = visibleSections.length - 1;
    else return;

    event.preventDefault();
    const nextId = visibleSections[nextIndex]?.id;
    requestSection(nextId, true);
  };
  const requirementsFor = (candidate) => ({
    whatsapp: candidate.whatsappPhone.replace(/\D/g, '').length >= 8,
    street: candidate.addressStreet.trim().length > 0,
    neighborhood: candidate.addressNeighborhood.trim().length > 0,
    municipality: (
      candidate.addressMunicipality.trim().length >= 2
      && !UNKNOWN_ADDRESS_PART_PATTERN.test(candidate.addressMunicipality.trim())
    ),
    state: candidate.addressState.trim().length > 0,
    postalCode: POSTAL_CODE_PATTERN.test(candidate.addressPostalCode.trim())
  });
  const publicationRequirements = requirementsFor(form);
  const persistedRequirements = portal ? requirementsFor(portalForm(portal, null)) : null;
  const linkedRefs = useMemo(
    () => new Set(products.map((item) => item.localProductRef).filter(Boolean)),
    [products]
  );
  const stockByPublishedProductId = useMemo(() => new Map(
    (stockSnapshot?.products || []).map((result) => [
      String(result.publishedProductId),
      result
    ])
  ), [stockSnapshot]);
  const filteredProducts = useMemo(() => filterPublicCatalog(
    products, productSearch, productFilter, stockByPublishedProductId, canSyncCatalog
  ), [products, productSearch, productFilter, stockByPublishedProductId, canSyncCatalog]);

  const evaluateStock = useCallback(async ({
    nextPortal,
    nextProducts,
    reason
  }) => {
    invalidateStockAlerts?.({ reason });
    return loadStockAlerts?.({
      force: true,
      reason,
      background: true,
      portal: nextPortal,
      publishedProducts: nextProducts
    });
  }, [invalidateStockAlerts, loadStockAlerts]);

  const loadProducts = useCallback(async (assertCurrent) => {
    const result = await listPublishedProducts();
    if (typeof assertCurrent === 'function') assertCurrent();
    if (!result.success) throw new Error(result.message);
    const nextProducts = result.products || [];
    setProducts(nextProducts);
    return nextProducts;
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    setConfirmedPlanContext(null);
    const result = await getEcommercePortal();
    if (!result.success) {
      setError(result.message);
      setLoading(false);
      return;
    }

    const nextPortal = result.portal || null;
    setPortal(nextPortal);
    setCustomization(portalCustomization(nextPortal));
    setPlan(result.plan || null);
    setFeatures(result.features || DEFAULT_PORTAL_FEATURES);
    if (typeof result.plan?.code === 'string' && isPlainObject(result.features)) {
      setConfirmedPlanContext({ plan: result.plan, features: result.features });
    }
    const loadedForm = portalForm(nextPortal, companyProfile);
    setForm(loadedForm);
    setSavedForm(loadedForm);
    setOperations(result);

    try {
      const nextProducts = nextPortal ? await loadProducts() : [];
      if (!nextPortal) setProducts([]);
      await evaluateStock({
        nextPortal,
        nextProducts,
        reason: 'portal-online-load'
      });
    } catch (productError) {
      setError(productError.message);
    }
    setLoading(false);
  }, [companyProfile, evaluateStock, loadProducts]);

  useEffect(() => {
    if (authorizationPending || !canManageEcommercePortal || unsavedChangesRef.current) return;
    void load();
  }, [authorizationPending, canManageEcommercePortal, load]);

  useEffect(() => {
    if (authorizationPending || !canManageEcommercePortal || !licenseKey) return undefined;
    let inFlight = false;
    const reconcile = () => {
      if (inFlight || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
      inFlight = true;
      void reconcileLocalProductImageUploads({ licenseKey }).catch((error) => {
        Logger.warn('[Ecommerce] No se pudo reconciliar una carga antigua de imagen.', error?.code || 'IMAGE_RECONCILE_SKIPPED');
      }).finally(() => { inFlight = false; });
    };
    reconcile();
    if (typeof window !== 'undefined') window.addEventListener('online', reconcile);
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('online', reconcile);
    };
  }, [authorizationPending, canManageEcommercePortal, licenseKey]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const handleOffline = () => {
      setIsOnline(false);
      setConfirmedPlanContext(null);
    };
    const handleOnline = () => {
      setIsOnline(true);
      if (!authorizationPending && canManageEcommercePortal && !unsavedChangesRef.current) void load();
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [authorizationPending, canManageEcommercePortal, load]);

  const handleCustomizationChange = useCallback((nextCustomization) => {
    setCustomization(nextCustomization);
  }, []);

  const updateForm = (field) => (event) => {
    const value = event.target.type === 'checkbox'
      ? event.target.checked
      : event.target.value;
    setForm((current) => ({ ...current, [field]: value }));
  };

  const validatePortal = (candidate) => {
    if (!candidate.name.trim()) return 'El nombre publico del negocio es obligatorio.';
    if (portal && candidate.name.trim() !== portal.name.trim()) {
      return 'El nombre del negocio queda protegido después de crear la tienda.';
    }
    if (canEditCustomSlug && candidate.slug.trim() && !SLUG_PATTERN.test(candidate.slug.trim())) {
      return 'El slug debe tener entre 3 y 64 caracteres, usar minusculas, numeros o guiones y no iniciar ni terminar con guion.';
    }
    const phone = candidate.whatsappPhone.replace(/\D/g, '');
    if (candidate.whatsappPhone.trim() && phone.length < 8) {
      return 'WhatsApp debe tener al menos 8 digitos.';
    }
    if (
      candidate.contactEmail.trim()
      && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate.contactEmail.trim())
    ) {
      return 'Ingresa un correo electrónico válido.';
    }
    if (candidate.status === 'published' && phone.length < 8) {
      return 'Agrega un WhatsApp válido antes de publicar la tienda.';
    }
    if (
      candidate.addressPostalCode.trim()
      && !POSTAL_CODE_PATTERN.test(candidate.addressPostalCode.trim())
    ) {
      return 'El código postal debe tener exactamente 5 dígitos.';
    }
    if (candidate.status === 'published' && !candidate.addressStreet.trim()) {
      return 'Agrega la calle o avenida antes de publicar la tienda. Puedes escribir S/N.';
    }
    if (candidate.status === 'published' && !candidate.addressNeighborhood.trim()) {
      return 'Agrega la colonia o ejido antes de publicar la tienda. Puedes escribir S/N.';
    }
    if (
      candidate.status === 'published'
      && (
        candidate.addressMunicipality.trim().length < 2
        || UNKNOWN_ADDRESS_PART_PATTERN.test(candidate.addressMunicipality.trim())
      )
    ) {
      return 'Agrega un municipio válido antes de publicar la tienda.';
    }
    if (candidate.status === 'published' && !candidate.addressState.trim()) {
      return 'Selecciona el estado antes de publicar la tienda.';
    }
    if (
      candidate.status === 'published'
      && !POSTAL_CODE_PATTERN.test(candidate.addressPostalCode.trim())
    ) {
      return 'Agrega un código postal válido de 5 dígitos antes de publicar la tienda.';
    }
    if (numberOr(candidate.minOrderTotal, -1) < 0) {
      return 'El pedido minimo no puede ser negativo.';
    }
    if (!candidate.pickupEnabled && !candidate.deliveryEnabled) {
      return 'Activa al menos recoger o domicilio.';
    }
    return null;
  };

  const savePortal = async (
    candidate,
    successMessage,
    { validate = true, syncFormOnSuccess = true, statusOnly = false } = {}
  ) => {
    const validationError = validate ? validatePortal(candidate) : null;
    if (validationError) return toast.error(validationError);

    const payload = {
      name: candidate.name.trim(),
      headline: candidate.headline.trim() || null,
      description: candidate.description.trim() || null,
      whatsappPhone: candidate.whatsappPhone.trim() || null,
      contactEmail: candidate.contactEmail.trim().toLowerCase() || null,
      addressStreet: candidate.addressStreet.trim() || null,
      addressNeighborhood: candidate.addressNeighborhood.trim() || null,
      addressMunicipality: candidate.addressMunicipality.trim() || null,
      addressState: candidate.addressState.trim() || null,
      addressPostalCode: candidate.addressPostalCode.trim() || null,
      pickupEnabled: candidate.pickupEnabled,
      deliveryEnabled: candidate.deliveryEnabled,
      minOrderTotal: numberOr(candidate.minOrderTotal, 0),
      status: candidate.status,
      slug: candidate.slug.trim() || null,
      metadata: { source: 'admin_ui' }
    };
    const logo = customization.logo || { value: customization.logoUrl, intent: IMAGE_INTENT_PRESERVE };
    const cover = customization.cover || { value: customization.coverImageUrl, intent: IMAGE_INTENT_PRESERVE };
    const savingDesign = activeSection === 'design';
    const canPersistLogoThroughPortal = !portal || savingDesign || !canUseAdvancedBranding;
    const canPersistCoverThroughPortal = (!portal && canUseAdvancedBranding)
      || (portal && savingDesign && canUseAdvancedBranding);
    const saveLogo = !statusOnly && canPersistLogoThroughPortal && logo.intent === IMAGE_INTENT_SET;
    const saveCover = !statusOnly && canPersistCoverThroughPortal && cover.intent === IMAGE_INTENT_SET;

    if (saveLogo && !logo.file) {
      const logoUrl = publicUrl(logo.value);
      if (!logoUrl) return toast.error('El logo seleccionado no tiene una URL pública válida. Vuelve a elegirlo.');
      payload.logoUrl = logoUrl;
    } else if (!statusOnly && canPersistLogoThroughPortal && logo.intent === IMAGE_INTENT_CLEAR) {
      payload.logoUrl = null;
    } else if (!portal && !statusOnly) {
      const initialLogo = publicUrl(candidate.logoUrl);
      if (initialLogo) payload.logoUrl = initialLogo;
    }

    if (saveCover && !cover.file) {
      const coverImageUrl = publicUrl(cover.value);
      if (!coverImageUrl) return toast.error('La portada seleccionada no tiene una URL pública válida. Vuelve a elegirla.');
      payload.coverImageUrl = coverImageUrl;
    } else if (!statusOnly && canPersistCoverThroughPortal && cover.intent === IMAGE_INTENT_CLEAR) {
      payload.coverImageUrl = null;
    }

    setSavingPortal(true);
    let result;
    try {
      const uploadDraftImage = async (image, purpose, field) => {
        if (!image.file) return publicUrl(image.value);
        const uploaded = await uploadImageFile({ file: image.file, licenseKey, purpose });
        const uploadedUrl = publicUrl(uploaded?.publicUrl);
        if (!uploadedUrl) {
          throw new Error(`No se obtuvo una URL pública válida para ${field === 'logo' ? 'el logo' : 'la portada'}.`);
        }
        const savedImage = { value: uploadedUrl, intent: IMAGE_INTENT_SET, file: null };
        setCustomization((current) => ({
          ...current,
          [field]: savedImage,
          [field === 'logo' ? 'logoUrl' : 'coverImageUrl']: uploadedUrl
        }));
        return uploadedUrl;
      };
      if (saveLogo) payload.logoUrl = await uploadDraftImage(logo, IMAGE_UPLOAD_PURPOSES.BUSINESS_LOGO, 'logo');
      if (saveCover) payload.coverImageUrl = await uploadDraftImage(cover, IMAGE_UPLOAD_PURPOSES.BUSINESS_COVER, 'cover');
      result = await saveEcommercePortal(payload);
    } catch (saveError) {
      toast.error(saveError?.message || 'No se pudo guardar el portal online. Intenta nuevamente.');
      return false;
    } finally {
      setSavingPortal(false);
    }

    if (!result.success) return toast.error(result.message);
    const nextPortal = result.portal;
    setPortal(nextPortal);
    setPlan(result.plan || plan);
    setFeatures(result.features || features);
    if (statusOnly) {
      // Only the confirmed status changes; preserve all edits and the saved baseline.
      setForm((current) => ({ ...current, status: nextPortal.status }));
      setSavedForm((current) => ({ ...current, status: nextPortal.status }));
    } else if (syncFormOnSuccess) {
      const persistedForm = portalForm(nextPortal, companyProfile);
      setForm(persistedForm);
      setSavedForm(persistedForm);
    }
    if (savingDesign || !portal || !canUseAdvancedBranding) {
      setCustomization(portalCustomization(nextPortal));
      setCustomizationResetKey((key) => key + 1);
    }
    reconcileStockProducts?.({ portal: nextPortal, publishedProducts: products });
    await evaluateStock({
      nextPortal,
      nextProducts: products,
      reason: 'portal-mutated'
    });
    toast.success(successMessage);
    return true;
  };

  const submitPortal = async (event) => {
    event.preventDefault();
    if (savingPortal) return;
    if (activeSection !== 'information' && hasUnsavedChanges) {
      toast.error('Guarda los cambios de Información antes de guardar el diseño.');
      return;
    }
    await savePortal(
      form,
      portal ? 'Portal actualizado correctamente.' : 'Portal online creado correctamente.'
    );
  };

  const changeStatus = async (status) => {
    if (savingPortal || !portal) return;
    if (status === 'paused' && portal.status === 'published') {
      // The existing upsert writes complete fields; never use the mutable form to pause.
      await savePortal(
        { ...portalForm(portal, null), status: 'paused' },
        'Portal pausado.',
        { validate: false, statusOnly: true, syncFormOnSuccess: false }
      );
      return;
    }
    if (hasUnsavedChanges) {
      toast.error('Guarda los cambios de Información antes de publicar.');
      return;
    }
    const next = { ...form, status };
    const validationError = validatePortal(next);
    if (validationError) {
      setActiveSection('information');
      toast.error(validationError);
      return;
    }
    await savePortal(next, 'Portal publicado.');
  };

  const copyLink = async () => {
    const copied = await copyTextWithFallback(reservedLink);
    if (copied) {
      toast.success('Link reservado copiado.');
    } else {
      toast.error('No se pudo copiar el link en este dispositivo.');
    }
  };

  const shareLink = async () => {
    if (!reservedLink) return;
    if (typeof navigator.share !== 'function') {
      await copyLink();
      return;
    }
    try {
      await navigator.share({
        title: portal?.name || 'Tienda online',
        text: 'Conoce nuestra tienda en linea.',
        url: reservedLink
      });
    } catch (shareError) {
      if (shareError?.name !== 'AbortError') {
        toast.error('No se pudo compartir el link en este dispositivo.');
      }
    }
  };

  const whatsappShareUrl = reservedLink
    ? `https://wa.me/?text=${encodeURIComponent(`Conoce nuestra tienda: ${reservedLink}`)}`
    : '';

  const updateOperations = (result) => {
    if (!result) return;
    setOperations((current) => ({
      ...current,
      ...result,
      hours: result.hours ? { ...current?.hours, ...result.hours } : current?.hours,
      availability: result.availability
        ? { ...current?.availability, ...result.availability }
        : current?.availability,
      portal: result.portal ? { ...current?.portal, ...result.portal } : current?.portal
    }));
    if (result?.portal) {
      const confirmedPortal = { ...portal, ...result.portal };
      setPortal(confirmedPortal);
      if (unsavedChangesRef.current) {
        // Keep the draft when operation settings update the portal in another tab.
        setForm((current) => ({ ...current, status: confirmedPortal.status }));
        setSavedForm((current) => ({ ...current, status: confirmedPortal.status }));
      } else {
        const updatedForm = portalForm(confirmedPortal, companyProfile);
        setForm(updatedForm);
        setSavedForm(updatedForm);
      }
    }
  };

  const loadLocalCatalog = useCallback(async ({
    searchTerm = '',
    cursor = null,
    append = false,
    requestKind = 'search',
    sessionId = catalogSessionRef.current
  } = {}) => {
    const normalizedSearchTerm = String(searchTerm || '').trim();
    const requestId = ++catalogRequestSeqRef.current;
    const requestKindId = (latestRequestByKindRef.current[requestKind] || 0) + 1;
    latestRequestByKindRef.current[requestKind] = requestKindId;
    const setRequestLoading = (value) => {
      if (requestKind === 'opening') setOpeningCatalog(value);
      if (requestKind === 'search') setSearchingCatalog(value);
      if (requestKind === 'load-more') setLoadingMoreCatalog(value);
    };

    setRequestLoading(true);
    if (requestKind === 'search' && !append) {
      setLocalProducts([]);
      setLocalCatalogHasMore(false);
      localCatalogCursorRef.current = null;
    }
    try {
      const categoriesPromise = categoriesByIdRef.current.size > 0
        ? Promise.resolve(null)
        : productRepository.listCategories().catch(() => null);
      const [page, categories] = await Promise.all([
        productRepository.listProductsPage({
          limit: LOCAL_CATALOG_PAGE_SIZE,
          status: 'active',
          cursor,
          searchTerm: normalizedSearchTerm
        }),
        categoriesPromise
      ]);

      const stale = (
        requestId !== catalogRequestSeqRef.current
        || sessionId !== catalogSessionRef.current
      );
      if (stale) return false;
      if (!page || !Array.isArray(page.data)) throw new Error('No se pudo leer el catalogo local.');

      const pageProducts = page.data.filter((product) => product?.id && product.isActive !== false);
      setLocalProducts((currentProducts) => {
        const byId = new Map((append ? currentProducts : []).map((product) => [String(product.id), product]));
        pageProducts.forEach((product) => byId.set(String(product.id), product));
        return Array.from(byId.values());
      });

      const nextCursor = page.nextCursor || null;
      localCatalogCursorRef.current = nextCursor;
      localCatalogSearchTermRef.current = normalizedSearchTerm;
      setLocalCatalogHasMore(Boolean(nextCursor) && pageProducts.length > 0);
      if (categories) {
        const nextCategories = new Map(
          (categories || []).map((category) => [category.id, category.name])
        );
        categoriesByIdRef.current = nextCategories;
        setCategoriesById(nextCategories);
      }
      return true;
    } catch (catalogError) {
      const stale = (
        requestId !== catalogRequestSeqRef.current
        || sessionId !== catalogSessionRef.current
      );
      if (!stale) {
        toast.error(catalogError?.message || 'No se pudo leer el catalogo local.');
      }
      return false;
    } finally {
      const stillLatestForKind = (
        latestRequestByKindRef.current[requestKind] === requestKindId
        && sessionId === catalogSessionRef.current
      );
      if (stillLatestForKind) setRequestLoading(false);
    }
  }, []);

  const searchLocalProducts = useCallback((searchTerm) => loadLocalCatalog({
    searchTerm,
    requestKind: 'search',
    sessionId: catalogSessionRef.current
  }), [loadLocalCatalog]);

  const loadMoreLocalProducts = useCallback((searchTerm) => {
    const normalizedSearchTerm = String(searchTerm || '').trim();
    if (localCatalogSearchTermRef.current !== normalizedSearchTerm) {
      return Promise.resolve(false);
    }
    const cursor = localCatalogCursorRef.current;
    if (!cursor) return Promise.resolve(true);
    return loadLocalCatalog({
      searchTerm: normalizedSearchTerm,
      cursor,
      append: true,
      requestKind: 'load-more',
      sessionId: catalogSessionRef.current
    });
  }, [loadLocalCatalog]);

  const closeProductModal = useCallback(() => {
    catalogSessionRef.current += 1;
    catalogRequestSeqRef.current += 1;
    setSearchingCatalog(false);
    setLoadingMoreCatalog(false);
    setModalOpen(false);
    setModalDirty(false);
  }, []);

  const openNewProduct = async () => {
    if (!portal) return toast.error('Primero crea el portal online.');
    if (limitReached) {
      return toast.error('Plan Free permite publicar hasta 10 productos.');
    }
    const sessionId = catalogSessionRef.current + 1;
    catalogSessionRef.current = sessionId;
    if (!(await loadLocalCatalog({ requestKind: 'opening', sessionId }))) return;
    if (sessionId !== catalogSessionRef.current) return;
    setEditingProduct(null);
    setModalOpen(true);
  };

  const openEditProduct = async (product) => {
    const sessionId = catalogSessionRef.current + 1;
    catalogSessionRef.current = sessionId;
    if (!(await loadLocalCatalog({ requestKind: 'opening', sessionId }))) return;
    if (sessionId !== catalogSessionRef.current) return;
    let sourceProduct = null;
    try {
      sourceProduct = product?.localProductRef
        ? await productRepository.getProductById(product.localProductRef)
        : null;
    } catch {
      if (sessionId !== catalogSessionRef.current) return;
      toast.error('No se pudo leer el producto original. El editor no se abrió. Intenta nuevamente.');
      return;
    }
    if (sessionId !== catalogSessionRef.current) return;
    if (sourceProduct?.id) {
      setLocalProducts((current) => {
        const byId = new Map(current.map((item) => [String(item.id), item]));
        byId.set(String(sourceProduct.id), sourceProduct);
        return Array.from(byId.values());
      });
    }
    setEditingProduct(product);
    setModalOpen(true);
  };

  const refreshAfterProductMutation = async (reason) => {
    const nextProducts = await loadProducts();
    reconcileStockProducts?.({ portal, publishedProducts: nextProducts });
    await evaluateStock({ nextPortal: portal, nextProducts, reason });
    return nextProducts;
  };

  const requestCatalogSync = (productIds = [], reason = 'portal-product-change') => {
    if (!canSyncCatalog) return;
    window.dispatchEvent(new CustomEvent(ECOMMERCE_CATALOG_SYNC_REQUEST_EVENT, {
      detail: {
        productIds,
        fullReconcile: productIds.length === 0,
        reason
      }
    }));
  };

  const saveProduct = async (payload) => {
    const result = await savePublishedProduct(payload);
    if (!result.success) {
      toast.error(result.message);
      return false;
    }

    // Persistence succeeded. Failures below must not invite a second write.
    let refreshFailed = false;
    let syncRequestFailed = false;
    try {
      await refreshAfterProductMutation('published-product-saved');
    } catch {
      refreshFailed = true;
    }
    try {
      requestCatalogSync([payload.localProductRef], 'published-product-saved');
    } catch {
      syncRequestFailed = true;
    }
    if (refreshFailed) {
      toast.error('Producto guardado, pero no se pudieron actualizar la lista o los indicadores. Recarga la página para consultar los datos recientes.');
    }
    if (syncRequestFailed) {
      toast.error('Producto guardado, pero no se pudo solicitar la sincronización del catálogo.');
    }
    if (!refreshFailed && !syncRequestFailed) {
      toast.success(canSyncCatalog
        ? 'Publicación guardada. Se solicitó la sincronización del catálogo.'
        : 'Publicación guardada.');
    }
    return true;
  };

  const toggleProduct = async (product) => {
    if (!product.isPublished && limitReached) {
      return toast.error('Llegaste al límite de productos publicados de tu plan.');
    }
    setBusyProductId(product.id);
    let result;
    try {
      result = await setProductPublished(product.id, !product.isPublished);
    } catch {
      toast.error('No se pudo cambiar la publicación del producto.');
      return;
    } finally {
      setBusyProductId(null);
    }
    if (!result.success) return toast.error(result.message);

    let refreshFailed = false;
    let syncRequestFailed = false;
    try {
      await refreshAfterProductMutation('published-product-toggled');
    } catch {
      refreshFailed = true;
    }
    try {
      requestCatalogSync([product.localProductRef], 'published-product-toggled');
    } catch {
      syncRequestFailed = true;
    }
    if (refreshFailed) {
      toast.error('Publicación actualizada, pero no se pudieron refrescar la lista o los indicadores. Recarga la página para consultar los datos recientes.');
    }
    if (syncRequestFailed) {
      toast.error('Publicación actualizada, pero no se pudo solicitar la sincronización del catálogo.');
    }
    if (!refreshFailed && !syncRequestFailed) {
      toast.success(product.isPublished ? 'Producto despublicado.' : 'Producto publicado.');
    }
  };

  const updateSharePromotionEligibility = async (product, eligible) => {
    if (sharePromotionOperationRef.current || !canReviewSharePromotion || !canManageEcommercePortal || authorizationPending) return;

    const controller = new AbortController();
    sharePromotionOperationRef.current = controller;
    setBusySharePromotionProductId(product.id);
    let unsubscribe = () => {};
    let assertCurrent;
    try {
      const actor = actorRuntimeController.capture('ecommerce');
      const expectedRevision = eligible ? product.sharePromotionRevision : null;
      assertCurrent = () => {
        const current = actor.assertCurrent('settings');
        const store = useAppStore.getState();
        if (controller.signal.aborted
          || current.actorType !== 'admin'
          || store.currentDeviceRole !== 'admin'
          || getLicenseKeyFromDetails(store.licenseDetails) !== licenseKey) {
          throw new Error('La sesión cambió. Vuelve a revisar el producto.');
        }
      };
      assertCurrent();
      unsubscribe = actorRuntimeController.subscribe(() => {
        try {
          assertCurrent();
        } catch {
          controller.abort();
        }
      });

      if (eligible && !expectedRevision) {
        await loadProducts(assertCurrent);
        assertCurrent();
        toast.error('No se pudo verificar la revisión anterior. Revisa nuevamente la ficha actualizada.');
        return;
      }

      const productName = product.publicName || 'este producto';
      const confirmationMessage = eligible
        ? `Producto: ${productName}\n\nConfirma que revisaste la ficha pública actual y que su publicidad puede compartirse mediante un enlace individual, conforme a los requisitos sanitarios y del canal. Los productos con receta, controlados y antibióticos siguen bloqueados.`
        : `Producto: ${productName}\n\nEl enlace individual y sus metadatos dejarán de estar disponibles hasta una nueva revisión.`;
      const confirmed = await showConfirmModal(confirmationMessage, {
        title: eligible ? 'Confirmar revisión publicitaria' : 'Revocar revisión publicitaria',
        confirmButtonText: eligible ? 'Confirmar revisión' : 'Revocar revisión',
        cancelButtonText: 'Cancelar',
        initialFocus: 'cancel',
        cancelOnEscape: true,
        resolveOnDismiss: true,
        signal: controller.signal
      });
      if (!confirmed) return;
      assertCurrent();

      const result = await setProductSharePromotionEligibility(
        product.id,
        eligible,
        expectedRevision,
        assertCurrent
      );
      assertCurrent();
      if (!result.success) {
        if (result.code === 'ECOMMERCE_PRODUCT_SHARE_REVIEW_STALE') {
          try {
            await loadProducts(assertCurrent);
          } catch {
            // Keep the conflict message useful even if refreshing the list fails.
          }
          assertCurrent();
          toast.error('La ficha cambió desde que la abriste. Actualiza y revisa nuevamente antes de confirmar.');
          return;
        }
        toast.error(result.message);
        return;
      }
      await loadProducts(assertCurrent);
      assertCurrent();
      toast.success(eligible
        ? 'Revisión publicitaria confirmada para la ficha actual.'
        : 'Revisión revocada. El enlace individual dejó de estar disponible.');
    } catch {
      if (!controller.signal.aborted) {
        toast.error('No se pudo completar la revisión publicitaria. Revalida tu sesión o actualiza el catálogo e intenta nuevamente.');
      }
    } finally {
      unsubscribe();
      if (sharePromotionOperationRef.current === controller) {
        sharePromotionOperationRef.current = null;
        setBusySharePromotionProductId(null);
      }
    }
  };

  if (authorizationPending) return <StateMessage />;
  if (!canManageEcommercePortal) {
    return (
      <StateMessage
        error="No tienes permiso para administrar el portal online."
        onRetry={() => window.location.reload()}
      />
    );
  }
  if (loading) return <StateMessage />;
  if (error) return <StateMessage error={error} onRetry={load} />;

  return (
    <div ref={operationalSurface} className="ecom-admin-page">
      {dataRouterContext && (
        <PortalLeaveGuard
          informationDirty={hasUnsavedChanges}
          catalogDirty={modalOpen && modalDirty}
          operationDirty={operationDirty}
          designDirty={designDirty}
        />
      )}
      {portal && (
        <StoreHealth
          portal={portal}
          requirements={persistedRequirements}
          products={products}
          operations={operations}
          hasUnsavedChanges={hasUnsavedChanges}
          onNavigate={requestSection}
        />
      )}

      <nav
        className="ecom-admin-section-nav tabs-container"
        aria-label="Secciones del portal"
        role="tablist"
      >
          {visibleSections.map(({ id, label, Icon }) => (
            <button
              key={id}
              id={`ecom-portal-tab-${id}`}
              type="button"
              role="tab"
              aria-selected={activeSection === id}
              aria-label={id === 'nube' ? 'Lanzo Nube' : undefined}
              aria-controls={`ecom-portal-panel-${id}`}
              tabIndex={activeSection === id ? 0 : -1}
              className={activeSection === id ? 'tab-btn active' : 'tab-btn'}
              onClick={() => requestSection(id)}
              onKeyDown={(event) => handleTabKeyDown(event, id)}
            >
              <Icon size={19} aria-hidden="true" />
              <span>{label}</span>
              {id === 'nube' && <span className="ecom-admin-tab-pro" aria-hidden="true">PRO</span>}
            </button>
          ))}
      </nav>

      {visibleSections.filter(({ id }) => id !== activeSection).map(({ id }) => (
        <div
          key={`ecom-panel-placeholder-${id}`}
          id={`ecom-portal-panel-${id}`}
          role="tabpanel"
          aria-labelledby={`ecom-portal-tab-${id}`}
          hidden
        />
      ))}

      {activeSection === 'information' ? (
        <EcommerceBusinessInformationPanel
          portal={portal}
          form={form}
          plan={plan}
          features={features}
          onFieldChange={updateForm}
          onSubmit={submitPortal}
          saving={savingPortal}
          hasUnsavedChanges={hasUnsavedChanges}
          reservedLink={reservedLink}
          onCopyLink={copyLink}
          onShareLink={shareLink}
          whatsappShareUrl={whatsappShareUrl}
          onChangeStatus={changeStatus}
          requirements={publicationRequirements}
          showNubeBenefits={showNubeBenefits}
          onOpenNubeBenefits={openNubeBenefits}
        />
      ) : null}

      {!portal && activeSection !== 'information' && activeSection !== 'nube' && (
        <section
          id={`ecom-portal-panel-${activeSection}`}
          className="ecom-design-workspace"
          role="tabpanel"
          aria-labelledby={`ecom-portal-tab-${activeSection}`}
        >
          <div className="ecom-admin-design-unavailable" role="status">
            <strong>Aún no se encontró una tienda configurada para esta licencia.</strong>
            <span>
              Si estás comenzando, completa Información para crearla. Si tu tienda ya existía,
              no crees otra: revisa la licencia y la conexión antes de continuar.
            </span>
            <div>
              <button type="button" className="btn btn-primary" onClick={() => setActiveSection('information')}>
                Ir a Información
              </button>
            </div>
          </div>
          {activeSection === 'design' && (
            <div className="ecom-admin-design-unavailable" role="status">
              <strong>Diseño de tu tienda</strong>
              <span>Las opciones de diseño estarán disponibles al crear o confirmar la tienda.</span>
              {!canUseSiteBuilder && showNubeBenefits && (
                <EcommerceProHint
                  message="El constructor visual avanzado está disponible con Lanzo Nube."
                  onOpenBenefits={openNubeBenefits}
                />
              )}
            </div>
          )}
        </section>
      )}

      {activeSection === 'nube' && showNubeBenefits && (
        <section
          id="ecom-portal-panel-nube"
          className="ecom-nube-workspace"
          role="tabpanel"
          aria-labelledby="ecom-portal-tab-nube"
        >
          <EcommerceProBenefitsPanel
            features={confirmedPlanContext?.features || features}
            headingRef={nubeBenefitsHeadingRef}
          />
        </section>
      )}

      {portal && activeSection === 'design' ? (
        <section
          id="ecom-portal-panel-design"
          role="tabpanel"
          aria-labelledby="ecom-portal-tab-design"
        >
          {canUseSiteBuilder ? (
            <div className="ecom-design-workspace">
              <section className="ecom-design-structure" aria-label="Editor de la tienda">
                <EcommerceSiteBuilderFoundation isPro={canUseSiteBuilder} portal={portal} licenseKey={licenseKey} onDirtyChange={setDesignDirty} />
              </section>
            </div>
          ) : (
            <div className="ecom-admin-design-unavailable" role="status">
              <strong>Diseño de tu tienda</strong>
              <span>Tu tienda utiliza las opciones de presentación disponibles en tu plan.</span>
              {!canUseSiteBuilder && showNubeBenefits && (
                <EcommerceProHint
                  message="El constructor visual avanzado está disponible con Lanzo Nube."
                  onOpenBenefits={openNubeBenefits}
                />
              )}
            </div>
          )}
        </section>
      ) : null}

      {portal && activeSection === 'operation' ? (
        <section
          id="ecom-portal-panel-operation"
          className="ecom-operations-grid"
          role="tabpanel"
          aria-labelledby="ecom-portal-tab-operation"
        >
          <div className="ecom-ops-status ecom-ops-panel" role="status" aria-live="polite">
            <strong>{operations?.availability
              ? operations.availability.acceptingOrders === true && operations.availability.code === 'OPEN'
                ? 'Abierto y recibiendo pedidos'
                : getAvailabilityLabel(operations.availability)
              : 'Estado no confirmado'}</strong>
            <span>{operations?.availability
              ? getAvailabilityDetail(operations.availability)
              : 'No se pudo confirmar la disponibilidad actual.'}</span>
            {operationDirty && <small>El estado mostrado es el confirmado; tienes horarios sin guardar.</small>}
          </div>
          <EcommerceOrderPauseControl data={operations} onSaved={updateOperations} />
          <EcommerceOperatingHoursSettings data={operations} onSaved={updateOperations}
            onDirtyChange={setOperationDirty} />
        </section>
      ) : null}

      {portal && showAdvancedBrandingEditor && activeSection === 'design' && (
        <form className="ui-card ecom-admin-form-card" onSubmit={submitPortal}>
          <div className="ecom-admin-card-heading">
            <div>
              <span className="ecom-admin-eyebrow">Diseño básico</span>
              <h3>Identidad visual de tu tienda</h3>
              <p>Personaliza únicamente la apariencia visual de tu tienda.</p>
            </div>
            <Save size={22} />
          </div>
          <EcommercePortalCustomizationPanel
            key={customizationResetKey}
            isPro={canUseAdvancedBranding}
            portal={portal}
            initialLogoUrl={portal ? null : publicUrl(companyProfile?.logo)}
            licenseKey={licenseKey}
            disabled={savingPortal}
            onChange={handleCustomizationChange}
            onBusyChange={setCustomizationBusy}
          />
          <div className="ecom-admin-form-actions">
            <span><CheckCircle2 size={16} /> Los datos quedan separados del flujo POS.</span>
            <button type="submit" className="btn btn-primary" disabled={savingPortal || customizationBusy || customization.valid === false}>
              {savingPortal
                ? <LoaderCircle className="ecom-admin-spin" size={17} />
                : <Save size={17} />}
              {' '}Guardar diseño
            </button>
          </div>
        </form>
      )}

      {portal && activeSection === 'catalog' && (
        <div
          id="ecom-portal-panel-catalog"
          role="tabpanel"
          aria-labelledby="ecom-portal-tab-catalog"
        >
          <section
            id="ecommerce-published-products"
            className="ui-card ecom-admin-products-card ecom-catalog-products"
            tabIndex={-1}
            aria-label="Productos publicados en portal"
          >
        <div className="ecom-catalog-heading">
          <div>
            <h3>Catálogo de la tienda</h3>
            <p>
              {hasUnlimitedPublishedProducts
                ? `${publishedCount} productos publicados`
                : `${publishedCount} / ${maxProducts} productos publicados`}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary ecom-admin-publish-product"
            onClick={openNewProduct}
            disabled={!portal || limitReached || openingCatalog}
          >
            {openingCatalog
              ? <LoaderCircle className="ecom-admin-spin" size={17} />
              : <PackagePlus size={17} />}
            {' '}Publicar producto
          </button>
        </div>
        {stockLoading && (
          <p className="ecom-catalog-stock-check" role="status">
            <RefreshCw className="ecom-admin-spin" size={15} aria-hidden="true" />
            Verificando inventario…
          </p>
        )}

        <div className="ecom-catalog-tools">
          <label className="ecom-admin-product-search">
            <Search size={19} aria-hidden="true" />
            <span className="sr-only">Buscar productos publicados</span>
            <input
              type="search"
              value={productSearch}
              onChange={(event) => setProductSearch(event.target.value)}
              placeholder="Buscar productos"
            />
          </label>
          <div className="ecom-catalog-filters" role="group" aria-label="Filtrar productos">
            {[
              ['all', 'Todos'],
              ['published', 'Publicados'],
              ['hidden', 'Ocultos'],
              ['attention', 'Requieren atención']
            ].map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={productFilter === value}
                onClick={() => setProductFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {products.length === 0 ? (
          <div className="ecom-admin-products-empty">
            <PackagePlus size={28} />
            <strong>Aún no hay productos en la tienda</strong>
            <span>Publica un producto del catálogo local para comenzar.</span>
          </div>
        ) : filteredProducts.length === 0 ? (
          <div className="ecom-admin-products-empty">
            <Search size={28} />
            <strong>No encontramos productos</strong>
            <span>Prueba con otra búsqueda o filtro.</span>
          </div>
        ) : (
          <div className="ecom-catalog-list">
            {filteredProducts.map((product) => {
              const stockResult = product.isPublished
                ? stockByPublishedProductId.get(String(product.id))
                : null;
              const warningText = STOCK_WARNING_COPY[stockResult?.status] || '';
              const capabilityStatus = product.businessCapabilityStatus || product.publicConfigurationMode;
              const requiresReview = capabilityStatus === 'requires_review';
              const isIncompatible = capabilityStatus === 'hidden_incompatible';
              const syncIssue = canSyncCatalog
                && ['pending', 'review', 'error'].includes(product.syncStatus);

              return (
                <article
                  key={product.id}
                  className={`ecom-catalog-row${warningText || requiresReview || isIncompatible ? ' has-alert' : ''}`}
                >
                  <div className="ecom-catalog-row-main">
                    <span className="ecom-admin-product-image">
                      {product.imageUrl
                        ? <img src={product.imageUrl} alt="" loading="lazy" decoding="async" />
                        : <Store size={22} />}
                    </span>
                    <div className="ecom-catalog-row-info">
                      <strong>{product.publicName}</strong>
                      <span className="ecom-catalog-row-price">${numberOr(product.price).toFixed(2)}</span>
                      <small>{product.categoryName || 'Sin categoría'}</small>
                      <div className="ecom-catalog-row-statuses">
                        <PublicationBadge product={product} />
                        {(product.isAvailable === false || product.manualAvailable === false) && (
                          <span className="ecom-admin-mini-status is-blocked">No disponible</span>
                        )}
                        {syncIssue && <EcommerceCatalogSyncBadge status={product.syncStatus} />}
                      </div>
                      {warningText && (
                        <span className={`ecom-admin-stock-warning status-${stockResult.status}`} role="status">
                          <AlertTriangle size={15} aria-hidden="true" />
                          {warningText}
                        </span>
                      )}
                      {(requiresReview || isIncompatible) && (
                        <span className="ecom-admin-stock-warning status-unverified" role="status">
                          <AlertTriangle size={15} aria-hidden="true" />
                          {isIncompatible ? 'Incompatible con el rubro' : 'Requiere revisión'}
                          {product.businessCapabilityReason ? ` · ${product.businessCapabilityReason}` : ''}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="ecom-catalog-row-actions">
                    {portal?.status === 'published'
                      && features.productSharing === true
                      && product.isPublished === true
                      && product.sharingAvailable === true ? (
                        <ProductShareMenu
                          context="admin"
                          product={product}
                          slug={portal.slug}
                          storeName={portal.name}
                          enabled
                        />
                      ) : null}
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => openEditProduct(product)}
                      disabled={busyProductId === product.id || openingCatalog}
                      aria-label={`Editar ${product.publicName}`}
                    >
                      <Pencil size={16} aria-hidden="true" /> Editar
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => toggleProduct(product)}
                      disabled={busyProductId === product.id || (!product.isPublished && limitReached)}
                      aria-label={`${product.isPublished ? 'Despublicar' : 'Publicar'} ${product.publicName}`}
                    >
                      {busyProductId === product.id
                        ? <LoaderCircle className="ecom-admin-spin" size={16} />
                        : product.isPublished ? <EyeOff size={16} /> : <Eye size={16} />}
                      {product.isPublished ? 'Despublicar' : 'Publicar'}
                    </button>
                  </div>
                  <details className="ecom-catalog-row-detail">
                    <summary>Más detalles de este producto</summary>
                    <div>
                      <span>Disponibilidad manual: {product.manualAvailable === false ? 'Desactivada' : 'Activa'}</span>
                      <span>Orden: {product.displayOrder || 0}</span>
                      {canSyncCatalog && !syncIssue && (
                        <EcommerceCatalogSyncBadge status={product.syncStatus} />
                      )}
                      {features.productSharing === true
                        && SHARE_PROMOTION_STATUS_COPY[product.sharePromotionState] && (
                          <div className="ecom-catalog-share-promotion" role="status">
                            <span>{SHARE_PROMOTION_STATUS_COPY[product.sharePromotionState]}</span>
                            {canReviewSharePromotion
                              && ['approval_required', 'approval_stale'].includes(product.sharePromotionState) && (
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  disabled={busySharePromotionProductId !== null}
                                  onClick={() => updateSharePromotionEligibility(product, true)}
                                >
                                  {busySharePromotionProductId === product.id
                                    ? <LoaderCircle className="ecom-admin-spin" size={16} />
                                    : null}
                                  {product.sharePromotionRevision ? 'Confirmar revisión publicitaria' : 'Actualizar revisión publicitaria'}
                                </button>
                              )}
                            {canReviewSharePromotion
                              && product.sharePromotionState === 'approved' && (
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  disabled={busySharePromotionProductId !== null}
                                  onClick={() => updateSharePromotionEligibility(product, false)}
                                >
                                  {busySharePromotionProductId === product.id
                                    ? <LoaderCircle className="ecom-admin-spin" size={16} />
                                    : null}
                                  Revocar revisión
                                </button>
                              )}
                          </div>
                        )}
                    </div>
                  </details>
                </article>
              );
            })}
          </div>
        )}

        <div className="ecom-admin-catalog-support">
          <StockReviewBanner snapshot={stockSnapshot} />
          {features.productSharing !== true && showNubeBenefits && !limitReached && (
            <EcommerceProHint
              variant="notice"
              message="Comparte productos individuales con enlaces directos a tu tienda."
              onOpenBenefits={openNubeBenefits}
            />
          )}
          {limitReached && (
            <div className="ecom-admin-limit is-blocked ecom-admin-catalog-limit-reached" role="status">
              <Lock size={17} aria-hidden="true" />
              <div>
                <strong>Llegaste al límite de productos publicados de tu plan.</strong>
                <p>Puedes continuar editando o despublicando productos existentes.</p>
                {showNubeBenefits && (
                  <EcommerceProHint
                    message="Conoce cómo ampliar tu catálogo con Lanzo Nube."
                    onOpenBenefits={openNubeBenefits}
                  />
                )}
              </div>
            </div>
          )}
          <BusinessCapabilityReviewBanner products={products} />
          {!canSyncCatalog && showNubeBenefits && (
            <EcommerceProHint
              variant="notice"
              message="La sincronización automática está disponible con Lanzo Nube."
              onOpenBenefits={openNubeBenefits}
            />
          )}
          {canSyncCatalog && (
            <EcommerceCatalogSyncPanel
              isPro={canSyncCatalog}
              products={products}
              catalogRevision={portal?.catalogRevision}
              onRefresh={loadProducts}
            />
          )}
        </div>
          </section>
        </div>
      )}

      <EcommerceProductPublishModal
        open={modalOpen}
        editingProduct={editingProduct}
        localProducts={localProducts}
        categoriesById={categoriesById}
        linkedRefs={linkedRefs}
        canSyncCatalog={canSyncCatalog}
        canUseStockVisibility={features.stockVisibility === true}
        canShareProducts={features.productSharing === true
          && portal?.status === 'published'
          && isOnline}
        portalSlug={portal?.slug || ''}
        storeName={portal?.name || ''}
        limitReached={limitReached}
        localCatalogLoading={searchingCatalog || loadingMoreCatalog}
        localCatalogHasMore={localCatalogHasMore}
        onSearchLocalProducts={searchLocalProducts}
        onLoadMoreLocalProducts={loadMoreLocalProducts}
        onClose={closeProductModal}
        onSave={saveProduct}
        onDirtyChange={setModalDirty}
      />
    </div>
  );
}
