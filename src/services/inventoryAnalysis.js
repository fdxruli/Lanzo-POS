import {
  getActiveBatchesNeedingExpiryReview,
  getExpiringBatchesInRange,
  loadData,
  STORES
} from './database';
import { daysBetween, extractCalendarDate, parseStrictCalendarDate } from '../utils/dateUtils';
import { addBusinessCalendarDays, getBusinessDateKey, resolveBusinessTimeZone } from '../utils/businessTime';
import { getAvailableStock } from './db/utils';
import {
  getInventoryOperationalState,
  INVENTORY_OPERATIONAL_TYPES
} from './inventoryOperationalAlerts';
import Logger from './Logger';

const MS_PER_DAY = 1000 * 60 * 60 * 24;

const toSafeNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const getUrgencyLevel = (daysRemaining) => {
  if (!Number.isFinite(daysRemaining)) return 'medium';
  if (daysRemaining <= 2) return 'critical';
  if (daysRemaining <= 5) return 'high';
  return 'medium';
};

const getQuantity = (item = {}) => {
  const quantity = Number(item.quantity ?? item.qty ?? item.stockDeducted ?? 0);
  return Number.isFinite(quantity) && quantity > 0 ? quantity : 0;
};

const getRecordDate = (record = {}) => (
  record.timestamp || record.createdAt || record.date || record.fecha || null
);

const isCancelledOrOpenSale = (sale = {}) => {
  const status = String(sale.status || '').toLowerCase();
  const fulfillmentStatus = String(sale.fulfillmentStatus || '').toLowerCase();
  return ['cancelled', 'open'].includes(status) || ['cancelled', 'open'].includes(fulfillmentStatus);
};

const isWithinWindow = (record, cutoffMs) => {
  const time = Date.parse(getRecordDate(record));
  return Number.isFinite(time) && time >= cutoffMs;
};

const addConsumption = (map, productId, quantity) => {
  if (!productId || quantity <= 0) return;
  map.set(productId, (map.get(productId) || 0) + quantity);
};

const buildDemandByProductId = ({
  products = [],
  sales = [],
  wasteLogs = [],
  windowDays = 30,
  now = new Date()
} = {}) => {
  const productById = new Map((products || []).map((product) => [product.id, product]));
  const salesQuantity = new Map();
  const wasteQuantity = new Map();
  const days = Math.max(1, toSafeNumber(windowDays, 30));
  const cutoffMs = now.getTime() - (days * MS_PER_DAY);

  (sales || [])
    .filter((sale) => !isCancelledOrOpenSale(sale) && isWithinWindow(sale, cutoffMs))
    .forEach((sale) => {
      (sale.items || []).forEach((item) => {
        const soldQuantity = getQuantity(item);
        if (soldQuantity <= 0) return;

        const productDefinition = productById.get(item.id);
        const recipe = Array.isArray(productDefinition?.recipe)
          ? productDefinition.recipe
          : (Array.isArray(item.recipe) ? item.recipe : []);

        if (recipe.length > 0) {
          recipe.forEach((component) => {
            const componentId = component.ingredientId || component.productId || component.id;
            addConsumption(
              salesQuantity,
              componentId,
              toSafeNumber(component.quantity, 0) * soldQuantity
            );
          });
          return;
        }

        const batchUsesDifferentProducts = Array.isArray(item.batchesUsed)
          && item.batchesUsed.some((batch) => batch?.ingredientId && batch.ingredientId !== item.id);

        if (batchUsesDifferentProducts) {
          item.batchesUsed.forEach((batch) => {
            addConsumption(salesQuantity, batch.ingredientId, toSafeNumber(batch.quantity, 0));
          });
          return;
        }

        addConsumption(salesQuantity, item.id, soldQuantity);
      });
    });

  (wasteLogs || [])
    .filter((log) => isWithinWindow(log, cutoffMs))
    .forEach((log) => {
      addConsumption(
        wasteQuantity,
        log.productId || log.product_id || log.id,
        toSafeNumber(log.quantity, 0)
      );
    });

  const demand = new Map();
  const ids = new Set([...salesQuantity.keys(), ...wasteQuantity.keys()]);

  ids.forEach((id) => {
    const totalSales = salesQuantity.get(id) || 0;
    const totalWaste = wasteQuantity.get(id) || 0;
    demand.set(id, {
      salesQuantity: totalSales,
      wasteQuantity: totalWaste,
      averageDailySales: totalSales / days,
      averageDailyWaste: totalWaste / days,
      averageDailyDemand: (totalSales + totalWaste) / days
    });
  });

  return demand;
};

