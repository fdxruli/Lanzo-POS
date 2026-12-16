import { usePublishBotScreen } from '../hooks/useBotScreenContext';
// src/pages/ProductsPage.jsx
import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { showConfirmModal, showMessageModal } from '../services/utils';
import ProductForm from '../components/products/ProductForm';
import ProductList from '../components/products/ProductList';
import CategoryManagerModal from '../components/products/CategoryManagerModal';
import CategoryManager from '../components/products/CategoryManager';
import IngredientManager from '../components/products/IngredientManager';
import VariantInventoryView from '../components/products/VarianteInvetoryView';
import PreparationStationsSettings from '../components/settings/PreparationStationsSettings';
import { useInventoryCatalogStore } from '../store/useInventoryCatalogStore';
import { broadcastDBChange } from '../services/products/productCatalogEvents';
import { useStatsStore } from '../store/useStatsStore';
import BatchManager from '../components/products/BatchManager';
import { useFeatureConfig } from '../hooks/useFeatureConfig';
import DailyPriceModal from '../components/products/DailyPriceModal';
import { useAppStore } from '../store/useAppStore';
import { productRepository } from '../services/products/productRepository';
import {
    migrateLegacyProductImages,
    prepareProductImageForCloud
} from '../services/products/productImageMigrationService';
import {
    getLicenseKeyFromDetails,
    isCloudProductsSyncEnabled
} from '../services/sync/syncConstants';
import { normalizeBusinessTypes } from '../utils/businessType';
import './ProductsPage.css';
import Logger from '../services/Logger';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useNavigationGuard } from '../hooks/useNavigationGuard';
import { useActorAccess } from '../services/auth/useActorAccess';
import { ADMIN_ROUTE_PATHS } from '../router/adminRoutePaths';
import { actorRuntimeController } from '../services/auth/actorRuntimeController';
import { getTenantRuntimeReadiness } from '../services/db/tenantRuntimeRouter';
import { classifyActorAuthorityError } from '../services/auth/actorAuthorityErrors';
import { reconcileLocalProductImageUploads } from '../services/products/productImageLifecycleCoordinator';
import {
    clearProductFormDraft,
    createProductFormDraftScope,
    readProductFormDraft,
    saveProductFormDraft
} from '../services/products/productFormDraftCache';

const catalogRuntimeKey = () => {
    const { ready, runtime } = getTenantRuntimeReadiness();
    return ready && runtime ? `${runtime.opaqueId}:${runtime.generation}` : null;
};

const PRODUCT_FORM_EXIT_MESSAGE = 'Estás editando o creando un producto. Si sales ahora, los datos no guardados se perderán. ¿Seguro que quieres salir?';
const PRODUCT_IMAGE_MIGRATION_SESSION_PREFIX = 'lanzo:product-image-migration:';
const PRODUCT_SAVE_RESULT_UNKNOWN_CODES = new Set([
    'PRODUCT_SYNC_CONFIRMATION_MISSING',
    'PRODUCT_CATEGORY_CONFIRMATION_MISSING',
    'PRODUCT_CATEGORY_NOT_CONFIRMED'
]);
const getProductSaveErrorCode = (result, fallback) => {
    const candidate = result?.code || result?.error?.code;
    return typeof candidate === 'string' && /^[A-Z0-9_]{1,64}$/.test(candidate)
        ? candidate
        : fallback;
};
const getCategorySaveError = (result) => {
    const response = result?.response || result?.error?.details || result?.error?.response || {};
    const code = result?.code || result?.error?.code || response?.code;
    const rawMessage = result?.message || result?.error?.message || response?.message;
    const isCodeOnlyMessage = typeof rawMessage === 'string' && /^[A-Z0-9_]+$/.test(rawMessage.trim());
    const isAuthorizationError = /AUTH|PERMISSION|FORBIDDEN|NOT_AUTHORIZED|UNAUTHORIZED|permiso|autoriz/i.test(`${code || ''} ${rawMessage || ''}`)
        || ['401', '403', '42501'].includes(String(code || ''));

    let message = rawMessage;
    if (code === 'DUPLICATE_CATEGORY_NAME' && (!message || isCodeOnlyMessage)) {
        message = 'Ya existe una categoría activa con este nombre.';
    } else if (code === 'VERSION_CONFLICT') {
        message = 'La categoría cambió en otro dispositivo. Tus datos siguen en el formulario; cancela esta edición y vuelve a abrir la categoría para cargar y revisar los cambios actuales antes de guardarla de nuevo.';
        if (result?.categoryRefreshFailed) {
            message += ' No se pudo actualizar la lista local; sincroniza las categorías antes de reabrirla.';
        }
    } else if (isAuthorizationError && (!message || isCodeOnlyMessage || /AUTH|PERMISSION|FORBIDDEN|NOT_AUTHORIZED|UNAUTHORIZED/i.test(message))) {
        message = 'No tienes autorización para guardar categorías en la nube. Verifica tu sesión y permisos.';
    } else if (!message || isCodeOnlyMessage) {
        message = 'No se pudo guardar la categoría. Intenta de nuevo.';
    }

    const error = result?.error instanceof Error ? result.error : new Error(message);
    if (error.message !== message) error.message = message;
    if (code) error.code = code;
    error.field = result?.field || response?.field || error.field || null;
    error.response = response;
    return error;
};
const getProductImageMigrationSessionKey = (value) => {
    let hash = 2166136261;
    const input = String(value || '');
    for (let index = 0; index < input.length; index += 1) {
        hash ^= input.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return `${PRODUCT_IMAGE_MIGRATION_SESSION_PREFIX}${(hash >>> 0).toString(36)}`;
};

const isSafeLiaRecordId = (value) => {
    if (typeof value !== 'string' || !value.trim() || value.length > 180) return false;
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code < 32 || code === 127) return false;
    }
    return true;
};

