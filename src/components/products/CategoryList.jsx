import { memo, useEffect, useId, useMemo, useState } from 'react';
import { Pencil, Search, Trash2, X } from 'lucide-react';
import { productRepository } from '../../services/products/productRepository';
import { useAppStore } from '../../store/useAppStore';
import { getLicenseKeyFromDetails, isCloudProductsSyncEnabled } from '../../services/sync/syncConstants';
import './CategoryList.css';

const EMPTY_CATEGORIES = [];

const normalizeCategorySearch = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();

const getProductCountLabel = (count, localOnly) => {
  if (localOnly) return count === 0 ? 'Sin productos registrados aquí' : `${count} ${count === 1 ? 'producto' : 'productos'} en este dispositivo`;
  if (count === 0) return 'Sin productos';
  return `${count} ${count === 1 ? 'producto' : 'productos'}`;
};

const CategoryAdminRow = memo(function CategoryAdminRow({
  category,
  editing,
  actionsDisabled,
  sortOrder,
  countLabel,
  reliableCount,
  onEdit,
  onDelete
}) {
  return (
    <tr className={`category-admin-row${editing ? ' category-admin-row--editing' : ''}`} aria-selected={editing}>
      <th scope="row" className="category-admin-name-cell">
        <div className="category-admin-name-content">
          <span
            className="category-admin-color"
            style={{ backgroundColor: category.color || 'var(--ui-color-primary)' }}
            aria-hidden="true"
          />
          <span className="category-admin-copy">
            <span className="category-admin-name">{category.name}</span>
            {editing && <span className="category-editing-badge">En edición</span>}
          </span>
        </div>
      </th>
      <td className="category-admin-count-cell" data-label="Productos">
        <span className="category-admin-product-count">{countLabel}</span>
      </td>
      <td className="category-admin-order-cell" data-label="Orden">
        <span className="category-admin-order">{sortOrder}</span>
      </td>
      <td className="category-admin-actions-cell" data-label="Acciones">
        <div className="category-admin-actions">
          <button
            type="button"
            className="category-admin-action"
            onClick={() => onEdit?.(category)}
            aria-label={`Editar ${category.name}`}
            aria-pressed={editing}
            title="Editar categoría"
            disabled={actionsDisabled}
          >
            <Pencil size={17} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="category-admin-action category-admin-action--delete"
            onClick={() => onDelete?.(category, reliableCount)}
            aria-label={`Eliminar ${category.name}`}
            title="Eliminar categoría"
            disabled={actionsDisabled}
          >
            <Trash2 size={17} aria-hidden="true" />
          </button>
        </div>
      </td>
    </tr>
  );
});