const getLeadTimeDays = (product = {}, fallback = 7) => {
  const value = [
    product.supplierLeadTimeDays,
    product.leadTimeDays,
    product.reorderLeadTimeDays,
    product.supplier?.leadTimeDays,
    fallback
  ].find((candidate) => toSafeNumber(candidate, NaN) > 0);

  return toSafeNumber(value, fallback);
};

const getSafetyStockDays = (product = {}, fallback = 3) => {
  const value = [
    product.safetyStockDays,
    product.coverageSafetyDays,
    fallback
  ].find((candidate) => toSafeNumber(candidate, NaN) >= 0);

  return toSafeNumber(value, fallback);
};

const getExpiringStockBeforeLeadTime = (productBatches = [], leadTimeDays = 0, now = new Date()) => {
  const leadTimeMs = now.getTime() + (Math.max(0, leadTimeDays) * MS_PER_DAY);

  return productBatches.reduce((sum, batch) => {
    const expiryMs = Date.parse(batch.alertTargetDate || batch.expiryDate);
    if (!Number.isFinite(expiryMs) || expiryMs > leadTimeMs) return sum;
    return sum + toSafeNumber(getAvailableStock(batch), 0);
  }, 0);
};

const resolvePurchaseUnit = (product = {}) => {
  if (product?.bulkData?.purchase?.unit) return product.bulkData.purchase.unit;
  if (product?.purchaseUnit) return product.purchaseUnit;
  if (product?.saleType === 'bulk') return product?.unit || 'kg';
  return product?.unit || 'pza';
};

// Actualiza la firma para recibir el nuevo parámetro 'batches'
export const buildLowStockProductsReport = (products = [], batches = [], options = {}) => {
  if (!Array.isArray(batches)) {
    options = batches || {};
    batches = [];
  }

  const {
    limit,
    sales = [],
    wasteLogs = [],
    windowDays = 30,
    now = new Date(),
    defaultLeadTimeDays = 7,
    defaultSafetyStockDays = 3
  } = options;

  const demandByProductId = buildDemandByProductId({
    products,
    sales,
    wasteLogs,
    windowDays,
    now
  });

  // Indexar lotes por ID de producto
  const batchesByProductId = (batches || []).reduce((acc, batch) => {
    if (!acc[batch.productId]) acc[batch.productId] = [];
    acc[batch.productId].push(batch);
    return acc;
  }, {});

  const report = (products || [])
    .filter((product) => {
      const operationalType = getInventoryOperationalState({ product, now }).stock.type;
      return (
        operationalType === INVENTORY_OPERATIONAL_TYPES.LOW_STOCK
        || operationalType === INVENTORY_OPERATIONAL_TYPES.OUT_OF_STOCK
      );
    })
    .map((product) => {
      const operationalStock = getInventoryOperationalState({ product, now }).stock;
      const currentStock = toSafeNumber(operationalStock.availableStock);
      const physicalStock = toSafeNumber(operationalStock.physicalStock);
      const minStock = toSafeNumber(operationalStock.minStock);
      const configuredMax = toSafeNumber(product?.maxStock);
      const demand = demandByProductId.get(product.id) || {
        salesQuantity: 0,
        wasteQuantity: 0,
        averageDailySales: 0,
        averageDailyWaste: 0,
        averageDailyDemand: 0
      };
      const leadTimeDays = getLeadTimeDays(product, defaultLeadTimeDays);
      const safetyStockDays = getSafetyStockDays(product, defaultSafetyStockDays);
      const productBatches = batchesByProductId[product.id] || [];
      const expiringStockBeforeLeadTime = getExpiringStockBeforeLeadTime(productBatches, leadTimeDays, now);
      const stockAvailableAfterLeadTime = Math.max(0, currentStock - expiringStockBeforeLeadTime);
      const velocityTarget = Math.ceil(
        minStock + (demand.averageDailyDemand * (leadTimeDays + safetyStockDays))
      );
      const fallbackTarget = minStock * 2;
      const targetStock = configuredMax > minStock
        ? configuredMax
        : Math.max(fallbackTarget, velocityTarget);
      const rawDeficit = Math.max(0, targetStock - stockAvailableAfterLeadTime);
      const deficit = Math.ceil(rawDeficit);
      const urgency = minStock > 0 ? currentStock / minStock : (currentStock <= 0 ? 0 : 1);
      const coverageDays = demand.averageDailyDemand > 0
        ? currentStock / demand.averageDailyDemand
        : null;

      // RESOLUCIÓN DE PROVEEDOR
      let resolvedSupplier = product?.lastSupplier || product?.supplier;

      // Si no hay proveedor directo y el producto usa lotes, lo buscamos en su historial
      if (!resolvedSupplier && productBatches.length > 0) {

        // Ordenamos para priorizar el lote más reciente que tenga la propiedad 'supplier'
        const latestBatchWithSupplier = [...productBatches]
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .find(b => b.supplier && b.supplier.trim() !== '');

        if (latestBatchWithSupplier) {
          resolvedSupplier = latestBatchWithSupplier.supplier;
        }
      }

      return {
        ...product,
        id: product?.id,
        name: product?.name,
        productName: product?.name,
        stock: physicalStock,
        currentStock,
        availableStock: currentStock,
        physicalStock,
        minStock,
        operationalType: operationalStock.type,
        operationalSeverity: operationalStock.severity,
        maxStock: configuredMax > 0 ? configuredMax : targetStock,
        targetStock,
        deficit,
        suggestedOrder: deficit,
        supplierName: resolvedSupplier || 'Sin Proveedor Asignado', // Uso de la variable resuelta
        unit: resolvePurchaseUnit(product),
        urgency,
        averageDailySales: demand.averageDailySales,
        averageDailyWaste: demand.averageDailyWaste,
        averageDailyDemand: demand.averageDailyDemand,
        salesQuantity: demand.salesQuantity,
        wasteQuantity: demand.wasteQuantity,
        coverageDays,
        leadTimeDays,
        safetyStockDays,
        expiringStockBeforeLeadTime,
        stockAvailableAfterLeadTime
      };
    })
    .sort((a, b) => {
      if (a.coverageDays !== null && b.coverageDays !== null && a.coverageDays !== b.coverageDays) {
        return a.coverageDays - b.coverageDays;
      }

      if (a.coverageDays !== null && b.coverageDays === null) return -1;
      if (a.coverageDays === null && b.coverageDays !== null) return 1;

      if (a.urgency !== b.urgency) {
        return a.urgency - b.urgency;
      }
      return b.deficit - a.deficit;
    });

  if (Number.isFinite(limit) && limit > 0) {
    return report.slice(0, limit);
  }

  return report;
};

