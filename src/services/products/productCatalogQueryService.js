// Use the same tenant-aware Dexie instance without loading the financial services in db/index.
import { db, STORES } from '../db/dexie';
import { categoriesRepository } from '../db/general';
import {
  checkHasExpiredProductsForPosMenu,
  isExpiredForPosMenu,
  isOutOfStockForPosMenu,
  resolveExpiredProductIdsForPosMenu,
} from './productMenuEligibility';

export const POS_CATALOG_PAGE_SIZE = 50;
export const INVENTORY_CATALOG_PAGE_SIZE = 50;

export const INVENTORY_UNCATEGORIZED_FILTER = Object.freeze({ type: 'uncategorized' });

export const isInventoryUncategorizedFilter = (categoryId) => (
  Boolean(categoryId && typeof categoryId === 'object' && categoryId.type === 'uncategorized')
);

export const normalizeInventoryCategoryFilter = (categoryId) => (
  isInventoryUncategorizedFilter(categoryId) ? INVENTORY_UNCATEGORIZED_FILTER : (categoryId ?? null)
);

const getPosCatalogSortValue = (product) => String(product?.createdAt || '');
const getPosCatalogId = (product) => String(product?.id || '');
const compareIndexedStrings = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

export const comparePosCatalogProducts = (left, right) => {
  const sortComparison = compareIndexedStrings(
    getPosCatalogSortValue(right), getPosCatalogSortValue(left)
  );
  if (sortComparison !== 0) return sortComparison;
  return compareIndexedStrings(getPosCatalogId(right), getPosCatalogId(left));
};

const createPosCatalogCursor = (product) => product ? ({
  sortValue: getPosCatalogSortValue(product),
  id: getPosCatalogId(product)
}) : null;

const isValidPosCatalogCursor = (cursor) => (
  Boolean(cursor)
  && typeof cursor.sortValue === 'string'
  && typeof cursor.id === 'string'
  && cursor.id.length > 0
);

const getInventoryCatalogSortValue = (product) => String(product?.createdAt || '');
const getInventoryCatalogId = (product) => String(product?.id || '');
const hasIndexedCreatedAt = (product) => typeof product?.createdAt === 'string';

export const compareInventoryCatalogProducts = (left, right) => {
  const sortComparison = compareIndexedStrings(
    getInventoryCatalogSortValue(right), getInventoryCatalogSortValue(left)
  );
  if (sortComparison !== 0) return sortComparison;
  return compareIndexedStrings(getInventoryCatalogId(right), getInventoryCatalogId(left));
};

const createInventoryCatalogCursor = (product) => product ? ({
  createdAt: getInventoryCatalogSortValue(product),
  id: getInventoryCatalogId(product)
}) : null;

const isAfterInventoryCatalogCursor = (product, cursor) => {
  if (!cursor) return true;
  const createdAt = getInventoryCatalogSortValue(product);
  if (createdAt < cursor.createdAt) return true;
  if (createdAt > cursor.createdAt) return false;
  return getInventoryCatalogId(product) < cursor.id;
};

const isAfterPosCatalogCursor = (product, cursor) => {
  if (!cursor) return true;
  const sortValue = getPosCatalogSortValue(product);
  if (sortValue < cursor.sortValue) return true;
  if (sortValue > cursor.sortValue) return false;
  return getPosCatalogId(product) < cursor.id;
};

const sortCategories = (categories = []) => [...categories]
  .sort((left, right) => (left.sortOrder || 0) - (right.sortOrder || 0));

export const isPosCatalogEligible = (product) => (
  Boolean(product?.id)
  && product.isActive !== false
  && !product.deletedAt
  && !product.deletedTimestamp
  && product.productType !== 'ingredient'
  && product.product_type !== 'ingredient'
);

export const loadCatalogCategories = async () => {
  const categories = await categoriesRepository.getActiveCategories();
  return sortCategories(categories || []);
};

const getInventoryProductType = (product) => (
  product?.productType ?? product?.product_type ?? null
);