export default function CategoryList({
  categories,
  countContextKey = '',
  editingCategoryId = null,
  actionsDisabled = false,
  onEdit,
  onDelete
}) {
  const searchId = useId();
  const [searchQuery, setSearchQuery] = useState('');
  const [productCounts, setProductCounts] = useState(null);
  const licenseKey = useAppStore((state) => getLicenseKeyFromDetails(state.licenseDetails));
  const cloudEnabled = useAppStore((state) => isCloudProductsSyncEnabled(state.licenseDetails));
  const safeCategories = Array.isArray(categories) ? categories : EMPTY_CATEGORIES;
  const categoryIds = useMemo(() => safeCategories.map((category) => category.id).filter(Boolean), [safeCategories]);
  const categoryIdsKey = JSON.stringify(categoryIds);
  const countScopeKey = JSON.stringify([countContextKey, licenseKey || '', cloudEnabled]);

  useEffect(() => {
    let isCurrent = true;
    const snapshotCategories = safeCategories;

    if (categoryIds.length === 0) {
      setProductCounts({
        status: 'ready',
        categories: snapshotCategories,
        categoryIdsKey,
        countScopeKey,
        counts: {},
        complete: false
      });
      return () => { isCurrent = false; };
    }

    setProductCounts({
      status: 'loading',
      categories: snapshotCategories,
      categoryIdsKey,
      countScopeKey,
      counts: null,
      complete: false
    });
    productRepository.getCategoryProductCounts(categoryIds)
      .then((result) => {
        if (!isCurrent) return;
        const validResult = result?.source === 'local'
          && typeof result.complete === 'boolean'
          && result.counts
          && typeof result.counts === 'object'
          && !Array.isArray(result.counts);
        setProductCounts({
          status: validResult ? 'ready' : 'unavailable',
          categories: snapshotCategories,
          categoryIdsKey,
          countScopeKey,
          counts: validResult ? result.counts : null,
          complete: validResult && result.complete
        });
      })
      .catch(() => {
        if (!isCurrent) return;
        setProductCounts({
          status: 'unavailable',
          categories: snapshotCategories,
          categoryIdsKey,
          countScopeKey,
          counts: null,
          complete: false
        });
      });

    return () => { isCurrent = false; };
  }, [categoryIds, categoryIdsKey, countScopeKey, safeCategories]);

  const normalizedCategories = useMemo(() => safeCategories
    .map((category, sourceIndex) => ({
      category,
      sourceIndex,
      normalizedName: normalizeCategorySearch(category.name),
      sortOrder: Number(category.sortOrder) || 0
    }))
    .sort((left, right) => (left.sortOrder - right.sortOrder) || (left.sourceIndex - right.sourceIndex)), [safeCategories]);
  const normalizedQuery = useMemo(() => normalizeCategorySearch(searchQuery), [searchQuery]);
  const filteredCategories = useMemo(() => (
    normalizedQuery
      ? normalizedCategories.filter((entry) => entry.normalizedName.includes(normalizedQuery))
      : normalizedCategories
  ), [normalizedCategories, normalizedQuery]);
  const countsMatchCurrentList = productCounts?.categories === safeCategories
    && productCounts?.categoryIdsKey === categoryIdsKey
    && productCounts?.countScopeKey === countScopeKey;
  const countStatus = countsMatchCurrentList ? productCounts.status : (categoryIds.length > 0 ? 'loading' : 'ready');
  const currentCounts = countsMatchCurrentList && countStatus === 'ready' ? productCounts : null;
  const resultSummary = normalizedQuery
    ? `${filteredCategories.length} de ${safeCategories.length} categorías`
    : `${safeCategories.length} ${safeCategories.length === 1 ? 'categoría' : 'categorías'}`;

  const getCountPresentation = (categoryId) => {
    if (countStatus === 'loading') return { label: 'Consultando conteo…', count: null };
    if (countStatus !== 'ready') return { label: 'Conteo no disponible', count: null };
    const count = currentCounts?.counts?.[categoryId];
    if (!Number.isInteger(count) || count < 0) return { label: 'Conteo no disponible', count: null };
    return {
      label: getProductCountLabel(count, cloudEnabled || currentCounts.complete !== true),
      count
    };
  };

  return (
    <div className="category-admin-list">
      <div className="category-list-toolbar">
        <div>
          <h3 id="category-list-heading">Listado</h3>
          <p className="category-list-result-count" aria-live="polite">{resultSummary}</p>
        </div>
        <div className="category-search-field">
          <Search size={17} aria-hidden="true" />
          <label className="category-visually-hidden" htmlFor={searchId}>Buscar categoría</label>
          <input
            id={searchId}
            type="search"
            value={searchQuery}
            placeholder="Buscar categoría"
            autoComplete="off"
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="category-search-clear"
              onClick={() => {
                setSearchQuery('');
                document.getElementById(searchId)?.focus();
              }}
              aria-label="Limpiar búsqueda"
              title="Limpiar búsqueda"
            >
              <X size={17} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {safeCategories.length === 0 ? (
        <div className="category-list-empty" role="status">
          <strong>No hay categorías creadas</strong>
          <span>Crea una categoría para organizar y encontrar tus productos.</span>
        </div>
      ) : filteredCategories.length === 0 ? (
        <div className="category-list-no-results" role="status">
          <strong>No hay coincidencias</strong>
          <span>No encontramos categorías para «{searchQuery.trim()}».</span>
          <button
            type="button"
            className="category-reset-search"
            onClick={() => {
              setSearchQuery('');
              document.getElementById(searchId)?.focus();
            }}
          >
            Limpiar búsqueda
          </button>
        </div>
      ) : (
        <div className="category-table-scroll">
          <table className="category-table">
            <caption className="category-visually-hidden">Categorías, conteos locales cuando están disponibles, orden y acciones</caption>
            <thead>
              <tr>
                <th scope="col">Categoría</th>
                <th scope="col">Productos</th>
                <th scope="col">Orden</th>
                <th scope="col"><span className="category-visually-hidden">Acciones</span></th>
              </tr>
            </thead>
            <tbody>
              {filteredCategories.map(({ category, sortOrder }) => {
                const count = getCountPresentation(category.id);
                const reliableCount = !cloudEnabled && currentCounts?.complete === true ? count.count : null;
                return (
                  <CategoryAdminRow
                    key={category.id}
                    category={category}
                    sortOrder={sortOrder}
                    countLabel={count.label}
                    reliableCount={reliableCount}
                    editing={String(editingCategoryId || '') === String(category.id)}
                    actionsDisabled={actionsDisabled}
                    onEdit={onEdit}
                    onDelete={onDelete}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
