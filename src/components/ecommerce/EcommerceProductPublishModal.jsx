import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Link2, LoaderCircle, Save, Search, Unlink, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { getEcommercePortal } from '../../services/ecommerce/ecommerceAdminService';
import ProductShareMenu from './ProductShareMenu';
import { useAppStore } from '../../store/useAppStore';
import {
  BUSINESS_CAPABILITY_STATUS,
  resolveEcommerceBusinessPolicy
} from '../../utils/businessCapabilities';
import { normalizeEcommerceWholesaleTiers } from '../../utils/ecommerceWholesalePricing';

const MANUAL_SYNC_CONFIG = Object.freeze({
  name: 'manual',
  description: 'manual',
  category: 'manual',
  price: 'manual',
  image: 'manual'
});
const SOURCE_SYNC_CONFIG = Object.freeze({
  name: 'source',
  description: 'source',
  category: 'source',
  price: 'source',
  image: 'source'
});
const SYNC_FIELD_LABELS = Object.freeze({
  name: 'Nombre',
  description: 'Descripción',
  category: 'Categoría',
  price: 'Precio',
  image: 'Imagen'
});
const STOCK_MODES = Object.freeze(['hidden', 'status', 'exact']);

const emptyForm = {
  id: null,
  localProductRef: '',
  publicName: '',
  publicDescription: '',
  price: '',
  categoryName: '',
  isAvailable: true,
  isPublished: true,
  displayOrder: 0,
  imageUrl: null,
  stockMode: 'hidden',
  stockTracked: false,
  publicConfigurationMode: null,
  wholesaleEnabled: false,
  syncConfig: MANUAL_SYNC_CONFIG
};

const formFingerprint = (value) => JSON.stringify([
  value.localProductRef, value.publicName, value.publicDescription, value.price,
  value.categoryName, value.isAvailable, value.isPublished, value.displayOrder,
  value.imageUrl, value.stockMode, value.publicConfigurationMode,
  value.wholesaleEnabled, value.syncConfig
]);

const safeNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const publicUrl = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^https?:\/\//i.test(text) ? text : null;
};

const normalizeSyncConfig = (value, fallback = MANUAL_SYNC_CONFIG) => (
  Object.keys(SYNC_FIELD_LABELS).reduce((result, field) => {
    result[field] = value?.[field] === 'source' ? 'source' : fallback[field];
    return result;
  }, {})
);

const normalizeStockMode = (value) => (STOCK_MODES.includes(value) ? value : 'hidden');
const isProductStockTracked = (product = {}) => {
  if (
    product.sourceState === 'not_tracked'
    || product.trackStock === false
    || product.track_stock === false
  ) return false;

  const stockValue = product.stock ?? product.quantity;
  return (
    product.trackStock === true
    || product.track_stock === true
    || product.manageStock === true
    || product.manage_stock === true
    || product.batchManagement?.enabled === true
    || product.batch_management?.enabled === true
    || (stockValue !== null && stockValue !== undefined && stockValue !== '')
    || product.sourceState === 'in_stock'
    || product.sourceState === 'out_of_stock'
    || product.sourceState === 'unverified'
  );
};

const resolveStockMode = ({ canUseStockVisibility, featureEnabled, stockTracked, requestedMode }) => {
  if (!canUseStockVisibility || !featureEnabled || !stockTracked) return 'hidden';
  return normalizeStockMode(requestedMode);
};