const matchesInventoryStatus = (product, status) => {
  const isActive = product?.isActive !== false;
  if (status === 'inactive') return !isActive;
  if (status === 'all') return true;
  return isActive;
};

const matchesInventoryCategory = (product, categoryFilter) => {
  if (categoryFilter === null || categoryFilter === undefined) return true;

  const productCategoryId = [product?.categoryId, product?.category_id]
    .find((value) => value !== null && value !== undefined && value !== '') ?? null;
  if (isInventoryUncategorizedFilter(categoryFilter)) return productCategoryId === null;
  return productCategoryId === categoryFilter;
};

export const isInventoryCatalogEligible = (product, options = {}) => {
  if (!product?.id || product.deletedAt || product.deletedTimestamp) return false;
  if (!matchesInventoryStatus(product, options.status || 'active')) return false;

  const requestedType = options.productType ?? null;
  const productType = getInventoryProductType(product);
  if (requestedType === 'sellable' && productType !== null && productType !== 'sellable') {
    return false;
  }
  if (requestedType && requestedType !== 'sellable' && productType !== requestedType) {
    return false;
  }

  if (!matchesInventoryCategory(product, options.categoryId ?? null)) return false;

  if (options.outOfStockOnly && !isOutOfStockForPosMenu(product)) return false;
  return true;
};

export const isActiveIngredientForConfiguration = (product) => (
  Boolean(product?.id)
  && product.isActive !== false
  && !product.deletedAt
  && !product.deletedTimestamp
  && getInventoryProductType(product) === 'ingredient'
);

export const queryActiveIngredientsForConfiguration = async () => {
  const products = await db.table(STORES.MENU).toArray();
  return products
    .filter(isActiveIngredientForConfiguration)
    .sort((left, right) => String(left.name || '').localeCompare(String(right.name || ''), 'es'));
};

const catalogReadDatabase = (assertCurrent) => assertCurrent ? {
  table(storeName) {
    assertCurrent();
    return db.table(storeName);
  }
} : db;

export const queryInventoryCatalogPage = async (options = {}) => {
  const catalogDb = catalogReadDatabase(options.assertCurrent);
  const pageSize = Number.isInteger(options.pageSize) && options.pageSize > 0
    ? options.pageSize
    : INVENTORY_CATALOG_PAGE_SIZE;
  const requestedCursor = options.cursor?.createdAt !== undefined && options.cursor?.id
    ? {
      createdAt: String(options.cursor.createdAt || ''),
      id: String(options.cursor.id)
    }
    : null;

  const requestedLimit = pageSize + 1;
  const eligible = [];
  let scanCursor = requestedCursor;
  let exhausted = false;
  let scannedRecords = 0;
  let materializedRecords = 0;
  const menuTable = catalogDb.table(STORES.MENU);
  const [catalogCount, indexedCreatedAtCount] = await Promise.all([
    menuTable.count(),
    menuTable.orderBy('createdAt').count()
  ]);
  const hasLegacyCreatedAtRows = catalogCount > indexedCreatedAtCount;

  while (eligible.length < requestedLimit && !exhausted) {
    const remaining = requestedLimit - eligible.length;
    let collection = scanCursor
      ? menuTable.where('createdAt').belowOrEqual(scanCursor.createdAt).reverse()
      : menuTable.orderBy('createdAt').reverse();

    collection = collection.filter((product) => {
      scannedRecords += 1;
      return isAfterInventoryCatalogCursor(product, scanCursor)
        && isInventoryCatalogEligible(product, options);
    });

    let candidates = await collection.limit(remaining).toArray();
    let materializedCandidates = candidates.length;
    const indexedExhausted = candidates.length < remaining
      || getInventoryCatalogSortValue(candidates[candidates.length - 1]) === '';
    if (hasLegacyCreatedAtRows && indexedExhausted) {
      const legacyCollection = menuTable.orderBy(':id').reverse().filter((product) => {
        scannedRecords += 1;
        return !hasIndexedCreatedAt(product)
          && isAfterInventoryCatalogCursor(product, scanCursor)
          && isInventoryCatalogEligible(product, options);
      });
      const legacyCandidates = await legacyCollection.limit(remaining).toArray();
      materializedCandidates += legacyCandidates.length;
      candidates = [...candidates, ...legacyCandidates]
        .sort(compareInventoryCatalogProducts)
        .slice(0, remaining);
    }
    materializedRecords += materializedCandidates;
    if (candidates.length === 0) {
      exhausted = true;
      break;
    }

    if (options.expiredOnly) {
      const expiredProductIds = await resolveExpiredProductIdsForPosMenu(
        candidates,
        { db: catalogDb, STORES }
      );
      for (const product of candidates) {
        if (!isOutOfStockForPosMenu(product)
          && (expiredProductIds.has(product.id) || isExpiredForPosMenu(product))) {
          eligible.push(product);
        }
      }
    } else {
      eligible.push(...candidates);
    }

    scanCursor = createInventoryCatalogCursor(candidates[candidates.length - 1]);
    exhausted = candidates.length < remaining;
  }

  const pageCandidates = eligible.sort(compareInventoryCatalogProducts).slice(0, requestedLimit);
  const hasMore = pageCandidates.length > pageSize;
  const data = pageCandidates.slice(0, pageSize);
  options.assertCurrent?.();

  return {
    data,
    items: data,
    hasMore,
    nextCursor: hasMore ? createInventoryCatalogCursor(data[data.length - 1]) : null,
    requestedLimit,
    scannedRecords,
    materializedRecords
  };
};