export const buildExpiringProductsReport = ({
  products = [],
  riskBatches = [],
  daysThreshold = 30,
  now = new Date(),
  businessTimeZone = null
} = {}) => {
  const productsById = new Map((products || []).map((product) => [product.id, product]));
  const timeZone = resolveBusinessTimeZone(businessTimeZone);
  const todayDateKey = getBusinessDateKey(now, timeZone);
  const todayIso = todayDateKey ? parseStrictCalendarDate(todayDateKey) : null;

  // SSOT: El barrido de caducidades opera EXCLUSIVAMENTE sobre la colección de batches.
  // La propiedad product.shelfLife fue eliminada en la migración v15.
  return (riskBatches || [])
    .filter((batch) => {
      const product = productsById.get(batch?.productId);
      const missingLegalExpiry = (product?.expirationMode || product?.expiration_mode) === 'STRICT'
        && !batch?.expiryDate && !batch?.expiry_date;
      const expiryDate = batch?.expiryDate || batch?.expiry_date || null;
      const targetDate = batch?.alertTargetDate || batch?.alert_target_date || expiryDate;
      const invalidDate = (expiryDate && !extractCalendarDate(expiryDate))
        || (targetDate && !extractCalendarDate(targetDate));
      const daysRemaining = targetDate && todayIso
        ? daysBetween(todayIso, targetDate) : null;
      return Boolean(missingLegalExpiry || invalidDate
        || (Number.isFinite(daysRemaining) && daysRemaining <= Number(daysThreshold)));
    })
    .map((batch) => {
      const product = productsById.get(batch.productId);
      const expiryDate = batch.expiryDate || batch.expiry_date || null;
      const alertTargetDate = batch.alertTargetDate || batch.alert_target_date || expiryDate;
      const missingLegalExpiry = (product?.expirationMode || product?.expiration_mode) === 'STRICT' && !expiryDate;
      const invalidDate = !missingLegalExpiry && Boolean(
        (expiryDate && !extractCalendarDate(expiryDate))
        || (alertTargetDate && !extractCalendarDate(alertTargetDate))
      );
      const daysRemaining = missingLegalExpiry || invalidDate || !alertTargetDate
        ? null
        : daysBetween(todayIso, alertTargetDate);
      const productName = product
        ? product.name
        : `Producto Eliminado (${batch.sku || '?'})`;

      return {
        id: `batch:${batch.id}`,
        alertId: `batch:${batch.id}`,
        batchId: batch.id,
        productId: batch.productId,
        productName,
        name: productName,
        stock: toSafeNumber(batch.stock),
        currentStock: toSafeNumber(batch.stock),
        expiryDate,
        alertTargetDate,
        alertType: batch.alertType || 'CADUCIDAD_LEGAL',
        expiryStatus: missingLegalExpiry ? 'missing' : (invalidDate ? 'invalid' : undefined),
        operationalCategory: missingLegalExpiry ? 'fecha_pendiente'
          : (invalidDate ? 'fecha_invalida' : undefined),
        expirationMode: product?.expirationMode || 'NONE',
        serverVersion: batch.serverVersion || batch.server_version || null,
        daysRemaining,
        daysLeft: daysRemaining,
        batchSku: batch.sku || 'Lote',
        location: batch.location || (product?.location || ''),
        type: 'Lote',
        urgencyLevel: getUrgencyLevel(daysRemaining)
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      if (a.daysRemaining === null) return b.daysRemaining === null ? 0 : 1;
      if (b.daysRemaining === null) return -1;
      return a.daysRemaining - b.daysRemaining;
    });
};

export const getLowStockProductsReport = async (options = {}) => {
  try {
    // The bot displays operational stock only, not purchasing/demand forecasts.
    // Avoid loading all sales, waste and batches for that small read-only result.
    if (options.operationalOnly) {
      const products = await loadData(STORES.MENU);
      if (!Array.isArray(products) || typeof options.compute !== 'function') throw new Error('INVENTORY_READ_INCOMPLETE');
      return await options.compute(products);
    }
    // Corrección: Cargar tanto el MENU como los lotes en paralelo.
    const [products, batches, sales, wasteLogs] = await Promise.all([
      loadData(STORES.MENU),
      loadData(STORES.PRODUCT_BATCHES),
      loadData(STORES.SALES),
      loadData(STORES.WASTE)
    ]);
    if (options.throwOnError && [products, batches, sales, wasteLogs].some(rows => !Array.isArray(rows))) throw new Error('INVENTORY_READ_INCOMPLETE');
    // Pasamos los lotes a la función constructora
    return buildLowStockProductsReport(products || [], batches || [], {
      ...options,
      sales: sales || [],
      wasteLogs: wasteLogs || []
    });
  } catch (error) {
    Logger.error('Error calculando reporte de stock bajo:', error);
    if (options.throwOnError) throw error;
    return [];
  }
};

export const getExpiringProductsReport = async ({
  daysThreshold = 30,
  throwOnError = false,
  businessTimeZone = null
} = {}) => {
  try {
    const timeZone = resolveBusinessTimeZone(businessTimeZone);
    const now = new Date();
    const todayDateKey = getBusinessDateKey(now, timeZone);
    if (!todayDateKey) throw new Error('BUSINESS_DATE_INVALID');
    const thresholdDate = addBusinessCalendarDays(now, Number(daysThreshold || 0), timeZone);
    const thresholdDateKey = getBusinessDateKey(thresholdDate, timeZone);
    const thresholdIso = thresholdDateKey ? parseStrictCalendarDate(thresholdDateKey) : null;
    if (!thresholdIso) throw new Error('EXPIRATION_THRESHOLD_INVALID');

    const [riskBatches, missingDateBatches, allProducts] = await Promise.all([
      getExpiringBatchesInRange(thresholdIso),
      getActiveBatchesNeedingExpiryReview(),
      loadData(STORES.MENU)
    ]);

    if (!Array.isArray(riskBatches) || !Array.isArray(missingDateBatches) || !Array.isArray(allProducts)) {
      throw new Error('INVENTORY_READ_INCOMPLETE');
    }
    const byId = new Map([...riskBatches, ...missingDateBatches].map((batch) => [batch.id, batch]));
    return buildExpiringProductsReport({
      products: allProducts,
      riskBatches: [...byId.values()],
      daysThreshold,
      now,
      businessTimeZone: timeZone
    });
  } catch (error) {
    Logger.error('Error calculando reporte de caducidad:', error);
    if (throwOnError) throw error;
    return [];
  }
};