export default function EcommerceProductPublishModal({
  open,
  editingProduct,
  localProducts,
  categoriesById,
  linkedRefs,
  canSyncCatalog = false,
  canUseStockVisibility = false,
  canShareProducts = false,
  portalSlug = '',
  storeName = '',
  limitReached,
  localCatalogLoading = false,
  localCatalogHasMore = false,
  onSearchLocalProducts,
  onLoadMoreLocalProducts,
  onClose,
  onSave,
  onDirtyChange
}) {
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [stockFeatureLoading, setStockFeatureLoading] = useState(false);
  const [stockFeatureError, setStockFeatureError] = useState(false);
  const [stockVisibilityEnabled, setStockVisibilityEnabled] = useState(false);
  const [localProductSearch, setLocalProductSearch] = useState('');
  const [selectedProductSnapshot, setSelectedProductSnapshot] = useState(null);
  const initializedModalKeyRef = useRef(null);
  const initialFormRef = useRef(emptyForm);
  const savingRef = useRef(false);
  const hasUserSearchedRef = useRef(false);
  const companyProfile = useAppStore((state) => state.companyProfile);

  const selectableLocalProducts = useMemo(() => {
    if (!selectedProductSnapshot?.id) return localProducts;
    const selectedRef = String(selectedProductSnapshot.id);
    if (localProducts.some((product) => String(product.id) === selectedRef)) {
      return localProducts;
    }
    return [selectedProductSnapshot, ...localProducts];
  }, [localProducts, selectedProductSnapshot]);

  const selectedLocalProduct = useMemo(() => {
    const selectedRef = String(form.localProductRef || '');
    if (!selectedRef) return null;
    if (
      selectedProductSnapshot
      && String(selectedProductSnapshot.id) === selectedRef
    ) return selectedProductSnapshot;
    return localProducts.find((product) => String(product.id) === selectedRef) || null;
  }, [form.localProductRef, localProducts, selectedProductSnapshot]);
  const sourceMissing = Boolean(
    editingProduct?.localProductRef
    && String(selectedProductSnapshot?.id || '') !== String(editingProduct.localProductRef)
    && !localProducts.some((product) => String(product.id) === String(editingProduct.localProductRef))
  );

  const searchActive = localProductSearch.trim().length > 0;
  const searchResults = searchActive ? localProducts : [];
  const getLocalProductCategory = (product) => (
    categoriesById.get(product?.categoryId) || product?.category || ''
  );
  const isLinkedLocalProduct = (product) => {
    const ref = String(product?.id || '');
    return Boolean(ref && linkedRefs.has(ref) && ref !== editingProduct?.localProductRef);
  };
  const getLocalProductPolicy = (product) => resolveEcommerceBusinessPolicy({
    profile: companyProfile,
    product: product || {}
  });

  const businessPolicy = useMemo(() => resolveEcommerceBusinessPolicy({
    profile: companyProfile,
    product: selectedLocalProduct || {},
    publicConfigurationMode: form.publicConfigurationMode
  }), [companyProfile, form.publicConfigurationMode, selectedLocalProduct]);
  const wholesalePreview = useMemo(() => normalizeEcommerceWholesaleTiers(
    selectedLocalProduct?.wholesaleTiers ?? selectedLocalProduct?.wholesale_tiers,
    {
      productRef: selectedLocalProduct?.id,
      replacementCost: selectedLocalProduct?.cost
    }
  ), [selectedLocalProduct]);
  const allFieldsLinked = useMemo(
    () => Object.values(form.syncConfig).every((mode) => mode === 'source'),
    [form.syncConfig]
  );

  useEffect(() => {
    if (!open) {
      initializedModalKeyRef.current = null;
      hasUserSearchedRef.current = false;
      setLocalProductSearch('');
      setSelectedProductSnapshot(null);
      return;
    }

    const modalKey = editingProduct
      ? `edit:${editingProduct.id || editingProduct.localProductRef || 'unknown'}`
      : 'new';
    if (initializedModalKeyRef.current === modalKey) return;
    initializedModalKeyRef.current = modalKey;
    hasUserSearchedRef.current = false;
    setLocalProductSearch('');

    if (!editingProduct) {
      setSelectedProductSnapshot(null);
      const nextForm = {
        ...emptyForm,
        isPublished: !limitReached,
        syncConfig: canSyncCatalog ? SOURCE_SYNC_CONFIG : MANUAL_SYNC_CONFIG
      };
      initialFormRef.current = nextForm;
      setForm(nextForm);
      return;
    }

    const linkedProduct = localProducts.find(
      (product) => String(product.id) === String(editingProduct.localProductRef || '')
    ) || null;
    setSelectedProductSnapshot(linkedProduct);
    const nextForm = {
      id: editingProduct.id,
      localProductRef: editingProduct.localProductRef || '',
      publicName: editingProduct.publicName || '',
      publicDescription: editingProduct.publicDescription || '',
      price: String(editingProduct.price ?? ''),
      categoryName: editingProduct.categoryName || '',
      isAvailable: editingProduct.manualAvailable ?? editingProduct.isAvailable !== false,
      isPublished: editingProduct.isPublished !== false,
      displayOrder: editingProduct.displayOrder || 0,
      imageUrl: editingProduct.imageUrl || null,
      stockMode: normalizeStockMode(editingProduct.stockMode),
      stockTracked: linkedProduct
        ? isProductStockTracked(linkedProduct)
        : isProductStockTracked(editingProduct),
      publicConfigurationMode: editingProduct.publicConfigurationMode
        ?? editingProduct.public_configuration_mode
        ?? null,
      wholesaleEnabled: editingProduct.wholesaleEnabled
        ?? editingProduct.wholesale_enabled
        ?? false,
      syncConfig: canSyncCatalog
        ? normalizeSyncConfig(editingProduct.syncConfig, MANUAL_SYNC_CONFIG)
        : MANUAL_SYNC_CONFIG
    };
    initialFormRef.current = nextForm;
    setForm(nextForm);
  }, [canSyncCatalog, editingProduct, limitReached, localProducts, open]);

  useEffect(() => {
    if (!open || !form.localProductRef) return;
    const sourceProduct = localProducts.find(
      (product) => String(product.id) === String(form.localProductRef)
    );
    if (!sourceProduct) return;

    setSelectedProductSnapshot((current) => {
      if (current && String(current.id) === String(sourceProduct.id)) return current;
      return sourceProduct;
    });

    setForm((current) => {
      if (String(current.localProductRef) !== String(sourceProduct.id)) return current;
      const stockTracked = isProductStockTracked(sourceProduct);
      const categoryName = current.categoryName
        || categoriesById.get(sourceProduct.categoryId)
        || sourceProduct.category
        || '';
      if (
        current.stockTracked === stockTracked
        && current.categoryName === categoryName
      ) return current;
      return {
        ...current,
        stockTracked,
        stockMode: stockTracked ? current.stockMode : 'hidden',
        categoryName
      };
    });
  }, [categoriesById, form.localProductRef, localProducts, open]);

  useEffect(() => {
    if (
      !open
      || editingProduct
      || !hasUserSearchedRef.current
      || typeof onSearchLocalProducts !== 'function'
    ) return undefined;
    const timeoutId = window.setTimeout(() => {
      void onSearchLocalProducts(localProductSearch);
    }, 250);
    return () => window.clearTimeout(timeoutId);
  }, [editingProduct, localProductSearch, onSearchLocalProducts, open]);

  useEffect(() => {
    let active = true;
    if (!open || !canUseStockVisibility) {
      setStockFeatureLoading(false);
      setStockFeatureError(false);
      setStockVisibilityEnabled(false);
      return () => { active = false; };
    }

    setStockFeatureLoading(true);
    setStockFeatureError(false);
    void getEcommercePortal().then((result) => {
      if (!active) return;
      if (result?.success !== true) {
        setStockVisibilityEnabled(false);
        setStockFeatureError(true);
      } else {
        setStockVisibilityEnabled(result?.features?.stockVisibility === true);
        setStockFeatureError(false);
      }
      setStockFeatureLoading(false);
    }, () => {
      if (!active) return;
      setStockVisibilityEnabled(false);
      setStockFeatureError(true);
      setStockFeatureLoading(false);
    });

    return () => { active = false; };
  }, [canUseStockVisibility, open]);

  const isDirty = formFingerprint(form) !== formFingerprint(initialFormRef.current);
  useEffect(() => {
    onDirtyChange?.(open && isDirty);
  }, [isDirty, onDirtyChange, open]);

  useEffect(() => {
    if (!open || !isDirty) return undefined;
    const confirmUnload = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', confirmUnload);
    return () => window.removeEventListener('beforeunload', confirmUnload);
  }, [open, isDirty]);

  if (!open) return null;

  const requestClose = () => {
    if (savingRef.current) return;
    if (isDirty && !window.confirm('¿Descartar los cambios sin guardar de este producto?')) return;
    onClose();
  };

  const clearSelectedProduct = () => {
    setSelectedProductSnapshot(null);
    setForm((current) => ({
      ...current,
      localProductRef: '',
      stockMode: 'hidden',
      stockTracked: false,
      publicConfigurationMode: null,
      wholesaleEnabled: false
    }));
  };

  const selectLocalProduct = (product) => {
    if (!product) {
      clearSelectedProduct();
      return;
    }
    const stockTracked = isProductStockTracked(product);
    setSelectedProductSnapshot(product);
    setForm((current) => ({
      ...current,
      localProductRef: String(product.id),
      publicName: product.name || '',
      publicDescription: product.description || '',
      price: String(product.price ?? 0),
      categoryName: getLocalProductCategory(product),
      imageUrl: publicUrl(product.imageUrl || product.image),
      stockTracked,
      stockMode: stockTracked ? current.stockMode : 'hidden',
      publicConfigurationMode: null,
      wholesaleEnabled: false
    }));
  };

  const chooseProduct = (event) => {
    const product = selectableLocalProducts.find(
      (item) => String(item.id) === event.target.value
    );
    selectLocalProduct(product || null);
  };

  const setFieldMode = (field, linked) => {
    setForm((current) => ({
      ...current,
      syncConfig: {
        ...current.syncConfig,
        [field]: linked ? 'source' : 'manual'
      }
    }));
  };

  const setAllFieldsMode = (linked) => {
    setForm((current) => ({
      ...current,
      syncConfig: linked ? SOURCE_SYNC_CONFIG : MANUAL_SYNC_CONFIG
    }));
  };

  const submit = async (event) => {
    event.preventDefault();
    if (savingRef.current) return;
    const price = Number(form.price);
    const localProduct = selectedLocalProduct;
    if (!form.localProductRef.trim()) return toast.error('Selecciona un producto del catálogo local.');
    if (sourceMissing || !localProduct) {
      return toast.error(
        'No encontramos el producto original en el catálogo local. Puedes consultar esta ficha, pero para modificarla primero debes recuperar el producto original.'
      );
    }
    if (!form.publicName.trim()) return toast.error('El nombre público es obligatorio.');
    if (!Number.isFinite(price) || price < 0) return toast.error('El precio público debe ser mayor o igual a cero.');
    if (!editingProduct && limitReached && form.isPublished) {
      return toast.error('Llegaste al límite de productos publicados de tu plan.');
    }
    if (canUseStockVisibility && stockFeatureError) {
      return toast.error('No se pudo validar la política de inventario público. Intenta nuevamente.');
    }
    if (form.isPublished && [
      BUSINESS_CAPABILITY_STATUS.REQUIRES_REVIEW,
      'hidden_incompatible'
    ].includes(businessPolicy.status)) {
      return toast.error(
        businessPolicy.status === 'hidden_incompatible'
          ? 'El producto es incompatible con la tienda y no se puede publicar.'
          : 'El producto requiere revisión. Publícalo sin extras o déjalo despublicado.'
      );
    }
    if (form.wholesaleEnabled && !wholesalePreview.valid) {
      return toast.error('No hay niveles de mayoreo públicos válidos.');
    }

    savingRef.current = true;
    setSaving(true);
    let saved = false;
    try {
      const payload = {
        id: form.id,
        sourceType: editingProduct?.sourceType || 'local_snapshot',
        localProductRef: form.localProductRef.trim(),
        publicName: form.publicName.trim(),
        publicDescription: form.publicDescription.trim() || null,
        price,
        categoryName: form.categoryName.trim() || null,
        isAvailable: form.isAvailable,
        manualAvailable: form.isAvailable,
        isPublished: form.isPublished,
        displayOrder: Math.max(0, Math.trunc(safeNumber(form.displayOrder, 0))),
        imageUrl: publicUrl(form.imageUrl),
        stockMode: resolveStockMode({
          canUseStockVisibility,
          featureEnabled: stockVisibilityEnabled,
          stockTracked: form.stockTracked,
          requestedMode: form.stockMode
        }),
        metadata: { source: 'admin_ui' }
      };
      if (localProduct) {
        Object.assign(payload, {
          localProduct,
          publicConfigurationMode: form.publicConfigurationMode,
          wholesaleEnabled: form.wholesaleEnabled,
          syncConfig: canSyncCatalog ? normalizeSyncConfig(form.syncConfig) : MANUAL_SYNC_CONFIG
        });
      }
      saved = await onSave(payload);
    } catch {
      toast.error('No se pudo guardar el producto. Tus cambios siguen aquí.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
    if (saved) onClose();
  };

  const stockSelectorDisabled = (
    stockFeatureLoading
    || stockFeatureError
    || !stockVisibilityEnabled
    || !form.stockTracked
  );

  return (
    <div className="ecom-admin-modal-backdrop ecom-catalog-editor-backdrop" onMouseDown={(event) => event.target === event.currentTarget && requestClose()}>
      <section className="ecom-admin-modal ecom-catalog-editor" role="dialog" aria-modal="true" aria-labelledby="ecom-product-title">
        <header>
          <div>
            <h3 id="ecom-product-title">{editingProduct ? 'Editar producto' : 'Publicar producto'}</h3>
            <small>Catálogo de la tienda</small>
          </div>
          <button type="button" className="ecom-admin-icon-button" onClick={requestClose} aria-label="Cerrar">
            <X size={20} />
          </button>
        </header>

        <form onSubmit={submit} onInvalidCapture={(event) => {
          const disclosure = event.target.closest('details');
          if (disclosure) disclosure.open = true;
        }}>
          <div className="form-group ecom-admin-span-2 ecom-catalog-editor-origin">
            <label className="form-label" htmlFor="ecom-local-product-select">Producto del catálogo local *</label>
            <span className="ecom-admin-local-product-search">
              <Search size={16} aria-hidden="true" />
              <input
                className="form-input"
                type="search"
                value={localProductSearch}
                onChange={(event) => {
                  hasUserSearchedRef.current = true;
                  setLocalProductSearch(event.target.value);
                }}
                placeholder="Buscar por nombre, código o SKU"
                aria-label="Buscar producto local"
                disabled={Boolean(editingProduct)}
              />
            </span>

            {searchActive && (
              <div
                className="ecom-admin-product-search-results"
                role="region"
                aria-label="Resultados de búsqueda"
                aria-live="polite"
              >
                <div className="ecom-admin-product-search-results-heading">
                  <strong>Resultados</strong>
                  {localCatalogLoading && <small>Cargando productos…</small>}
                </div>
                {!localCatalogLoading && searchResults.length === 0 && (
                  <div className="ecom-admin-product-search-results-empty">
                    No encontramos productos con esa búsqueda.
                  </div>
                )}
                {searchResults.map((product) => {
                  const ref = String(product.id);
                  const linked = isLinkedLocalProduct(product);
                  const selected = String(form.localProductRef) === ref;
                  const policy = getLocalProductPolicy(product);
                  const categoryName = getLocalProductCategory(product);
                  const secondaryRef = product.sku || product.barcode;
                  return (
                    <button
                      key={ref}
                      type="button"
                      className={`ecom-admin-product-search-result${selected ? ' is-selected' : ''}`}
                      onClick={() => selectLocalProduct(product)}
                      disabled={linked}
                      aria-label={`Seleccionar ${product.name}`}
                      aria-pressed={selected}
                    >
                      <span className="ecom-admin-product-search-result-copy">
                        <strong>{product.name}</strong>
                        <span className="ecom-admin-product-search-result-meta">
                          ${safeNumber(product.price).toFixed(2)}
                          {categoryName ? ` · ${categoryName}` : ''}
                        </span>
                        {secondaryRef && (
                          <small>SKU/código: {String(secondaryRef)}</small>
                        )}
                      </span>
                      <span className="ecom-admin-product-search-result-status">
                        {policy.status === BUSINESS_CAPABILITY_STATUS.REQUIRES_REVIEW && (
                          <small className="is-review">Requiere revisión</small>
                        )}
                        {linked && <small className="is-linked">Ya agregado</small>}
                        {selected && !linked && <small className="is-selected">Seleccionado</small>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <select
              id="ecom-local-product-select"
              className="form-input"
              value={form.localProductRef}
              onChange={chooseProduct}
              disabled={Boolean(editingProduct)}
              required
            >
              <option value="">Selecciona un producto</option>
              {selectableLocalProducts.map((product) => {
                const ref = String(product.id);
                const linked = isLinkedLocalProduct(product);
                return (
                  <option key={ref} value={ref} disabled={linked}>
                    {product.name} — ${safeNumber(product.price).toFixed(2)}
                    {getLocalProductPolicy(product).status === BUSINESS_CAPABILITY_STATUS.REQUIRES_REVIEW
                      ? ' — Requiere revisión'
                      : ''}
                    {linked ? ' (ya agregado)' : ''}
                  </option>
                );
              })}
            </select>
            <small className="ecom-admin-help">
              {canSyncCatalog
                ? 'Lanzo Nube puede mantener vinculados los campos elegidos sin sobrescribir los campos manuales.'
                : 'Se guarda una copia pública; tu producto local no se modifica.'}
            </small>
            {localCatalogLoading && !searchActive && <small className="ecom-admin-help">Cargando productos…</small>}
            {!localCatalogLoading && !searchActive && selectableLocalProducts.length === 0 && (
              <small className="ecom-admin-help">No encontramos productos activos disponibles.</small>
            )}
            {localCatalogHasMore && !editingProduct && (
              <button
                type="button"
                className="btn btn-secondary ecom-admin-load-more-products"
                onClick={() => onLoadMoreLocalProducts?.(localProductSearch.trim())}
                disabled={localCatalogLoading}
              >
                {searchActive ? 'Cargar más resultados' : 'Cargar más productos'}
              </button>
            )}
          </div>

          {canSyncCatalog && !sourceMissing && (
            <details className="ecom-catalog-editor-disclosure ecom-admin-span-2">
              <summary>
                <span><Link2 size={17} /> Sincronización PRO</span>
                <small>{Object.values(form.syncConfig).filter((mode) => mode === 'source').length} de 5 campos vinculados</small>
                <ChevronDown size={18} aria-hidden="true" />
              </summary>
              <fieldset className="ecom-admin-sync-fields">
                <legend>Vinculación con el producto local</legend>
              <label className="ecom-admin-sync-master">
                <input
                  type="checkbox"
                  checked={allFieldsLinked}
                  onChange={(event) => setAllFieldsMode(event.target.checked)}
                />
                <span>
                  <strong>Mantener sincronizado con el producto local</strong>
                  <small>Los campos manuales nunca se sobrescriben.</small>
                </span>
              </label>
              <div className="ecom-admin-sync-field-grid">
                {Object.entries(SYNC_FIELD_LABELS).map(([field, label]) => {
                  const linked = form.syncConfig[field] === 'source';
                  return (
                    <label key={field} className={linked ? 'is-linked' : 'is-manual'}>
                      <input
                        type="checkbox"
                        checked={linked}
                        onChange={(event) => setFieldMode(field, event.target.checked)}
                      />
                      {linked ? <Link2 size={15} /> : <Unlink size={15} />}
                      <span>
                        <strong>{label}</strong>
                        <small>{linked ? 'Sincronizado con el producto local' : 'Este campo se administra manualmente'}</small>
                      </span>
                    </label>
                  );
                })}
              </div>
              </fieldset>
            </details>
          )}
          {sourceMissing && (
            <div className="ecom-admin-alert ecom-admin-span-2" role="alert">
              <strong>Producto original no encontrado</strong>
              <span>
                No encontramos el producto original en el catálogo local. Puedes consultar esta
                ficha, pero para modificarla primero debes recuperar el producto original.
              </span>
            </div>
          )}

          <div className="ecom-catalog-editor-section-title ecom-admin-span-2">
            <h4>Datos para clientes</h4>
          </div>
          <label className="form-group">
            <span className="form-label">Nombre público *</span>
            <input className="form-input" value={form.publicName} disabled={canSyncCatalog && form.syncConfig.name === 'source'} onChange={(event) => setForm((current) => ({ ...current, publicName: event.target.value }))} maxLength={160} required />
          </label>
          <label className="form-group">
            <span className="form-label">Precio público *</span>
            <input className="form-input" type="number" min="0" step="0.01" value={form.price} disabled={canSyncCatalog && form.syncConfig.price === 'source'} onChange={(event) => setForm((current) => ({ ...current, price: event.target.value }))} required />
          </label>
          <label className="form-group">
            <span className="form-label">Categoría pública</span>
            <input className="form-input" value={form.categoryName} disabled={canSyncCatalog && form.syncConfig.category === 'source'} onChange={(event) => setForm((current) => ({ ...current, categoryName: event.target.value }))} maxLength={120} />
          </label>
          <details className="ecom-catalog-editor-disclosure ecom-admin-span-2">
            <summary>
              <span>Descripción y orden</span>
              <small>Opciones adicionales</small>
              <ChevronDown size={18} aria-hidden="true" />
            </summary>
            <div className="ecom-catalog-editor-detail-fields">
              <label className="form-group">
                <span className="form-label">Descripción pública</span>
                <textarea className="form-textarea" rows={3} value={form.publicDescription} disabled={canSyncCatalog && form.syncConfig.description === 'source'} onChange={(event) => setForm((current) => ({ ...current, publicDescription: event.target.value }))} maxLength={1000} />
              </label>
              <label className="form-group">
                <span className="form-label">Orden</span>
                <input className="form-input" type="number" min="0" step="1" value={form.displayOrder} onChange={(event) => setForm((current) => ({ ...current, displayOrder: event.target.value }))} />
              </label>
            </div>
          </details>

          <div className="ecom-catalog-editor-section-title ecom-admin-span-2">
            <h4>Disponibilidad y publicación</h4>
            <p>Publicado controla si aparece en la tienda. La disponibilidad manual y el stock determinan si puede ofrecerse.</p>
          </div>
          {canUseStockVisibility && (
            <label className="form-group ecom-admin-span-2">
              <span className="form-label">Visibilidad del inventario</span>
              <select
                className="form-input"
                value={stockSelectorDisabled && !stockFeatureError ? 'hidden' : form.stockMode}
                disabled={stockSelectorDisabled}
                onChange={(event) => setForm((current) => ({
                  ...current,
                  stockMode: normalizeStockMode(event.target.value)
                }))}
              >
                <option value="hidden">Ocultar stock</option>
                <option value="status">Mostrar Disponible / Agotado</option>
                <option value="exact">Mostrar cantidad exacta</option>
              </select>
              <small className="ecom-admin-help">
                {stockFeatureLoading
                  ? 'Validando la función de inventario público…'
                  : stockFeatureError
                    ? 'No se pudo validar la política de inventario. No se guardarán cambios hasta reintentar.'
                    : !stockVisibilityEnabled
                    ? 'La visibilidad de inventario no está habilitada para esta licencia.'
                    : !form.stockTracked
                      ? 'Este producto no controla inventario; el stock permanecerá oculto.'
                      : 'La disponibilidad pública también respeta el control manual del producto.'}
              </small>
            </label>
          )}

          <div className="ecom-admin-modal-toggles ecom-admin-span-2">
            <label><input type="checkbox" checked={form.isAvailable} onChange={(event) => setForm((current) => ({ ...current, isAvailable: event.target.checked }))} /><span>Disponible manualmente para clientes</span></label>
            <label><input type="checkbox" checked={form.isPublished} onChange={(event) => setForm((current) => ({ ...current, isPublished: event.target.checked }))} disabled={!editingProduct && limitReached} /><span>Publicado</span></label>
          </div>
          {!sourceMissing && <>
          <div className="ecom-catalog-editor-section-title ecom-admin-span-2">
            <h4>Configuraciones comerciales</h4>
          </div>
          {businessPolicy.status === 'hidden_incompatible' && (
            <div className="ecom-admin-alert ecom-admin-span-2" role="alert">
              <strong>Producto incompatible con el rubro actual</strong>
              <span>No se puede publicar mientras mantenga esta incompatibilidad.</span>
            </div>
          )}
          {(businessPolicy.status === BUSINESS_CAPABILITY_STATUS.REQUIRES_REVIEW
            || form.publicConfigurationMode === BUSINESS_CAPABILITY_STATUS.SIMPLE_OVERRIDE) && (
            <div className="ecom-admin-alert ecom-admin-span-2" role="alert">
              <strong>Requiere revisión</strong>
              <span>
                Este producto utiliza extras que no están disponibles para el rubro
                actual. Los datos originales del POS no se modificarán.
              </span>
              <label>
                <input
                  type="checkbox"
                  checked={form.publicConfigurationMode === BUSINESS_CAPABILITY_STATUS.SIMPLE_OVERRIDE}
                  onChange={(event) => setForm((current) => ({
                    ...current,
                    publicConfigurationMode: event.target.checked
                      ? BUSINESS_CAPABILITY_STATUS.SIMPLE_OVERRIDE
                      : null
                  }))}
                />
                Publicar sin extras en la tienda online
              </label>
            </div>
          )}
          {form.wholesaleEnabled && !wholesalePreview.valid && (
            <div className="ecom-admin-alert ecom-admin-span-2" role="alert">
              <strong>Revisa los niveles de mayoreo</strong>
              <span>Hay niveles inválidos. Corrige la configuración de origen antes de guardar.</span>
            </div>
          )}
          {wholesalePreview.tiers.length > 0 && (
            <details className="ecom-catalog-editor-disclosure ecom-admin-span-2">
              <summary>
                <span>Mayoreo</span>
                <small>{form.wholesaleEnabled ? 'Visible en la tienda' : 'No publicado'}</small>
                <ChevronDown size={18} aria-hidden="true" />
              </summary>
              <div className="ecom-catalog-editor-detail-fields">
              <label>
                <input
                  type="checkbox"
                  checked={form.wholesaleEnabled}
                  disabled={(
                    !businessPolicy.capabilities.supportsWholesalePricing
                    || !wholesalePreview.valid
                  )}
                  onChange={(event) => setForm((current) => ({
                    ...current,
                    wholesaleEnabled: event.target.checked
                  }))}
                />
                Mostrar precios de mayoreo en la tienda online
              </label>
              {form.wholesaleEnabled && (
                <small className="ecom-admin-help">
                  Precio normal: ${safeNumber(selectedLocalProduct?.price).toFixed(2)}.{' '}
                  {wholesalePreview.tiers
                    .filter((tier) => tier.sourceAvailable)
                    .map((tier) => `Desde ${tier.minQuantity} piezas: $${tier.unitPrice.toFixed(2)} c/u`)
                    .join(' · ')}
                </small>
              )}
              {wholesalePreview.warnings.length > 0 && (
                <small className="ecom-admin-help" role="alert">
                  Revisa los niveles duplicados, inválidos o inferiores al costo antes
                  de publicarlos.
                </small>
              )}
              </div>
            </details>
          )}
          {canUseStockVisibility && (
            <small className="ecom-admin-help ecom-admin-span-2">
              La disponibilidad pública requiere que el producto esté publicado, habilitado manualmente y disponible en la fuente local.
            </small>
          )}
          </>}

          <footer className="ecom-admin-span-2 ecom-catalog-editor-footer">
            {canShareProducts
              && editingProduct?.isPublished === true
              && editingProduct?.sharingAvailable === true ? (
                <div className="ecom-catalog-editor-share">
                  <ProductShareMenu
                    context="admin"
                    product={editingProduct}
                    slug={portalSlug}
                    storeName={storeName}
                    enabled
                  />
                  {isDirty && (
                    <small>El enlace comparte la ficha publicada confirmada; estos cambios aparecerán después de guardarlos.</small>
                  )}
                </div>
              ) : null}
            <button type="button" className="btn btn-secondary" onClick={requestClose} disabled={saving}>Cancelar</button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={(
                saving
                || stockFeatureLoading
                || stockFeatureError
                || sourceMissing
                || Boolean(editingProduct && !selectedLocalProduct)
              )}
            >
              {saving ? <LoaderCircle className="ecom-admin-spin" size={17} /> : <Save size={17} />}
              Guardar producto
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}

export const ecommerceProductPublishModalInternals = Object.freeze({
  MANUAL_SYNC_CONFIG,
  SOURCE_SYNC_CONFIG,
  normalizeSyncConfig,
  normalizeStockMode,
  isProductStockTracked,
  resolveStockMode
});