export const queryInventoryCatalogProductById = async (productId, options = {}) => {
  if (!productId) return null;
  const catalogDb = catalogReadDatabase(options.assertCurrent);
  options.assertCurrent?.();
  const product = await catalogDb.table(STORES.MENU).get(productId);
  options.assertCurrent?.();
  if (!isInventoryCatalogEligible(product, options)) return null;
  if (!options.expiredOnly) return product;

  const expiredProductIds = await resolveExpiredProductIdsForPosMenu(
    [product],
    { db: catalogDb, STORES }
  );
  options.assertCurrent?.();
  return !isOutOfStockForPosMenu(product)
    && (expiredProductIds.has(product.id) || isExpiredForPosMenu(product))
    ? product
    : null;
};

export const queryPosCatalogPage = async (options = {}) => {
  const catalogDb = catalogReadDatabase(options.assertCurrent);
  const pageSize = Number.isInteger(options.pageSize) && options.pageSize > 0
    ? options.pageSize
    : POS_CATALOG_PAGE_SIZE;
  const categoryId = options.categoryId ?? null;
  const outOfStockOnly = Boolean(options.outOfStockOnly);
  const expiredOnly = Boolean(options.expiredOnly);
  const requestedCursor = isValidPosCatalogCursor(options.cursor)
    ? options.cursor
    : null;
  const targetSize = pageSize + 1;
  const eligible = [];
  let scanCursor = requestedCursor;
  let exhausted = false;
  const menuTable = catalogDb.table(STORES.MENU);
  const [catalogCount, indexedCreatedAtCount] = await Promise.all([
    menuTable.count(),
    menuTable.orderBy('createdAt').count()
  ]);
  const hasLegacyCreatedAtRows = catalogCount > indexedCreatedAtCount;

  while (eligible.length < targetSize && !exhausted) {
    let collection = scanCursor
      ? menuTable.where('createdAt').belowOrEqual(scanCursor.sortValue).reverse()
      : menuTable.orderBy('createdAt').reverse();

    collection = collection.filter((product) => {
      if (!isAfterPosCatalogCursor(product, scanCursor)) return false;
      if (!isPosCatalogEligible(product)) return false;
      const productCategoryId = product.categoryId ?? product.category_id ?? null;
      if (categoryId !== null && productCategoryId !== categoryId) return false;
      if (outOfStockOnly) return isOutOfStockForPosMenu(product);
      if (expiredOnly && isOutOfStockForPosMenu(product)) return false;
      if (!expiredOnly && isOutOfStockForPosMenu(product)) return false;
      return true;
    });

    let candidates = await collection.limit(targetSize).toArray();
    const indexedExhausted = candidates.length < targetSize
      || getPosCatalogSortValue(candidates[candidates.length - 1]) === '';
    if (hasLegacyCreatedAtRows && indexedExhausted) {
      const legacyCandidates = await menuTable.orderBy(':id').reverse().filter((product) => (
        !hasIndexedCreatedAt(product)
        && isAfterPosCatalogCursor(product, scanCursor)
        && isPosCatalogEligible(product)
        && (categoryId === null || (product.categoryId ?? product.category_id ?? null) === categoryId)
        && (outOfStockOnly
          ? isOutOfStockForPosMenu(product)
          : (!isOutOfStockForPosMenu(product) && (expiredOnly || !isExpiredForPosMenu(product))))
      )).limit(targetSize).toArray();
      candidates = [...candidates, ...legacyCandidates]
        .sort(comparePosCatalogProducts)
        .slice(0, targetSize);
    }
    if (candidates.length === 0) {
      exhausted = true;
      break;
    }

    if (outOfStockOnly) {
      eligible.push(...candidates.slice(0, targetSize - eligible.length));
    } else {
      const expiredProductIds = await resolveExpiredProductIdsForPosMenu(
        candidates,
        { db: catalogDb, STORES }
      );
      for (const product of candidates) {
        const isExpired = expiredProductIds.has(product.id) || isExpiredForPosMenu(product);
        if (expiredOnly ? isExpired : !isExpired) eligible.push(product);
        if (eligible.length === targetSize) break;
      }
    }

    const lastScanned = candidates[candidates.length - 1];
    scanCursor = createPosCatalogCursor(lastScanned);
    exhausted = candidates.length < targetSize;
  }

  const hasMore = eligible.length > pageSize;
  const data = eligible.slice(0, pageSize).sort(comparePosCatalogProducts);
  options.assertCurrent?.();
  return {
    data,
    hasMore,
    nextCursor: hasMore ? createPosCatalogCursor(data[data.length - 1]) : null,
    requestedLimit: targetSize
  };
};