export default function ProductsPage() {
    const [searchParams, setSearchParams] = useSearchParams();
    const location = useLocation();
    const navigate = useNavigate();
    const runtimeState = actorRuntimeController.getState();
    const productFormDraftScope = createProductFormDraftScope(runtimeState);
    const [productFormDraft] = useState(() => readProductFormDraft(productFormDraftScope));
    const [showDailyPrice, setShowDailyPrice] = useState(false);
    const [activeTab, setActiveTab] = useState(() => productFormDraft?.activeTab || 'view-products');
    const tabNavigationRef = useRef(null);
  usePublishBotScreen('/productos', ({ 'add-product': 'add', 'view-products': 'list', 'variants-view': 'variants' })[activeTab] || activeTab);
    const features = useFeatureConfig();
    const companyProfile = useAppStore(state => state.companyProfile);
    const licenseDetails = useAppStore(state => state.licenseDetails);
    const initializeApp = useAppStore(state => state.initializeApp);
    const licenseKey = getLicenseKeyFromDetails(licenseDetails);
    // Subscribe to the actor runtime so a legitimate session restore/regrant
    // refreshes both the visible tab and its click-time permission check.
    const actorAccess = useActorAccess();
    const canAccess = actorAccess.canAccessPermission;
    const actorSnapshot = actorAccess.runtimeSnapshot;
    const currentLiaContextToken = useMemo(() => {
        const tenantOpaqueId = actorSnapshot?.tenant?.opaqueId || '';
        const actorKey = actorSnapshot?.actorKey || '';
        const sessionId = actorSnapshot?.sessionId || '';
        if (!tenantOpaqueId || !actorKey || !sessionId) return null;
        return JSON.stringify([tenantOpaqueId, actorKey, sessionId]);
    }, [actorSnapshot]);
    const liaProductReview = location.state?.liaProductReview || null;
    const canManageProducts = canAccess('products');
    const canManageInventory = canAccess('inventory');
    const canDeleteProducts = canManageProducts && canManageInventory;
    const cloudProductImagesEnabled = Boolean(
        licenseKey && isCloudProductsSyncEnabled(licenseDetails)
    );
    const categoryCountContextKey = useMemo(() => JSON.stringify([
        companyProfile?.id || companyProfile?.business_id || '',
        actorSnapshot?.tenant?.opaqueId || '',
        actorSnapshot?.actorKey || '',
        actorSnapshot?.sessionId || '',
        actorSnapshot?.generation ?? '',
        licenseKey || '',
        cloudProductImagesEnabled
    ]), [
        actorSnapshot?.actorKey,
        actorSnapshot?.generation,
        actorSnapshot?.sessionId,
        actorSnapshot?.tenant?.opaqueId,
        cloudProductImagesEnabled,
        companyProfile?.business_id,
        companyProfile?.id,
        licenseKey
    ]);
    const categoryCountContextRef = useRef(categoryCountContextKey);
    categoryCountContextRef.current = categoryCountContextKey;
    // The validated access snapshot can temporarily be null during a native
    // reconnect. Scope the operation notice to the stable runtime identity,
    // not transient catalog readiness, so it is available when access returns.
    const productStatusContextKey = JSON.stringify([
        companyProfile?.id || companyProfile?.business_id || '',
        licenseKey || '', runtimeState.generation, runtimeState.actorKey,
        runtimeState.sessionId, runtimeState.tenant?.opaqueId, runtimeState.deviceRef
    ]);
    const productStatusContextRef = useRef(productStatusContextKey);
    productStatusContextRef.current = productStatusContextKey;
    const businessTypes = companyProfile?.business_type;
    const hasRestaurantProductSettings = useMemo(() => (
        normalizeBusinessTypes(businessTypes || []).includes('food_service')
    ), [businessTypes]);
    const isApparel = (() => {
        const types = companyProfile?.business_type;
        if (Array.isArray(types)) return types.includes('apparel');
        return types === 'apparel';
    })();

    const adjustInventoryValue = useStatsStore(state => state.adjustInventoryValue);
    const categories = useInventoryCatalogStore((state) => state.categories);
    const products = useInventoryCatalogStore((state) => state.menu);
    const filters = useInventoryCatalogStore((state) => state.filters);
    const setFilters = useInventoryCatalogStore((state) => state.setFilters);
    const refreshData = useInventoryCatalogStore((state) => state.loadInitialProducts);
    const refreshCategories = useInventoryCatalogStore((state) => state.refreshCategories);
    const refreshProductPages = useInventoryCatalogStore((state) => state.refreshCurrentPages);
    const catalogEvidence = useInventoryCatalogStore((state) => state.catalogReadEvidence);
    const catalogBusy = useInventoryCatalogStore((state) => state.isRefreshing || state.isLoadingInitial || state.isLoadingNextPage);
    const [productRefreshNotice, setProductRefreshNotice] = useState(null);
    const productRefreshOperation = useRef(null);
    const productRefreshMounted = useRef(true);
    const productRefreshRunning = useRef(false);
    const productSaveSequence = useRef(0);
    const productRefreshContext = useRef(productStatusContextKey);
    const productRefreshPermission = useRef(canManageProducts);
    productRefreshPermission.current = canManageProducts;
    productRefreshContext.current = productStatusContextKey;

    useEffect(() => {
        productRefreshMounted.current = true;
        return () => {
            productRefreshMounted.current = false;
            productRefreshOperation.current = null;
        };
    }, []);

    const refreshSavedProductView = useCallback(async (operation) => {
        if (!operation || productRefreshRunning.current || !productRefreshMounted.current
            || productRefreshOperation.current !== operation
            || productRefreshContext.current !== operation.contextKey || !productRefreshPermission.current
            || actorRuntimeController.getState().generation !== operation.actorGeneration
            || filters.productType !== operation.targetType) return;
        const currentRuntime = catalogRuntimeKey();
        if (!operation.runtime || currentRuntime !== operation.runtime) {
            if (currentRuntime && operation.runtime) {
                productRefreshOperation.current = null;
                setProductRefreshNotice(null);
            } else {
                setProductRefreshNotice((notice) => notice?.operation === operation
                    ? { ...notice, phase: operation.retrying ? 'failed' : 'pending' } : notice);
            }
            return;
        }
        productRefreshRunning.current = true;
        setProductRefreshNotice((notice) => notice?.operation === operation ? { ...notice, phase: 'running' } : notice);
        let outcome;
        try {
            outcome = await refreshProductPages({ includeCategories: false, detailed: true });
        } catch (error) {
            Logger.warn('[Products] No se pudo actualizar la lista de productos:', error);
            outcome = { status: 'failed' };
        } finally {
            productRefreshRunning.current = false;
            if (productRefreshMounted.current && productRefreshOperation.current && productRefreshOperation.current !== operation) {
                setProductRefreshNotice((notice) => notice ? { ...notice, phase: 'waiting' } : notice);
            }
        }
        if (!productRefreshMounted.current || productRefreshOperation.current !== operation
            || productRefreshContext.current !== operation.contextKey
            || actorRuntimeController.getState().generation !== operation.actorGeneration) return;
        const completedRuntime = catalogRuntimeKey();
        if (completedRuntime !== operation.runtime) {
            if (completedRuntime) {
                productRefreshOperation.current = null;
                setProductRefreshNotice(null);
            } else {
                setProductRefreshNotice((notice) => notice?.operation === operation
                    ? { ...notice, phase: operation.retrying ? 'failed' : 'pending' } : notice);
            }
            return;
        }
        const catalog = useInventoryCatalogStore.getState();
        const evidence = catalog.catalogReadEvidence;
        if (catalog.filters.productType === operation.targetType && evidence?.runtime === operation.runtime && evidence?.actorGeneration === operation.actorGeneration && evidence?.requestVersion === catalog.requestVersion && evidence?.epoch > operation.epoch && (!evidence.productId || evidence.productId === operation.productId)) {
            productRefreshOperation.current = null;
            setProductRefreshNotice(null);
            return;
        }
        setProductRefreshNotice((notice) => notice?.operation === operation ? {
            ...notice,
            phase: outcome?.status === 'failed' || operation.retrying ? 'failed' : (outcome?.status === 'superseded' ? 'waiting' : 'pending')
        } : notice);
    }, [filters.productType, refreshProductPages]);

    useEffect(() => {
        const operation = productRefreshOperation.current;
        if (!operation) return;
        if (productRefreshContext.current !== operation.contextKey) {
            productRefreshOperation.current = null;
            setProductRefreshNotice(null);
        } else if (catalogEvidence?.requestVersion === useInventoryCatalogStore.getState().requestVersion
            && actorRuntimeController.getState().generation === operation.actorGeneration
            && catalogRuntimeKey() === operation.runtime && catalogEvidence?.runtime === operation.runtime
            && catalogEvidence?.actorGeneration === operation.actorGeneration
            && filters.productType === operation.targetType
            && catalogEvidence?.epoch > operation.epoch
            && (!catalogEvidence.productId || catalogEvidence.productId === operation.productId)) {
            productRefreshOperation.current = null;
            setProductRefreshNotice(null);
        }
    }, [catalogEvidence, filters.productType, productStatusContextKey]);

    useEffect(() => {
        if (!catalogBusy && productRefreshNotice?.phase === 'waiting'
            && filters.productType === productRefreshNotice.operation.targetType) {
            void refreshSavedProductView(productRefreshNotice.operation);
        }
    }, [catalogBusy, filters.productType, productRefreshNotice, refreshSavedProductView]);

    const retryTenantVerification = useCallback(async ({ refreshCatalog = false } = {}) => {
        try {
            const verification = await initializeApp?.({ force: true });
            if (verification?.status !== 'ready') return false;
            if (!refreshCatalog) return true;
            const productsRefreshed = await refreshData();
            const categoriesRefreshed = await refreshCategories();
            return productsRefreshed !== false && categoriesRefreshed !== false;
        } catch (retryError) {
            Logger.warn('[Products] Verificación o reconciliación del catálogo pendiente:', retryError);
            return false;
        }
    }, [initializeApp, refreshCategories, refreshData]);

    const [editingProduct, setEditingProduct] = useState(() => productFormDraft?.productToEdit || null);
    const [productFormDraftValues, setProductFormDraftValues] = useState(() => productFormDraft?.values || null);
    const [isProductFormDirty, setIsProductFormDirty] = useState(() => Boolean(productFormDraft));
    const productFormDraftGenerationRef = useRef(0);
    const [productFormDraftGeneration, setProductFormDraftGeneration] = useState(0);
    const advanceProductFormDraftGeneration = useCallback(() => {
        const nextGeneration = productFormDraftGenerationRef.current + 1;
        productFormDraftGenerationRef.current = nextGeneration;
        setProductFormDraftGeneration(nextGeneration);
    }, []);
    const [isLoading, setIsLoading] = useState(false);
    const productStatusOperationRef = useRef(null);
    const [productStatusNotice, setProductStatusNotice] = useState(null);

    useEffect(() => () => {
        productStatusOperationRef.current?.abort();
    }, []);
    const [showCategoryModal, setShowCategoryModal] = useState(false);
    const [selectNewCategoryOnCreate, setSelectNewCategoryOnCreate] = useState(false);
    const [selectedBatchProductId, setSelectedBatchProductId] = useState(null);
    const [liaReviewRecord, setLiaReviewRecord] = useState({
        status: 'idle', product: null, contextToken: null, referenceId: null
    });
    const [, setShowDataTransfer] = useState(false);
    const legacyImageMigrationRef = useRef({ licenseKey: null, running: false });
    const productCategoryCreateRequestRef = useRef(null);
    const [productCategoryCreateRequest, setProductCategoryCreateRequest] = useState(null);

    const liaReviewReference = liaProductReview?.recordReference;
    const isLiaReviewContextCurrent = Boolean(
        currentLiaContextToken && liaProductReview?.contextToken === currentLiaContextToken
    );
    const isLiaReviewReferenceValid = Boolean(
        liaReviewReference && ['product', 'batches'].includes(liaReviewReference.kind)
        && isSafeLiaRecordId(liaReviewReference.id)
    );
    const hasLiaReviewPermission = liaReviewReference?.kind === 'batches'
        ? canManageInventory
        : canManageProducts || canManageInventory;
    const liaReviewStateMatchesRequest = liaReviewRecord.contextToken === currentLiaContextToken
        && liaReviewRecord.referenceId === liaReviewReference?.id;
    const currentLiaReviewRecord = !isLiaReviewContextCurrent
        ? { status: 'context_changed', product: null }
        : !isLiaReviewReferenceValid
            ? { status: 'invalid_reference', product: null }
            : !hasLiaReviewPermission
                ? { status: 'permission_denied', product: null }
                : !liaReviewStateMatchesRequest
                    ? { status: 'loading', product: null }
                    : liaReviewRecord;
    const isLiaProductReview = Boolean(liaProductReview)
        && liaReviewReference?.kind === 'product'
        && currentLiaReviewRecord.status === 'found'
        && String(currentLiaReviewRecord.product?.id) === liaReviewReference.id;
    const productsForSale = liaProductReview
        ? (isLiaProductReview ? [currentLiaReviewRecord.product] : [])
        : products;

    const invalidateProductCategoryCreateRequest = useCallback(() => {
        productCategoryCreateRequestRef.current = null;
        setProductCategoryCreateRequest(null);
        setSelectNewCategoryOnCreate(false);
    }, []);

    useEffect(() => {
        if (!liaProductReview) {
            setLiaReviewRecord({ status: 'idle', product: null, contextToken: null, referenceId: null });
            return undefined;
        }

        const reference = liaProductReview.recordReference;
        const setCurrentReviewRecord = (status, product = null) => {
            setLiaReviewRecord({
                status,
                product,
                contextToken: currentLiaContextToken,
                referenceId: reference?.id ?? null
            });
        };
        if (!currentLiaContextToken || liaProductReview.contextToken !== currentLiaContextToken) {
            setCurrentReviewRecord('context_changed');
            return undefined;
        }
        if (!reference || !['product', 'batches'].includes(reference.kind)
            || !isSafeLiaRecordId(reference.id)) {
            setCurrentReviewRecord('invalid_reference');
            return undefined;
        }
        if (reference.kind === 'batches' && !canAccess('inventory')) {
            setCurrentReviewRecord('permission_denied');
            return undefined;
        }
        if (reference.kind === 'product' && !canAccess('products') && !canAccess('inventory')) {
            setCurrentReviewRecord('permission_denied');
            return undefined;
        }

        let active = true;
        setCurrentReviewRecord('loading');
        productRepository.getProductById(reference.id)
            .then((product) => {
                if (!active) return;
                const sameId = product && String(product.id) === reference.id;
                const deleted = product && (
                    product.deletedAt || product.deletedTimestamp || product.deleted_at || product.deleted_timestamp
                    || product.deletionPending === true
                );
                if (!sameId || deleted) {
                    setCurrentReviewRecord('unavailable');
                    return;
                }
                setCurrentReviewRecord('found', product);
                if (reference.kind === 'batches') setSelectedBatchProductId(reference.id);
            })
            .catch(() => {
                if (active) setCurrentReviewRecord('unavailable');
            });

        return () => { active = false; };
    }, [canAccess, currentLiaContextToken, liaProductReview]);

    const handleOpenCategoryManagerFromProduct = (onCategoryCreated) => {
        const requestId = Symbol('product-category-create');
        const request = {
            onCategoryCreated: (category) => {
                if (productCategoryCreateRequestRef.current !== requestId || !category?.id) return;
                onCategoryCreated?.(category);
            }
        };
        productCategoryCreateRequestRef.current = requestId;
        setProductCategoryCreateRequest(request);
        setSelectNewCategoryOnCreate(true);
        setShowCategoryModal(true);
    };

    const handleCloseCategoryManager = () => {
        invalidateProductCategoryCreateRequest();
        setShowCategoryModal(false);
    };

    const discardProductFormChanges = useCallback(() => {
        advanceProductFormDraftGeneration();
        invalidateProductCategoryCreateRequest();
        clearProductFormDraft(productFormDraftScope);
        setProductFormDraftValues(null);
        setEditingProduct(null);
        setIsProductFormDirty(false);
    }, [advanceProductFormDraftGeneration, invalidateProductCategoryCreateRequest, productFormDraftScope]);

    useEffect(() => {
        if (activeTab === 'add-product') return;
        invalidateProductCategoryCreateRequest();
        setShowCategoryModal(false);
    }, [activeTab, invalidateProductCategoryCreateRequest]);

    const isProductFormActive = activeTab === 'add-product';
    const { runWithoutBlocking } = useNavigationGuard({
        enabled: isProductFormActive && isProductFormDirty,
        title: '¿Salir del formulario?',
        message: PRODUCT_FORM_EXIT_MESSAGE,
        confirmButtonText: 'Sí, salir',
        cancelButtonText: 'Continuar editando',
        onDiscard: discardProductFormChanges
    });

    useEffect(() => {
        refreshData();
    }, [licenseKey, refreshData]);

    useEffect(() => {
        if (!cloudProductImagesEnabled || !licenseKey) return undefined;
        let inFlight = false;
        const reconcile = () => {
            if (inFlight || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
            inFlight = true;
            void reconcileLocalProductImageUploads({ licenseKey }).catch((error) => {
                Logger.warn('[Products] No se pudo reconciliar una carga antigua de imagen.', error?.code || 'IMAGE_RECONCILE_SKIPPED');
            }).finally(() => { inFlight = false; });
        };
        reconcile();
        if (typeof window !== 'undefined') window.addEventListener('online', reconcile);
        return () => {
            if (typeof window !== 'undefined') window.removeEventListener('online', reconcile);
        };
    }, [cloudProductImagesEnabled, licenseKey]);

    useEffect(() => {
        const productType = activeTab === 'ingredients'
            ? 'ingredient'
            : (activeTab === 'view-products' ? 'sellable' : null);
        if (productType && filters.productType !== productType) {
            setFilters({ productType });
        }
    }, [activeTab, filters.productType, setFilters]);

    useEffect(() => {
        if (!cloudProductImagesEnabled || !licenseKey || products.length === 0) return undefined;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return undefined;

        const sessionKey = getProductImageMigrationSessionKey(licenseKey);
        const alreadyCompleted = typeof sessionStorage !== 'undefined'
            && sessionStorage.getItem(sessionKey) === 'completed';
        const migrationState = legacyImageMigrationRef.current;

        if (alreadyCompleted || migrationState.running || migrationState.licenseKey === licenseKey) {
            return undefined;
        }

        legacyImageMigrationRef.current = { licenseKey, running: true };
        let cancelled = false;

        const runMigration = async () => {
            const summary = await migrateLegacyProductImages({
                licenseKey,
                cloudEnabled: cloudProductImagesEnabled,
                limit: 25,
                saveProduct: (payload, existingProduct) => productRepository.saveProduct(
                    payload,
                    { existingProduct }
                )
            });

            if (cancelled) return;

            if (summary.failed === 0 && !summary.hasMore && typeof sessionStorage !== 'undefined') {
                sessionStorage.setItem(sessionKey, 'completed');
            }

            if (summary.migrated > 0) {
                await refreshData();
            }

            if (summary.migrated > 0 || summary.missingLocalBlob > 0 || summary.failed > 0 || summary.hasMore) {
                const messages = [];
                if (summary.migrated > 0) {
                    messages.push(`Se publicaron automáticamente ${summary.migrated} imagen(es) antiguas en la tienda en línea.`);
                }
                if (summary.missingLocalBlob > 0) {
                    const sampleNames = summary.missingProductNames.slice(0, 3).join(', ');
                    messages.push(
                        `${summary.missingLocalBlob} imagen(es) ya no están guardadas en este dispositivo${sampleNames ? ` (${sampleNames})` : ''}. Edita esos productos y vuelve a seleccionar la fotografía.`
                    );
                }
                if (summary.failed > 0) {
                    messages.push(`${summary.failed} imagen(es) no pudieron migrarse y se reintentarán en una próxima sesión.`);
                }
                if (summary.hasMore) {
                    messages.push('Quedan más imágenes antiguas pendientes; se continuará automáticamente en una próxima sesión para respetar los límites de seguridad de Storage.');
                }

                showMessageModal(messages.join('\n\n'), null, {
                    type: summary.missingLocalBlob > 0 || summary.failed > 0 ? 'warning' : 'success'
                });
            }
        };

        runMigration()
            .catch((error) => {
                Logger.warn('[Products] Migración de imágenes antiguas no completada:', error);
            })
            .finally(() => {
                if (legacyImageMigrationRef.current.licenseKey === licenseKey) {
                    legacyImageMigrationRef.current.running = false;
                }
            });

        return () => {
            cancelled = true;
        };
    }, [cloudProductImagesEnabled, licenseKey, products.length, refreshData]);

    useEffect(() => {
        const currentTabParam = searchParams.get('tab');
        const paramToTabMap = {
            add: 'add-product',
            ingredients: 'ingredients',
            batches: 'batches',
            categories: 'categories',
            variants: 'variants-view',
            restaurant: 'restaurant',
            list: 'view-products'
        };

        const requestedTab = currentTabParam ? paramToTabMap[currentTabParam] : null;
        const resolvedRequestedTab = requestedTab || 'view-products';
        const pendingNavigation = tabNavigationRef.current;
        if (pendingNavigation) {
            if (resolvedRequestedTab === pendingNavigation.tabKey) tabNavigationRef.current = null;
            else if (currentTabParam === pendingNavigation.sourceParam) return;
            else tabNavigationRef.current = null;
        }
        const tabPermissions = {
            'add-product': 'products',
            'view-products': null,
            batches: 'inventory',
            ingredients: 'products',
            'variants-view': 'inventory',
            categories: 'products',
            restaurant: 'products'
        };
        const requestedPermission = tabPermissions[requestedTab];
        const requestedAllowed = requestedTab === 'restaurant'
            ? hasRestaurantProductSettings && canAccess('products')
            : Boolean(requestedTab) && (!requestedPermission || canAccess(requestedPermission));

        if (requestedAllowed) {
            setActiveTab(requestedTab);
        } else if (canManageProducts || canManageInventory) {
            setActiveTab('view-products');
        } else {
            setActiveTab(null);
        }
    }, [searchParams, hasRestaurantProductSettings, canAccess, canManageProducts, canManageInventory]);

    const handleTabChange = (tabKey) => {
        if (tabKey === activeTab) return;

        const tabPermissions = {
            'add-product': 'products',
            'view-products': null,
            batches: 'inventory',
            ingredients: 'products',
            'variants-view': 'inventory',
            categories: 'products',
            restaurant: 'products'
        };
        const requiredPermission = tabPermissions[tabKey];
        if (requiredPermission && !canAccess(requiredPermission)) {
            showMessageModal(requiredPermission === 'inventory'
                ? 'No tienes permiso para gestionar inventario.'
                : 'No tienes permiso para gestionar productos.', null, { type: 'warning' });
            return;
        }
        const nextTabParam = tabKey === 'view-products' ? null : tabKey === 'add-product' ? 'add'
            : tabKey === 'variants-view' ? 'variants' : tabKey;
        const currentTabParam = searchParams.get('tab');
        if (currentTabParam !== nextTabParam) {
            tabNavigationRef.current = { tabKey, sourceParam: currentTabParam };
        }
        setActiveTab(tabKey);
        if (tabKey !== 'add-product' && !isProductFormDirty) {
            invalidateProductCategoryCreateRequest();
        }

        const urlMap = {
            'add-product': 'add',
            'view-products': 'list',
            batches: 'batches',
            ingredients: 'ingredients',
            categories: 'categories',
            'variants-view': 'variants',
            restaurant: 'restaurant'
        };

        const paramValue = urlMap[tabKey];
        if (paramValue === 'list') setSearchParams({});
        else setSearchParams({ tab: paramValue });
    };
    const ingredientsOnly = products;

    const handleActionableError = (errorResult) => {
        const error = errorResult?.error || errorResult;
        const authority = classifyActorAuthorityError(error, actorAccess.runtimeSnapshot);
        if (authority?.kind === 'tenant_verification_pending') {
            const recoveryMessage = errorResult?.phase === 'actor_preflight'
                ? errorResult.message
                : authority.message;
            showMessageModal(recoveryMessage || authority.message, () => {}, {
                type: 'warning',
                extraButton: {
                    text: 'Reintentar verificación',
                    action: async () => {
                        const verified = await retryTenantVerification();
                        if (!verified) {
                            showMessageModal('La verificación sigue pendiente. Conservamos los cambios del formulario; vuelve a intentarlo cuando el contexto del negocio esté listo.', null, { type: 'warning' });
                        }
                    }
                }
            });
            return;
        }
        const message = error?.message || errorResult?.message || 'No se pudo completar la operación.';
        const details = error?.details || {};

        let modalOptions = {};
        if (details.actionable === 'SUGGEST_BACKUP') {
            modalOptions = {
                extraButton: {
                    text: 'Ir a Respaldar',
                    action: () => setShowDataTransfer(true)
                }
            };
        } else if (details.actionable === 'SUGGEST_RELOAD') {
            modalOptions = {
                confirmButtonText: 'Recargar Página',
                extraButton: null
            };
        }

        showMessageModal(message, details.actionable === 'SUGGEST_RELOAD' ? () => window.location.reload() : null, {
            type: 'error',
            ...modalOptions
        });
    };

    const handleProductFormDirtyChange = useCallback((isDirty, values) => {
        if (productFormDraftGeneration !== productFormDraftGenerationRef.current) return;
        setIsProductFormDirty(isDirty);
        if (!productFormDraftScope) return;
        if (!isDirty) {
            clearProductFormDraft(productFormDraftScope);
            setProductFormDraftValues(null);
            return;
        }
        if (!values) return;
        saveProductFormDraft(productFormDraftScope, {
            activeTab: 'add-product',
            productToEdit: editingProduct,
            values
        });
        setProductFormDraftValues(values);
    }, [editingProduct, productFormDraftGeneration, productFormDraftScope]);

    const refreshCategoryCatalogAfterPersistence = async (contextKey) => {
        let refreshError = null;
        try {
            const refreshed = await refreshData();
            if (refreshed !== false) return false;
        } catch (error) {
            refreshError = error;
        }

        if (categoryCountContextRef.current !== contextKey) {
            return false;
        }

        try {
            const categoriesRefreshed = await refreshCategories();
            if (categoryCountContextRef.current !== contextKey) return false;
            if (categoriesRefreshed !== false) return false;
        } catch (error) {
            refreshError = error;
        }

        if (categoryCountContextRef.current !== contextKey) return false;
        Logger.warn('La operación de categoría se persistió, pero la interfaz todavía no pudo actualizar el catálogo.', refreshError);
        return true;
    };

    const handleSaveCategory = async (categoryData) => {
        const contextKeyAtSave = categoryCountContextRef.current;
        const isEditing = Boolean(categoryData.id);
        let savedCategory;

        try {
            savedCategory = await productRepository.saveCategory(categoryData);
            if (savedCategory?.success === false) {
                const error = getCategorySaveError(savedCategory);
                if (error.code === 'VERSION_CONFLICT') {
                    try {
                        const refreshed = await refreshCategories();
                        if (refreshed === false) {
                            Logger.warn('La categoría cambió en Cloud, pero la lista local no pudo actualizarse.');
                            if (!error.message.includes('lista local')) {
                                error.message += ' La lista local no se actualizó; sincroniza las categorías antes de reabrirla.';
                            }
                        }
                    } catch (refreshError) {
                        Logger.warn('La categoría cambió en Cloud, pero la lista local no pudo actualizarse:', refreshError);
                        if (!error.message.includes('lista local')) {
                            error.message += ' La lista local no se actualizó; sincroniza las categorías antes de reabrirla.';
                        }
                    }
                }
                throw error;
            }
            if (!savedCategory || typeof savedCategory !== 'object') {
                throw new Error('No se recibió confirmación del guardado de la categoría. Intenta de nuevo.');
            }
            if (cloudProductImagesEnabled && savedCategory.success !== true) {
                throw new Error('La nube no confirmó el guardado de la categoría. Intenta de nuevo.');
            }
        } catch (caughtError) {
            const error = caughtError instanceof Error
                ? caughtError
                : Object.assign(
                    new Error(caughtError?.message || (typeof caughtError === 'string' ? caughtError : 'No se pudo guardar la categoría.')),
                    caughtError && typeof caughtError === 'object' ? caughtError : {}
                );
            if (error.name === 'DatabaseError') {
                handleActionableError({ error });
                error.categorySaveHandledByModal = true;
            }
            else {
                Logger.error('Error guardando categoría:', error);
            }
            throw error;
        }

        const saveStatus = savedCategory.pending
            ? 'pending'
            : (cloudProductImagesEnabled ? 'confirmed' : 'local');

        const catalogRefreshPending = await refreshCategoryCatalogAfterPersistence(contextKeyAtSave);

        try {
            broadcastDBChange({
                action: isEditing ? 'category-updated' : 'category-created',
                categoryId: savedCategory.id || categoryData.id,
                categoryName: savedCategory.name || categoryData.name,
                timestamp: Date.now()
            });
        } catch (notificationError) {
            Logger.warn('La categoría se guardó, pero no se pudo notificar el cambio del catálogo:', notificationError);
        }

        return { ...savedCategory, saveStatus, catalogRefreshPending };
    };

    const handleDeleteCategory = async (category, productCount = null) => {
        const categoryRecord = typeof category === 'object'
            ? category
            : categories.find((item) => item.id === category);
        const categoryId = categoryRecord?.id || category;
        const categoryName = categoryRecord?.name || 'esta categoría';
        const hasReliableCount = !cloudProductImagesEnabled && Number.isInteger(productCount) && productCount >= 0;
        const confirmationMessage = hasReliableCount
            ? productCount === 0
                ? 'No hay productos asociados. Los productos no se eliminarán.'
                : productCount === 1
                    ? 'El producto asociado quedará sin categoría. El producto no se eliminará.'
                    : `Los ${productCount} productos asociados quedarán sin categoría. Los productos no se eliminarán.`
            : 'Los productos asociados quedarán sin categoría. Los productos no se eliminarán.';

        if (!(await showConfirmModal(confirmationMessage, {
            title: `¿Eliminar «${categoryName}»?`,
            confirmButtonText: 'Eliminar categoría',
            cancelButtonText: 'Cancelar'
        }))) return;

        const contextKeyAtDelete = categoryCountContextRef.current;

        setIsLoading(true);
        try {
            const result = await productRepository.deleteCategory(categoryId);
            if (!result?.success) {
                handleActionableError(result);
                return;
            }

            if (filters.categoryId === categoryId) setFilters({ categoryId: null });
            const catalogRefreshPending = await refreshCategoryCatalogAfterPersistence(contextKeyAtDelete);

            try {
                broadcastDBChange({
                    action: 'category-deleted',
                    categoryId,
                    cascade: { field: 'categoryId', setTo: '' },
                    timestamp: Date.now()
                });
            } catch (notificationError) {
                Logger.warn('La categoría se eliminó, pero no se pudo notificar el cambio del catálogo:', notificationError);
            }

            const deletionMessage = result.pending
                ? 'Categoría eliminada localmente. Se sincronizará al volver internet.'
                : '✅ Categoría eliminada.';
            const refreshMessage = catalogRefreshPending
                ? ' La operación se completó, pero la interfaz aún no pudo actualizar el catálogo.'
                : '';
            const completeMessage = `${deletionMessage}${refreshMessage}`;
            if (catalogRefreshPending) {
                showMessageModal(completeMessage, null, { type: 'warning' });
            } else {
                showMessageModal(completeMessage);
            }
        } catch (error) {
            if (error.name === 'DatabaseError') handleActionableError({ error });
            else {
                Logger.error('Error eliminando categoría:', error);
                showMessageModal(`Error: ${error.message}`);
            }
        } finally {
            setIsLoading(false);
        }
    };

    const handleSaveProduct = async (productData, productToEdit, options = {}) => {
        productRefreshOperation.current = null;
        setProductRefreshNotice(null);
        const saveSequence = ++productSaveSequence.current;
        const saveActorGeneration = actorRuntimeController.getState().generation;
        const saveRuntime = catalogRuntimeKey();
        let confirmedSave = null;
        let adjustmentAttempted = false;
        const saveContextKey = productRefreshContext.current;
        const isSaveCurrent = () => productRefreshMounted.current
            && productSaveSequence.current === saveSequence
            && productRefreshContext.current === saveContextKey
            && actorRuntimeController.getState().generation === saveActorGeneration;
        const settleStaleSave = async (result) => {
            const valueDifference = Number(result?.inventoryValue || 0);
            if (result?.success === true && !result?.partial && !result?.localReconciliationPending
                && !PRODUCT_SAVE_RESULT_UNKNOWN_CODES.has(getProductSaveErrorCode(result, ''))
                && valueDifference > 0 && !adjustmentAttempted) {
                if (saveRuntime && catalogRuntimeKey() === saveRuntime
                    && actorRuntimeController.getState().generation === saveActorGeneration) {
                    adjustmentAttempted = true;
                    try {
                        const adjustment = await adjustInventoryValue(valueDifference, { reportResult: true });
                        if (adjustment?.status === 'failed') {
                            Logger.error('[Products] Falló el ajuste de inventario posterior al guardado.');
                        }
                    } catch (error) {
                        Logger.error('[Products] Falló el ajuste de inventario posterior al guardado:', error);
                    }
                } else {
                    Logger.warn('[Products] Ajuste de valor de inventario omitido por cambio de contexto tras el guardado.');
                }
            }
            return { ...result, success: result?.success === true && !result?.partial && !PRODUCT_SAVE_RESULT_UNKNOWN_CODES.has(getProductSaveErrorCode(result, '')), messageHandled: true };
        };
        setIsLoading(true);
        const presentSaveError = (result, fallbackCode = 'PRODUCT_SAVE_REJECTED') => {
            const code = getProductSaveErrorCode(result, fallbackCode);
            Logger.warn('[Products] Guardado de producto rechazado.', {
                stage: 'product_repository_result',
                code
            });
            return { success: false, errorPresented: true, code };
        };
        const presentUnknownSaveResult = (code = 'PRODUCT_SAVE_RESULT_MISSING') => {
            Logger.warn('[Products] Guardado sin confirmación de resultado.', {
                stage: 'product_repository_result',
                code
            });
            showMessageModal(
                `Cloud no confirmó el resultado del guardado. Conserva los cambios y verifica el catálogo antes de volver a guardar. Código: ${code}.`,
                null,
                { type: 'warning' }
            );
            return { success: false, errorPresented: true, outcome: 'unknown', code };
        };
        try {
            let imagePreparation;
            try {
                imagePreparation = await prepareProductImageForCloud({
                    productData,
                    existingProduct: productToEdit,
                    licenseKey,
                    cloudEnabled: cloudProductImagesEnabled
                });
            } catch (error) {
                if (!isSaveCurrent()) return { success: false, errorPresented: true };
                const code = getProductSaveErrorCode(error, 'PRODUCT_IMAGE_PREPARATION_FAILED');
                Logger.warn('[Products] Preparación de imagen de producto fallida.', {
                    stage: 'image_preparation',
                    code
                });
                showMessageModal(
                    error?.message || 'No se pudo subir la imagen del producto. Revisa tu conexión e intenta nuevamente.'
                );
                return { success: false, errorPresented: true, code };
            }

            if (!isSaveCurrent()) return { success: false, errorPresented: true };
            const productPayload = imagePreparation.productPayload;
            let result = await productRepository.saveProduct(productPayload, { existingProduct: productToEdit });
            if (!isSaveCurrent()) return settleStaleSave(result);
            if (!result || typeof result !== 'object') return presentUnknownSaveResult();

            if (result?.code === 'PRODUCT_CATEGORY_RECOVERY_REQUIRED') {
                const category = result.category || result.error?.category;
                const categoryId = category?.id || productPayload.categoryId || productPayload.category_id;
                const categoryName = category?.name || 'la categoría seleccionada';
                if (!categoryId) {
                    handleActionableError(result);
                    return presentSaveError(result, 'PRODUCT_CATEGORY_RECOVERY_REQUIRED');
                }

                const confirmRecovery = await showConfirmModal(
                    `«${categoryName}» solo existe en este dispositivo. Para guardar el producto, confirma esta categoría en la nube conservando su ID actual.`,
                    {
                        title: 'Confirmar categoría local',
                        confirmButtonText: 'Confirmar categoría en Nube',
                        cancelButtonText: 'Cancelar'
                    }
                );
                if (!confirmRecovery) {
                    return {
                        success: false,
                        cancelled: true,
                        code: 'PRODUCT_CATEGORY_RECOVERY_CANCELLED',
                        message: 'Guardado cancelado. Conservamos los cambios del formulario.'
                    };
                }

                if (!isSaveCurrent()) return { success: false, errorPresented: true };
                const recovery = await productRepository.confirmLocalCategoryInCloud(categoryId);
                if (!recovery?.success || recovery.category?.id !== categoryId) {
                    handleActionableError(recovery?.success === false ? recovery : {
                        success: false,
                        message: 'Cloud no confirmó el ID original de la categoría. El producto no se guardó.'
                    });
                    return presentSaveError(recovery, 'PRODUCT_CATEGORY_CONFIRMATION_FAILED');
                }

                if (!isSaveCurrent()) return { success: false, errorPresented: true };
                await refreshCategories();
                if (!isSaveCurrent()) return { success: false, errorPresented: true };
                broadcastDBChange({
                    action: 'category-cloud-confirmed',
                    categoryId,
                    categoryName: recovery.category.name || categoryName,
                    timestamp: Date.now()
                });
                result = await productRepository.saveProduct(productPayload, { existingProduct: productToEdit });
                if (!isSaveCurrent()) return settleStaleSave(result);
                if (!result || typeof result !== 'object') return presentUnknownSaveResult();
            }

            if (!productRefreshMounted.current || productSaveSequence.current !== saveSequence
                || productRefreshContext.current !== saveContextKey
                || actorRuntimeController.getState().generation !== saveActorGeneration) {
                return settleStaleSave(result);
            }
            const resultCode = getProductSaveErrorCode(result, '');
            if (PRODUCT_SAVE_RESULT_UNKNOWN_CODES.has(resultCode)) {
                return presentUnknownSaveResult(resultCode);
            }
            if (result?.success !== true && result?.success !== false && !result?.partial) {
                return presentUnknownSaveResult(resultCode || 'PRODUCT_SAVE_RESULT_INVALID');
            }

            if (result?.success && result.pending === true
                && typeof imagePreparation.uploadedImage?.retainForPendingSave === 'function') {
                try {
                    await imagePreparation.uploadedImage.retainForPendingSave();
                } catch (retentionError) {
                    const code = getProductSaveErrorCode(retentionError, 'IMAGE_RETENTION_NOT_CONFIRMED');
                    Logger.warn('[Products] No se confirmó la retención temporal de la imagen.', { code });
                    result = { ...result, imageRetentionWarning: true };
                }
            }

            if (result?.partial) {
                handleActionableError(result);
                Logger.warn('[Products] Guardado de producto parcialmente aplicado.', {
                    stage: 'product_repository_result',
                    code: getProductSaveErrorCode(result, 'PRODUCT_SAVE_PARTIAL')
                });
                return { ...result, errorPresented: true };
            }

            if (result?.success) confirmedSave = result;

            if (result?.success && result.localReconciliationPending) {
                clearProductFormDraft(productFormDraftScope);
                advanceProductFormDraftGeneration();
                setProductFormDraftValues(null);
                setEditingProduct(null);
                setIsProductFormDirty(false);
                showMessageModal(result.message, () => {}, {
                    type: 'warning',
                    extraButton: {
                        text: 'Verificar y sincronizar catálogo',
                        action: async () => {
                            const refreshed = await retryTenantVerification({ refreshCatalog: true });
                            showMessageModal(
                                refreshed
                                    ? 'El catálogo se actualizó después de verificar la sesión.'
                                    : 'La verificación o actualización del catálogo sigue pendiente. No vuelvas a guardar este cambio.',
                                null,
                                { type: refreshed ? 'success' : 'warning' }
                            );
                        }
                    }
                });
                runWithoutBlocking(() => handleTabChange('view-products'));
                return {
                    success: true,
                    pending: true,
                    localReconciliationPending: true,
                    message: result.message,
                    messageHandled: true
                };
            }

            if (result?.success) {
                const productId = result.productId || productPayload.id || productToEdit?.id;
                const operation = {
                    productId,
                    epoch: useInventoryCatalogStore.getState().catalogReadEpoch,
                    contextKey: saveContextKey,
                    actorGeneration: saveActorGeneration,
                    runtime: saveRuntime,
                    pending: result.pending,
                    targetType: (productPayload.productType || productPayload.product_type || productToEdit?.productType) === 'ingredient' ? 'ingredient' : 'sellable'
                };
                if (productRefreshMounted.current && productSaveSequence.current === saveSequence
                    && productRefreshContext.current === saveContextKey
                    && actorRuntimeController.getState().generation === saveActorGeneration) {
                    productRefreshOperation.current = operation;
                    const catalog = useInventoryCatalogStore.getState();
                    setProductRefreshNotice({ operation, phase: catalog.isRefreshing || catalog.isLoadingInitial || catalog.isLoadingNextPage || productRefreshRunning.current || filters.productType !== operation.targetType ? 'waiting' : 'running' });
                    if (!catalog.isRefreshing && !catalog.isLoadingInitial && !catalog.isLoadingNextPage && !productRefreshRunning.current && filters.productType === operation.targetType) {
                        void refreshSavedProductView(operation);
                    }
                }
                let categoryRefreshFailed = false;
                try {
                    if (await refreshCategories() === false) {
                        Logger.warn('[Products] La actualización de categorías quedó pendiente.');
                    }
                } catch (refreshError) {
                    categoryRefreshFailed = true;
                    Logger.warn('[Products] No se pudieron actualizar las categorías:', refreshError);
                }

                const valueDifference = Number(result.inventoryValue || 0);
                if (!isSaveCurrent()) return settleStaleSave(result);
                let inventoryAdjustmentFailed = false;
                if (valueDifference > 0) {
                    try {
                        adjustmentAttempted = true;
                        const adjustment = await adjustInventoryValue(valueDifference, { reportResult: true });
                        inventoryAdjustmentFailed = adjustment?.status === 'failed';
                    } catch (adjustmentError) {
                        inventoryAdjustmentFailed = true;
                        Logger.error('[Products] El producto se guardó, pero falló el ajuste del valor de inventario:', adjustmentError);
                    }
                }

                if (!productRefreshMounted.current || productSaveSequence.current !== saveSequence
                    || productRefreshContext.current !== saveContextKey
                    || actorRuntimeController.getState().generation !== saveActorGeneration) {
                    return { success: true, pending: result.pending, messageHandled: true };
                }

                let successMessage = result.pending
                    ? (result.message || 'Producto guardado localmente. Se sincronizará al volver internet.')
                    : (productToEdit ? '¡Actualizado exitosamente!' : '¡Producto creado exitosamente!');
                if (categoryRefreshFailed) {
                    successMessage += '\n\nNo se pudieron actualizar las categorías.';
                }
                if (inventoryAdjustmentFailed) {
                    successMessage += '\n\nEl producto se guardó, pero no se pudo actualizar el valor de inventario. Revisa el inventario; no vuelvas a guardar el producto.';
                }

                if (imagePreparation.requiresReselection) {
                    successMessage += '\n\nLa fotografía anterior no está guardada en este dispositivo. Vuelve a seleccionarla para publicarla en la tienda en línea.';
                }
                if (result.imageRetentionWarning) {
                    successMessage += '\n\nNube no confirmó la retención temporal de la fotografía. Conecta este dispositivo y sincroniza el producto para confirmar su imagen.';
                }

                const keepFormOpen = options.intent === 'save_and_add_another' || options.keepFormOpen;
                if (!keepFormOpen) {
                    showMessageModal(successMessage, null, {
                      type: imagePreparation.requiresReselection || inventoryAdjustmentFailed || categoryRefreshFailed || result.imageRetentionWarning ? 'warning' : 'success'
                    });
                }

                broadcastDBChange({
                    action: productToEdit ? 'product-updated' : 'product-created',
                    productId: result.productId || productPayload.id || productToEdit?.id,
                    timestamp: Date.now()
                });

                if (keepFormOpen) return { success: true, pending: result.pending, message: successMessage };

                clearProductFormDraft(productFormDraftScope);
                advanceProductFormDraftGeneration();
                setProductFormDraftValues(null);
                setEditingProduct(null);
                setIsProductFormDirty(false);
                runWithoutBlocking(() => {
                    if (productPayload.productType === 'ingredient') handleTabChange('ingredients');
                    else handleTabChange('view-products');
                });

                return { success: true, messageHandled: true };
            }

            if (['DUPLICATE_BARCODE', 'DUPLICATE_PRODUCT_KEY'].includes(result?.code || result?.error?.code)) return result;
            handleActionableError(result);
            return presentSaveError(result);
        } catch (error) {
            if (!isSaveCurrent()) return settleStaleSave(confirmedSave);
            if (confirmedSave) {
                Logger.error('[Products] El producto se guardó, pero una operación posterior falló:', error);
                showMessageModal('El producto se guardó, pero no se pudo completar una operación posterior. Revisa el catálogo y el inventario; no vuelvas a guardar el producto.', null, { type: 'warning' });
                return { success: true, pending: confirmedSave.pending, messageHandled: true };
            }
            const code = getProductSaveErrorCode(error, 'PRODUCT_SAVE_EXCEPTION');
            Logger.warn('[Products] Guardado de producto sin resultado confirmado.', {
                stage: 'product_repository_call',
                code
            });
            showMessageModal(
                `No pudimos confirmar el resultado del guardado. Conserva los cambios y verifica el catálogo antes de volver a guardar. Código: ${code}.`,
                null,
                { type: 'warning' }
            );
            return { success: false, errorPresented: true, outcome: 'unknown', code };
        } finally {
            if (productRefreshMounted.current && productSaveSequence.current === saveSequence) setIsLoading(false);
        }
    };

    const handleOpenExistingFromBarcode = async (product) => {
        if (isProductFormDirty && !(await showConfirmModal(PRODUCT_FORM_EXIT_MESSAGE, {
            title: '¿Editar el producto existente?',
            confirmButtonText: 'Descartar cambios y editar',
            cancelButtonText: 'Seguir capturando'
        }))) return;
        invalidateProductCategoryCreateRequest();
        advanceProductFormDraftGeneration();
        clearProductFormDraft(productFormDraftScope);
        setProductFormDraftValues(null);
        setIsProductFormDirty(false);
        setEditingProduct(product);
    };

    const handleEditProduct = (product) => {
        invalidateProductCategoryCreateRequest();
        advanceProductFormDraftGeneration();
        clearProductFormDraft(productFormDraftScope);
        setProductFormDraftValues(null);
        setIsProductFormDirty(false);
        setEditingProduct(product);
        handleTabChange('add-product');
    };

    const handleCreateIngredient = () => {
        invalidateProductCategoryCreateRequest();
        advanceProductFormDraftGeneration();
        clearProductFormDraft(productFormDraftScope);
        setProductFormDraftValues(null);
        setIsProductFormDirty(false);
        setEditingProduct({ name: '', productType: 'ingredient' });
        handleTabChange('add-product');
    };

    const handleCancelProductForm = async () => {
        if (isProductFormDirty && !(await showConfirmModal(PRODUCT_FORM_EXIT_MESSAGE, {
            title: '¿Salir del formulario?',
            confirmButtonText: 'Sí, salir',
            cancelButtonText: 'Continuar editando'
        }))) return;

        discardProductFormChanges();
        runWithoutBlocking(() => handleTabChange('view-products'));
    };

    const handleDeleteProduct = async (product) => {
        if (!(await showConfirmModal(`¿Eliminar "${product.name}"?`, {
            title: 'Eliminar producto',
            confirmButtonText: 'Si, eliminar',
            cancelButtonText: 'Cancelar'
        }))) return;

        setIsLoading(true);
        try {
            const result = await productRepository.deleteProduct(product);
            if (!result?.success) {
                handleActionableError(result);
                return;
            }

            await refreshData();
            broadcastDBChange({ action: 'product-deleted', productId: product.id, timestamp: Date.now() });
            showMessageModal(result.pending ? 'Producto eliminado localmente. Se sincronizará al volver internet.' : 'Producto eliminado.');
        } catch (error) {
            Logger.error(error);
            showMessageModal(error?.message || 'Error al eliminar el producto.');
        } finally {
            setIsLoading(false);
        }
    };

    const handleToggleStatus = async (product) => {
        if (!canManageProducts || !product?.id || productStatusOperationRef.current) return;

        const operation = new AbortController();
        productStatusOperationRef.current = operation;
        const deactivating = product.isActive !== false;
        const contextKey = productStatusContextKey;
        const actorAtStart = actorRuntimeController.getState();
        const sameStatusContext = () => {
            const current = actorRuntimeController.getState();
            return !operation.signal.aborted
                && productStatusContextRef.current === contextKey
                && current.status === actorAtStart.status
                && current.deviceRef === actorAtStart.deviceRef
                && current.generation === actorAtStart.generation
                && current.actorKey === actorAtStart.actorKey
                && current.sessionId === actorAtStart.sessionId
                && current.tenant?.opaqueId === actorAtStart.tenant?.opaqueId;
        };
        const publishStatusNotice = (message, type) => {
            if (deactivating && sameStatusContext()) {
                setProductStatusNotice({ contextKey, message, type });
            }
        };
        setProductStatusNotice(null);
        let loading = false;
        let committedStatusMessage = null;

        try {
            // Bind the confirmation to the actor and the explicit requested state.
            const actorHandle = deactivating ? actorRuntimeController.capture('products') : null;
            if (deactivating) {
                const confirmed = await showConfirmModal(
                    'Dejará de aparecer en el punto de venta. Sus existencias se conservan y puedes reactivarlo después.',
                    {
                        title: `¿Desactivar «${product.name || 'producto'}»?`,
                        confirmButtonText: 'Desactivar',
                        cancelButtonText: 'Cancelar',
                        initialFocus: 'cancel',
                        cancelOnEscape: true,
                        resolveOnDismiss: true,
                        signal: operation.signal
                    }
                );
                if (!confirmed || operation.signal.aborted) return;
                actorHandle.assertCurrent('products');
            }

            setIsLoading(true);
            loading = true;
            const result = deactivating
                ? await productRepository.toggleProductStatus(product, false, { expectedVersion: product.serverVersion })
                : await productRepository.toggleProductStatus(product, true);
            if (!sameStatusContext()) return;
            if (result?.success !== true) {
                publishStatusNotice(result?.error?.message || result?.message || 'No se pudo completar el cambio de estado.', 'error');
                handleActionableError(result);
                return;
            }

            // Publish the confirmed outcome before the potentially slow Cloud catalog refresh.
            const statusMessage = result.pending
                ? 'Producto desactivado localmente. La sincronización está pendiente.'
                : 'Producto desactivado';
            if (deactivating) committedStatusMessage = statusMessage;
            publishStatusNotice(statusMessage, result.pending ? 'warning' : 'success');
            if (actorHandle) {
                try {
                    actorHandle.assertCurrent('products');
                } catch {
                    publishStatusNotice(`${statusMessage}. Verifica la sesión y actualiza el catálogo antes de repetir la operación.`, 'warning');
                    return;
                }
            }

            let refreshFailed = false;
            try {
                refreshFailed = await refreshData() === false;
            } catch (refreshError) {
                if (!deactivating) throw refreshError;
                refreshFailed = true;
                Logger.warn('[Products] El estado se guardó, pero la lista local no se actualizó:', refreshError);
            }

            if (!sameStatusContext()) return;
            if (actorHandle) {
                try {
                    actorHandle.assertCurrent('products');
                } catch {
                    publishStatusNotice(`${statusMessage}. Verifica la sesión y actualiza el catálogo antes de repetir la operación.`, 'warning');
                    return;
                }
            }
            broadcastDBChange({
                action: 'product-status-changed',
                productId: product.id,
                isActive: !deactivating,
                timestamp: Date.now()
            });

            if (deactivating) {
                let message = statusMessage;
                if (refreshFailed) {
                    message += '. La lista no pudo actualizarse; actualiza el catálogo antes de repetir la operación.';
                }
                const type = result.pending || refreshFailed ? 'warning' : 'success';
                publishStatusNotice(message, type);
                showMessageModal(message, null, { type });
            }
        } catch (error) {
            if (sameStatusContext()) {
                Logger.error(error);
                if (committedStatusMessage) {
                    const message = `${committedStatusMessage} No se pudo completar la actualización del catálogo; verifica el estado antes de repetir la operación.`;
                    publishStatusNotice(message, 'warning');
                    showMessageModal(message, null, { type: 'warning' });
                } else {
                    publishStatusNotice(error?.message || 'No se pudo completar el cambio de estado.', 'error');
                    handleActionableError(error);
                }
            }
        } finally {
            if (productStatusOperationRef.current === operation) {
                productStatusOperationRef.current = null;
            }
            if (loading && !operation.signal.aborted) setIsLoading(false);
        }
    };

    const handleManageBatches = (productId) => {
        setSelectedBatchProductId(productId);
        handleTabChange('batches');
    };

    const returnToLia = () => {
        const resumeSnapshot = liaProductReview?.resumeSnapshot;
        navigate(`/${ADMIN_ROUTE_PATHS.aiAgents}`, {
            state: resumeSnapshot ? { liaResumeSnapshot: resumeSnapshot } : null
        });
    };

    const refreshNoticeTarget = productRefreshNotice?.operation.targetType;
    const formProductType = (editingProduct?.productType || editingProduct?.product_type) === 'ingredient' ? 'ingredient' : 'sellable';
    const refreshNoticeCanRetry = Boolean(productRefreshNotice?.operation.runtime
        && catalogRuntimeKey() === productRefreshNotice.operation.runtime
        && runtimeState.generation === productRefreshNotice.operation.actorGeneration);
    const refreshNoticeVisible = productRefreshNotice?.operation.contextKey === productStatusContextKey
        && canManageProducts && filters.productType === refreshNoticeTarget
        && ((activeTab === 'add-product' && formProductType === refreshNoticeTarget)
            || (activeTab === 'view-products' && refreshNoticeTarget === 'sellable')
            || (activeTab === 'ingredients' && refreshNoticeTarget === 'ingredient'));

    return (
        <>
            <main className="ui-page products-page" aria-label="Productos">

            {liaProductReview && <section className="lia-product-review" aria-labelledby="lia-product-review-title">
                <div className="lia-product-review__heading">
                    <div>
                        <p className="lia-product-review__eyebrow">Revisión desde Lía</p>
                        <h2 id="lia-product-review-title">
                            {currentLiaReviewRecord.status === 'found'
                                ? currentLiaReviewRecord.product.name
                                : liaProductReview.productName || 'Registro relacionado'}
                        </h2>
                    </div>
                    <button type="button" className="lia-product-review__back" onClick={returnToLia}>Volver al análisis</button>
                </div>
                {currentLiaReviewRecord.status === 'loading' && <p role="status">Abriendo el registro del negocio…</p>}
                {currentLiaReviewRecord.status === 'context_changed' && <p role="status">El negocio o la sesión cambió. No se consultó el registro anterior.</p>}
                {currentLiaReviewRecord.status === 'invalid_reference' && <p role="status">La referencia del producto no es válida. No se abrió ningún registro.</p>}
                {currentLiaReviewRecord.status === 'permission_denied' && <p role="status">Tu permiso actual no permite revisar este registro.</p>}
                {currentLiaReviewRecord.status === 'unavailable' && <p role="status">Este producto ya no está disponible o fue eliminado. No se abrió otro registro.</p>}
                {currentLiaReviewRecord.status === 'found' && currentLiaReviewRecord.product.isActive === false && (
                    <p role="status">Este producto está archivado. Se muestra su ficha actual para consulta.</p>
                )}
                {currentLiaReviewRecord.status === 'found' && liaProductReview.costReview === true && (
                    <p className="lia-product-review__cost-note" role="note">
                        {liaProductReview.recordReference.kind === 'batches'
                            ? 'Lía analizó el costo asociado a las ventas del periodo. Los costos de lotes disponibles hoy son referencias actuales y pueden ser distintos.'
                            : 'El costo registrado actualmente en Productos puede ser distinto del costo asociado a las ventas del periodo que analizó Lía.'}
                    </p>
                )}
            </section>}

            <section className="ui-section products-tabs-section" aria-label="Secciones de productos">
            <div className="tabs-container products-tabs" id="product-tabs">
                {canManageProducts && (
                    <button
                        className={`tab-btn ${activeTab === 'add-product' ? 'active' : ''}`}
                        onClick={() => {
                            if (activeTab === 'add-product') return;
                            invalidateProductCategoryCreateRequest();
                            setEditingProduct(null);
                            handleTabChange('add-product');
                        }}
                    >
                        {editingProduct && !editingProduct.id ? 'Nuevo Insumo' : (editingProduct ? 'Editar Item' : 'Agregar Producto')}
                    </button>
                )}

                <button
                    className={`tab-btn ${activeTab === 'view-products' ? 'active' : ''}`}
                    onClick={() => handleTabChange('view-products')}
                >
                    Productos (Venta)
                </button>

                {canManageInventory && (
                    <button
                        className={`tab-btn ${activeTab === 'batches' ? 'active' : ''}`}
                        onClick={() => handleTabChange('batches')}
                    >
                        Gestionar Lotes
                    </button>
                )}

                {canManageProducts && features.hasRecipes && (
                    <button
                        className={`tab-btn ${activeTab === 'ingredients' ? 'active' : ''}`}
                        onClick={() => handleTabChange('ingredients')}
                    >
                        Ingredientes/Insumos
                    </button>
                )}

                {canManageInventory && features.hasVariants && isApparel && (
                    <button
                        className={`tab-btn ${activeTab === 'variants-view' ? 'active' : ''}`}
                        onClick={() => handleTabChange('variants-view')}
                    >
                        Inventario Global (Tallas)
                    </button>
                )}

                {canManageProducts && (
                    <button
                        className={`tab-btn ${activeTab === 'categories' ? 'active' : ''}`}
                        onClick={() => handleTabChange('categories')}
                    >
                        Categorias
                    </button>
                )}

                {canManageProducts && hasRestaurantProductSettings && (
                    <button
                        className={`tab-btn ${activeTab === 'restaurant' ? 'active' : ''}`}
                        onClick={() => handleTabChange('restaurant')}
                    >
                        Restaurante
                    </button>
                )}
            </div>
            </section>

            <section className={`ui-section products-workspace${activeTab === 'categories' ? ' products-workspace--categories' : ''}${activeTab === 'batches' ? ' products-workspace--batches' : ''}${activeTab === 'add-product' ? ' products-workspace--form' : ''}`}>
            {refreshNoticeVisible
                && productRefreshNotice.phase === 'pending' && (
                <div className="ui-alert ui-alert--info" role="status">
                    <div className="ui-alert__content">
                        <p className="ui-alert__text">{productRefreshNotice.operation.pending
                            ? 'Producto guardado localmente. La sincronización y la actualización de la lista están pendientes.'
                            : 'Producto guardado correctamente. La actualización de la lista está pendiente.'}</p>
                    </div>
                    <button type="button" className="ui-button ui-button--ghost" disabled={catalogBusy || productRefreshRunning.current || !refreshNoticeCanRetry}
                        onClick={() => void refreshSavedProductView(productRefreshNotice.operation)}>Actualizar lista</button>
                </div>
            )}
            {refreshNoticeVisible
                && (productRefreshNotice.phase === 'failed' || (productRefreshNotice.phase === 'running' && productRefreshNotice.operation.retrying)) && (
                <div className="ui-alert ui-alert--warning" role="alert">
                    <div className="ui-alert__content">
                        <p className="ui-alert__text">{productRefreshNotice.operation.pending
                            ? 'El producto se guardó localmente y está pendiente de sincronización, pero no se pudo actualizar la lista. No necesitas guardar el producto nuevamente.'
                            : 'El producto se guardó correctamente, pero no se pudo actualizar la lista. No necesitas guardar el producto nuevamente.'}</p>
                    </div>
                    <button type="button" className="ui-button ui-button--ghost" disabled={catalogBusy || productRefreshRunning.current || !refreshNoticeCanRetry}
                        onClick={() => { productRefreshNotice.operation.retrying = true; void refreshSavedProductView(productRefreshNotice.operation); }}>Actualizar lista</button>
                </div>
            )}
            {activeTab === 'add-product' && canManageProducts && (
                <ProductForm
                    key={`${productFormDraftScope || 'no-actor'}:${productFormDraftGeneration}:${editingProduct?.id || 'new-product'}`}
                    onSave={handleSaveProduct}
                    onCancel={handleCancelProductForm}
                    onDirtyChange={handleProductFormDirtyChange}
                    onOpenExisting={handleOpenExistingFromBarcode}
                    productToEdit={editingProduct}
                    initialDraftValues={productFormDraftValues}
                    categories={categories}
                    onOpenCategoryManager={handleOpenCategoryManagerFromProduct}
                    onOpenBatches={(product) => handleManageBatches(product.id)}
                />
            )}

            {activeTab === 'view-products' && !liaProductReview && canManageProducts
                && productStatusNotice?.contextKey === productStatusContextKey && (
                <div className={`ui-alert ui-alert--${productStatusNotice.type}`} role={productStatusNotice.type === 'error' ? 'alert' : 'status'}>
                    <div className="ui-alert__content">
                        <p className="ui-alert__text">{productStatusNotice.message}</p>
                    </div>
                    <button type="button" className="ui-button ui-button--ghost" onClick={() => setProductStatusNotice(null)}>Cerrar aviso</button>
                </div>
            )}

            {activeTab === 'view-products' && (!liaProductReview || isLiaProductReview) && (
                <ProductList
                    products={productsForSale}
                    categories={categories}
                    isLoading={isLoading}
                    onEdit={handleEditProduct}
                    onDelete={handleDeleteProduct}
                    onToggleStatus={handleToggleStatus}
                    onManageBatches={handleManageBatches}
                    onOpenDailyPrice={() => setShowDailyPrice(true)}
                    canManageProducts={canManageProducts}
                    canManageInventory={canManageInventory}
                    canDeleteProducts={canDeleteProducts}
                    reviewOnly={isLiaProductReview}
                    historicalCostReview={isLiaProductReview && liaProductReview.costReview === true}
                />
            )}

            {activeTab === 'ingredients' && canManageProducts && features.hasRecipes && (
                <IngredientManager
                    ingredients={ingredientsOnly}
                    onSave={handleSaveProduct}
                    onDelete={handleDeleteProduct}
                    onManageBatches={handleManageBatches}
                    onCreateIngredient={handleCreateIngredient}
                />
            )}

            {activeTab === 'categories' && canManageProducts && (
                <CategoryManager
                    categories={categories}
                    onSave={handleSaveCategory}
                    countContextKey={categoryCountContextKey}
                    onDelete={handleDeleteCategory}
                />
            )}

            {activeTab === 'batches' && canManageInventory && (
                <BatchManager
                    selectedProductId={selectedBatchProductId}
                    canManageInventory={canManageInventory}
                    onProductSelect={setSelectedBatchProductId}
                />
            )}

            {activeTab === 'variants-view' && canManageInventory && features.hasVariants && isApparel && (
                <VariantInventoryView />
            )}

            {activeTab === 'restaurant' && canManageProducts && hasRestaurantProductSettings && (
                <PreparationStationsSettings />
            )}
            </section>
            </main>

            <CategoryManagerModal
                show={showCategoryModal && canManageProducts}
                onClose={handleCloseCategoryManager}
                categories={categories}
                onSave={handleSaveCategory}
                countContextKey={categoryCountContextKey}
                onDelete={handleDeleteCategory}
                selectNewCategoryOnCreate={selectNewCategoryOnCreate}
                onCategoryCreated={productCategoryCreateRequest?.onCategoryCreated}
            />

            <DailyPriceModal
                show={showDailyPrice && canManageProducts}
                onClose={() => setShowDailyPrice(false)}
                products={products}
                onRefresh={() => refreshData()}
            />
        </>
    );
}