export const isProductVisibleInPosCatalog = async (product, options = {}) => {
  options.assertCurrent?.();
  if (!isPosCatalogEligible(product)) return false;

  const categoryId = options.categoryId ?? null;
  const productCategoryId = product.categoryId ?? product.category_id ?? null;
  if (categoryId !== null && categoryId !== undefined && productCategoryId !== categoryId) {
    return false;
  }

  const isOutOfStock = isOutOfStockForPosMenu(product);
  if (options.outOfStockOnly) return isOutOfStock;
  if (isOutOfStock) return false;

  const expiredProductIds = await resolveExpiredProductIdsForPosMenu(
    [product],
    { db: catalogReadDatabase(options.assertCurrent), STORES }
  );
  options.assertCurrent?.();
  const isExpired = expiredProductIds.has(product.id) || isExpiredForPosMenu(product);
  if (options.expiredOnly) return isExpired;
  if (isExpired) return false;

  return true;
};

export const queryPosCatalogProductById = async (productId, options = {}) => {
  if (!productId) return null;
  const catalogDb = catalogReadDatabase(options.assertCurrent);
  options.assertCurrent?.();
  const product = await catalogDb.table(STORES.MENU).get(productId);
  options.assertCurrent?.();
  return await isProductVisibleInPosCatalog(product, options) ? product : null;
};

export const checkPosOutOfStockProducts = async () => {
  const products = await db.table(STORES.MENU).toArray();
  return products.some((product) => isPosCatalogEligible(product) && isOutOfStockForPosMenu(product));
};

export const checkPosExpiredProducts = () => (
  checkHasExpiredProductsForPosMenu({ db, STORES })
);
