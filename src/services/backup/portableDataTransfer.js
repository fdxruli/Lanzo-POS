import { BACKUP_DATA_CATEGORIES, BACKUP_TABLE_NAMES } from './backupScope';
import { laboratoryCsvRow, productWithLaboratoryCsv, planLaboratoryImports, applyImportedLaboratory } from './laboratoryPortability';
import { laboratoryRepository } from '../pharmacy/laboratoryRepository';
import { db } from '../db/dexie';
import { STORES, productsRepository } from '../db';
import { generalRepository } from '../db/general';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { salesCloudRepository } from '../salesCloud/salesCloudRepository';
import { validateSaleRecoveryPage } from '../salesCloud/salesCloudRecoveryRead';
import { requireCloudSnapshotContract } from '../sync/cloudSyncProtocolV2';
import {
  getLicenseKeyFromDetails,
  isCloudPosSyncEnabled,
  isCloudSalesBaseSyncEnabled
} from '../sync/syncConstants';
import { useAppStore } from '../../store/useAppStore';
import {
  captureActiveTenantWorkerContext,
  isActiveTenantWorkerContext
} from '../tenant/tenantWorkerContext';

export const PORTABLE_DATA_FORMAT = 'lanzo-portable-data';
export const PORTABLE_DATA_VERSION = 1;
export const PORTABLE_TRANSFER_TABLES = Object.freeze([
  'categories',
  'menu',
  'customers',
  'images',
  'ingredients'
]);
// Keep the original required v1 table set for legacy packages; F02 adds an optional master table.
const TRANSFER_TABLES_F02 = Object.freeze([...PORTABLE_TRANSFER_TABLES, 'laboratories']);

const EXCLUDED_FIELDS = new Set([
  'accesstoken', 'refreshtoken', 'authorization', 'password', 'passwordhash',
  'licensekey', 'licensetoken', 'deviceid', 'devicefingerprint',
  'licenseid', 'staffuserid', 'actorid', 'actorkey', 'actorname', 'devicerole', 'localpayload',
  'openedbydeviceid', 'localstationkey', 'sessiontoken', 'privatekey',
  'backupkey', 'backupverifier', 'idempotencykey', 'tenantidentity',
  'databasename', 'cashstationdeviceid', 'apikey', 'credential', 'secret',
  'token', 'salt', 'verifier', 'cashstationkey', 'syncauthorization'
]);

const omitField = (key) => {
  const normalized = String(key).replace(/[_-]/g, '').toLowerCase();
  return EXCLUDED_FIELDS.has(normalized)
    || normalized.endsWith('token')
    || normalized.endsWith('apikey')
    || normalized.endsWith('password');
};
const normalizeName = (value) => String(value || '').trim().toLocaleLowerCase();
// Free's local category uniqueness check removes whitespace. Use that stricter
// comparison only for portable category matching so PRO names that Free cannot
// distinguish are blocked as ambiguous instead of being linked arbitrarily.
const normalizeCategoryName = (value) => String(value || '').replace(/\s+/g, '').toLowerCase();
const normalizeBarcode = (value) => String(value || '').trim().toUpperCase();
const DEFAULT_PORTABLE_CATEGORY_COLOR = '#cccccc';
const PORTABLE_CATEGORY_COLOR_PATTERN = /^#[\da-f]{6}$/i;
const CLOUD_SALES_SNAPSHOT_PAGE_LIMIT = 500;
const csvDate = () => new Date().toISOString().slice(0, 10);
const hasStructuredPharmacyComposition = (product) => {
  const composition = product?.metadata?.pharmacy?.composition ?? product?.pharmacy?.composition;
  return composition !== undefined && composition !== null;
};

const preservePortableSaleSnapshots = (sale) => {
  if (!Array.isArray(sale?.items)) return sale;
  return {
    ...sale,
    items: sale.items.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const projected = { ...item };
      const aliases = [
        ['laboratoryIdSnapshot', 'laboratory_id_snapshot'],
        ['laboratoryNameSnapshot', 'laboratory_name_snapshot'],
        ['laboratorySnapshotSource', 'laboratory_snapshot_source']
      ];
      for (const [portableField, storedField] of aliases) {
        if (!Object.hasOwn(projected, portableField) && Object.hasOwn(item, storedField)) {
          projected[portableField] = item[storedField];
        }
      }
      return projected;
    })
  };
};

const assertCurrentContext = (context) => {
  if (!isActiveTenantWorkerContext(context)) throw new Error('DATA_TRANSFER_CONTEXT_CHANGED');
};

const tagImportOutcome = (error, importOutcome) => {
  const result = error instanceof Error ? error : new Error(String(error));
  try {
    Object.defineProperty(result, 'importOutcome', { value: importOutcome, configurable: true });
    return result;
  } catch {
    const wrapped = new Error(result.message, { cause: result });
    wrapped.name = result.name;
    wrapped.code = result.code;
    wrapped.details = result.details;
    wrapped.importOutcome = importOutcome;
    return wrapped;
  }
};

const getContext = () => {
  try {
    return captureActiveTenantWorkerContext();
  } catch {
    throw new Error('DATA_TRANSFER_TENANT_REQUIRED');
  }
};

const encodeBase64 = (bytes) => {
  let binary = '';
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary);
};

const decodeBase64 = (value) => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

async function serializePortableValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return {
      __lanzoBinary: true,
      type: value.type || 'application/octet-stream',
      data: encodeBase64(new Uint8Array(await value.arrayBuffer()))
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return Promise.all(value.map((item) => serializePortableValue(item, seen)));
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (omitField(key)) continue;
    result[key] = await serializePortableValue(item, seen);
  }
  seen.delete(value);
  return result;
}

const portableTransferRow = (tableName, source) => {
  const fieldsByTable = {
    categories: ['id', 'name', 'color', 'isActive', 'sortOrder', 'description'],
    menu: [
      'id', 'name', 'barcode', 'sku', 'description', 'categoryId', 'price', 'saleType',
      'productType', 'minStock', 'maxStock', 'isActive', 'trackStock', 'batchManagement',
      'recipe', 'modifiers', 'wholesaleTiers', 'prescriptionType', 'activeSubstance',
      'laboratory', 'laboratoryId', 'sustancia', 'laboratorio', 'requiresPrescription', 'presentation', 'pharmacy',
      'expirationMode', 'shelfLifeValue', 'shelfLifeUnit', 'bulkData', 'conversionFactor',
      'unit', 'unitOfMeasure', 'brand', 'marca', 'talla', 'color', 'genero', 'modelo',
      'preparationTime', 'prepTime', 'alergenos', 'allergens', 'attributes', 'image'
    ],
    laboratories: ['id', 'name', 'nameKey', 'isActive'],
    customers: ['id', 'name', 'phone', 'address', 'isActive'],
    images: ['id', 'blob', 'type'],
    ingredients: ['id', 'name', 'description', 'unit', 'unitOfMeasure', 'productType', 'saleType', 'isActive']
  };
  const fields = fieldsByTable[tableName] || [];
  return Object.fromEntries(fields
    .filter((field) => Object.prototype.hasOwnProperty.call(source || {}, field) && !omitField(field))
    .map((field) => [field, source[field]]));
};

const downloadBlob = (blob, fileName) => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
};

const assertValidTableSelection = (tableNames) => {
  const selected = [...new Set(tableNames || BACKUP_TABLE_NAMES)];
  if (selected.length === 0 || selected.some((name) => !BACKUP_TABLE_NAMES.includes(name))) {
    throw new Error('DATA_TRANSFER_TABLE_NOT_SUPPORTED');
  }
  return BACKUP_TABLE_NAMES.filter((name) => selected.includes(name));
};

const buildTransferCatalogVariants = (batches = []) => {
  const grouped = new Map();
  for (const batch of batches) {
    const talla = String(batch?.attributes?.talla || '').trim();
    const color = String(batch?.attributes?.color || '').trim();
    if (!batch?.productId || (!talla && !color)) continue;
    const variant = {
      talla,
      color,
      sku: String(batch.sku || '').trim(),
      price: Number.isFinite(Number(batch.price)) && Number(batch.price) >= 0 ? Number(batch.price) : 0
    };
    const key = `${talla}\n${color}\n${variant.sku}`;
    if (!grouped.has(batch.productId)) grouped.set(batch.productId, new Map());
    if (!grouped.get(batch.productId).has(key)) grouped.get(batch.productId).set(key, variant);
  }
  return Object.fromEntries([...grouped].map(([productId, variants]) => [productId, [...variants.values()]]));
};

const getCloudSalesVisibility = (actor = {}) => {
  const permissions = Array.isArray(actor.permissions) ? actor.permissions : [];
  return actor.actorType === 'admin'
    || permissions.includes('*')
    || permissions.includes('reports')
    ? 'authorized'
    : 'actor';
};

const assertUniqueCloudRows = (rows, seenIds, code) => {
  for (const row of rows) {
    const id = String(row?.id ?? '').trim();
    if (!id || seenIds.has(id)) throw new Error(code);
    seenIds.add(id);
  }
};

const readAuthorizedCloudSalesSnapshot = async ({
  licenseKey,
  actorHandle,
  visibility,
  repository = salesCloudRepository,
  assertCurrent = () => {}
}) => {
  const protocol = requireCloudSnapshotContract(await repository.negotiateSnapshotProtocol({
    licenseKey,
    actorHandle,
    force: true
  }));
  actorHandle.assertCurrent('pos');
  assertCurrent();

  const sales = [];
  const items = [];
  const payments = [];
  const saleIds = new Set();
  const itemIds = new Set();
  const paymentIds = new Set();
  let snapshotReferenceChangeSeq = null;
  let pageCursor = null;
  let pages = 0;

  while (true) {
    actorHandle.assertCurrent('pos');
    assertCurrent();
    const page = await repository.pullSalesSnapshot({
      licenseKey,
      limit: CLOUD_SALES_SNAPSHOT_PAGE_LIMIT,
      dateFrom: null,
      dateTo: null,
      snapshotProtocol: protocol,
      snapshotReferenceChangeSeq,
      pageCursor,
      actorHandle,
      force: true
    });
    actorHandle.assertCurrent('pos');
    assertCurrent();

    const validated = validateSaleRecoveryPage(page, {
      limit: CLOUD_SALES_SNAPSHOT_PAGE_LIMIT,
      dateFrom: null,
      reference: snapshotReferenceChangeSeq,
      cursor: pageCursor,
      visibility
    });
    if (snapshotReferenceChangeSeq === null) {
      snapshotReferenceChangeSeq = validated.reference;
    }
    assertUniqueCloudRows(page.sales, saleIds, 'CLOUD_SALE_SNAPSHOT_IDENTITY_INVALID');
    assertUniqueCloudRows(page.items, itemIds, 'CLOUD_SALE_SNAPSHOT_LINE_IDENTITY_INVALID');
    assertUniqueCloudRows(page.payments, paymentIds, 'CLOUD_SALE_SNAPSHOT_PAYMENT_IDENTITY_INVALID');
    sales.push(...page.sales);
    items.push(...page.items);
    payments.push(...page.payments);
    pages += 1;

    if (validated.complete) break;
    pageCursor = validated.cursor;
  }

  actorHandle.assertCurrent('pos');
  assertCurrent();
  return { sales, items, payments, pages, snapshotReferenceChangeSeq, visibility };
};

const getSaleIdentityAliases = (sale = {}) => Array.from(new Set([
  sale.id,
  sale.cloudSaleId,
  sale.cloud_sale_id,
  sale.localSaleId,
  sale.local_sale_id,
  sale.metadata?.cloudSaleId,
  sale.metadata?.cloud_sale_id,
  sale.metadata?.localSaleId,
  sale.metadata?.local_sale_id
].map((value) => String(value ?? '').trim()).filter(Boolean)));

const matchesActorOwnedSale = (sale = {}, actor = {}, actorHandle = {}) => {
  const actorKey = String(actor.actorKey || actorHandle.actorKey || '').trim();
  const actorId = String(actor.actorId || actorHandle.actorId || '').trim();
  const deviceRef = String(actor.deviceRef || actorHandle.deviceRef || '').trim();
  const ownerKeys = [
    sale.originActorKey,
    sale.origin_actor_key,
    sale.cashOriginActorKey,
    sale.cash_origin_actor_key,
    sale.actorKey,
    sale.actor_key,
    sale.metadata?.originActorKey,
    sale.metadata?.origin_actor_key,
    sale.metadata?.cashOriginActorKey,
    sale.metadata?.cash_origin_actor_key
  ].map((value) => String(value ?? '').trim()).filter(Boolean);
  const staffIds = [
    sale.staffUserId,
    sale.staff_user_id,
    sale.createdByStaffUserId,
    sale.created_by_staff_user_id
  ].map((value) => String(value ?? '').trim()).filter(Boolean);
  const deviceIds = [
    sale.deviceId,
    sale.device_id,
    sale.createdByDeviceId,
    sale.created_by_device_id,
    sale.metadata?.deviceId,
    sale.metadata?.device_id
  ].map((value) => String(value ?? '').trim()).filter(Boolean);
  return (actorKey && ownerKeys.includes(actorKey))
    || (actorId && staffIds.includes(actorId))
    || (deviceRef && deviceIds.includes(deviceRef));
};

const mergeAuthorizedCloudSales = ({
  localSales = [],
  localDeletedSales = [],
  cloudSnapshot,
  actor = {},
  actorHandle = {},
  includeDeletedSales = false
}) => {
  const itemsBySaleId = new Map();
  const paymentsBySaleId = new Map();
  for (const item of cloudSnapshot.items) {
    const saleId = String(item.sale_id ?? item.saleId ?? '').trim();
    if (!itemsBySaleId.has(saleId)) itemsBySaleId.set(saleId, []);
    itemsBySaleId.get(saleId).push(item);
  }
  for (const payment of cloudSnapshot.payments) {
    const saleId = String(payment.sale_id ?? payment.saleId ?? '').trim();
    if (!paymentsBySaleId.has(saleId)) paymentsBySaleId.set(saleId, []);
    paymentsBySaleId.get(saleId).push(payment);
  }

  const cloudSales = cloudSnapshot.sales.map((sale) => ({
    ...sale,
    items: itemsBySaleId.get(String(sale.id)) || [],
    payments: paymentsBySaleId.get(String(sale.id)) || []
  }));
  const cloudDeletedSales = includeDeletedSales
    ? cloudSales.filter((sale) => sale.deleted_at ?? sale.deletedAt)
    : [];
  const activeCloudSales = cloudSales.filter((sale) => !(sale.deleted_at ?? sale.deletedAt));

  const cloudByAlias = new Map();
  for (const sale of cloudSales) {
    for (const alias of getSaleIdentityAliases(sale)) {
      const prior = cloudByAlias.get(alias);
      if (prior && prior.id !== sale.id) {
        throw new Error('CLOUD_SALE_SNAPSHOT_IDENTITY_CONFLICT');
      }
      cloudByAlias.set(alias, sale);
    }
  }

  const included = [];
  const addedCloudIds = new Set();
  const localAliasOwners = new Map();
  let deduplicatedLocalSales = 0;
  let deduplicatedDeletedArchives = 0;
  let excludedLocalSales = 0;
  let localOnlySales = 0;

  for (const localSale of localSales) {
    const aliases = getSaleIdentityAliases(localSale);
    if (aliases.length === 0) {
      excludedLocalSales += 1;
      continue;
    }
    const matchingCloud = new Set(aliases.map((alias) => cloudByAlias.get(alias)).filter(Boolean));
    if (matchingCloud.size > 1) throw new Error('CLOUD_SALE_SNAPSHOT_IDENTITY_CONFLICT');
    const cloudSale = [...matchingCloud][0];
    if (cloudSale) {
      if (!addedCloudIds.has(cloudSale.id)) {
        if (!(cloudSale.deleted_at ?? cloudSale.deletedAt)) included.push(cloudSale);
        addedCloudIds.add(cloudSale.id);
      }
      deduplicatedLocalSales += 1;
      continue;
    }

    const collision = aliases.some((alias) => localAliasOwners.has(alias));
    if (collision) throw new Error('CLOUD_SALE_LOCAL_IDENTITY_CONFLICT');
    aliases.forEach((alias) => localAliasOwners.set(alias, localSale.id));
    const canExportAllLocalSales = actor.actorType === 'admin'
      || (Array.isArray(actor.permissions) && actor.permissions.includes('*'));
    if (!canExportAllLocalSales && !matchesActorOwnedSale(localSale, actor, actorHandle)) {
      excludedLocalSales += 1;
      continue;
    }
    included.push(localSale);
    localOnlySales += 1;
  }

  activeCloudSales.forEach((sale) => {
    if (!addedCloudIds.has(sale.id)) included.push(sale);
  });

  const retainedDeletedSales = localDeletedSales.filter((localSale) => {
    const aliases = getSaleIdentityAliases(localSale);
    const matchingCloud = new Set(aliases.map((alias) => cloudByAlias.get(alias)).filter(Boolean));
    if (matchingCloud.size > 1) throw new Error('CLOUD_SALE_LOCAL_IDENTITY_CONFLICT');
    const cloudSale = [...matchingCloud][0];
    const localIsCancelled = String(localSale?.status || '').toLowerCase() === 'cancelled';
    const cloudIsCancelled = String(cloudSale?.status || '').toLowerCase() === 'cancelled';
    const localIsDeleted = Boolean(localSale?.deleted_at ?? localSale?.deletedAt)
      || String(localSale?.status || '').toLowerCase() === 'deleted';
    const cloudIsDeleted = Boolean(cloudSale?.deleted_at ?? cloudSale?.deletedAt);
    if (cloudSale && ((localIsCancelled && cloudIsCancelled) || (localIsDeleted && cloudIsDeleted))) {
      deduplicatedDeletedArchives += 1;
      return false;
    }
    return true;
  });
  const deletedSales = [...cloudDeletedSales, ...retainedDeletedSales];

  return {
    sales: included,
    deletedSales,
    coverage: {
      status: excludedLocalSales > 0 ? 'partial' : 'complete',
      complete: excludedLocalSales === 0,
      source: 'authorized-cloud-snapshot-and-local',
      visibility: cloudSnapshot.visibility,
      snapshotReferenceChangeSeq: cloudSnapshot.snapshotReferenceChangeSeq,
      pages: cloudSnapshot.pages,
      cloudSales: activeCloudSales.length,
      cloudDeletedSales: cloudDeletedSales.length,
      deduplicatedDeletedArchives,
      localRows: localSales.length,
      localOnlySales,
      deduplicatedLocalSales,
      excludedLocalSales
    }
  };
};

const createCloudSalesExportFailure = (cause) => {
  const error = new Error('No se pudo confirmar la cobertura completa de ventas Cloud. No se descargó el archivo.');
  error.code = 'DATA_TRANSFER_CLOUD_SALES_RECOVERY_FAILED';
  error.coverage = { status: 'error', complete: false };
  error.cause = cause;
  return error;
};

export async function createPortableDataBundle({
  tableNames = BACKUP_TABLE_NAMES,
  transferOnly = false,
  assertAuthorized = () => {}
} = {}) {
  const context = getContext();
  assertAuthorized();
  const requestedTableNames = assertValidTableSelection(tableNames);
  const selectedTableNames = transferOnly
    ? [...new Set([...TRANSFER_TABLES_F02, 'product_batches'])]
    : requestedTableNames;
  const packageTableNames = transferOnly
    ? TRANSFER_TABLES_F02
    : selectedTableNames;
  await db.open();
  assertCurrentContext(context);
  const includesProducts = selectedTableNames.some((name) => ['menu', 'deleted_menu'].includes(name));
  const tablesToRead = includesProducts && !selectedTableNames.includes('laboratories')
    ? [...selectedTableNames, 'laboratories']
    : selectedTableNames;
  const recordsByTable = await db.transaction('r', tablesToRead.map((name) => db.table(name)), async () => {
    const values = {};
    for (const tableName of selectedTableNames) {
      values[tableName] = tableName === 'laboratories'
        ? await laboratoryRepository.list({ includeArchived: true })
        : await db.table(tableName).toArray();
    }
    if (includesProducts && !selectedTableNames.includes('laboratories')) {
      values.laboratories = await laboratoryRepository.list({ includeArchived: true });
    }
    return values;
  });
  let salesCoverage = { status: 'not_selected', complete: true };
  if (!transferOnly && selectedTableNames.includes('sales')) {
    const initialState = useAppStore.getState() || {};
    const licenseDetails = initialState.licenseDetails || {};
    const licenseKey = getLicenseKeyFromDetails(licenseDetails);
    if (isCloudSalesBaseSyncEnabled(licenseDetails)) {
      let actorHandle;
      try {
        actorHandle = actorRuntimeController.capture('pos');
        const actor = actorRuntimeController.getState() || {};
        const visibility = getCloudSalesVisibility(actor);
        const assertCloudContext = () => {
          assertAuthorized();
          assertCurrentContext(context);
          const currentState = useAppStore.getState() || {};
          if (getLicenseKeyFromDetails(currentState.licenseDetails || {}) !== licenseKey) {
            throw new Error('DATA_TRANSFER_CONTEXT_CHANGED');
          }
          actorHandle.assertCurrent('pos');
        };
        assertCloudContext();
        const cloudSnapshot = await readAuthorizedCloudSalesSnapshot({
          licenseKey,
          actorHandle,
          visibility,
          assertCurrent: assertCloudContext
        });
        const merged = mergeAuthorizedCloudSales({
          localSales: recordsByTable.sales || [],
          localDeletedSales: selectedTableNames.includes('deleted_sales')
            ? (recordsByTable.deleted_sales || [])
            : [],
          cloudSnapshot,
          actor,
          actorHandle,
          includeDeletedSales: selectedTableNames.includes('deleted_sales')
        });
        recordsByTable.sales = merged.sales;
        if (selectedTableNames.includes('deleted_sales')) {
          recordsByTable.deleted_sales = merged.deletedSales;
        }
        salesCoverage = merged.coverage;
      } catch (error) {
        throw createCloudSalesExportFailure(error);
      }
    } else if (isCloudPosSyncEnabled(licenseDetails)) {
      salesCoverage = {
        status: 'partial',
        complete: false,
        source: 'local',
        reason: 'cloud_sales_read_not_authorized',
        localRows: (recordsByTable.sales || []).length
      };
    } else {
      salesCoverage = {
        status: 'complete',
        complete: true,
        source: 'local',
        localRows: (recordsByTable.sales || []).length
      };
    }
  }
  if (transferOnly && (recordsByTable.menu || []).some(hasStructuredPharmacyComposition)) {
    throw new Error('DATA_TRANSFER_PHARMACY_COMPOSITION_REMAP_REQUIRED');
  }
  assertAuthorized();
  assertCurrentContext(context);

  const portableTables = {};
  for (const tableName of packageTableNames) {
    const rows = tableName === 'sequences'
      ? recordsByTable[tableName].filter((row) => row?.id === 'sale_folio')
      : recordsByTable[tableName];
    const rowsWithLaboratories = ['menu', 'deleted_menu'].includes(tableName)
      ? rows.map((row) => productWithLaboratoryCsv(row, recordsByTable.laboratories))
      : rows;
    const portableRows = ['sales', 'deleted_sales'].includes(tableName)
      ? rowsWithLaboratories.map(preservePortableSaleSnapshots)
      : rowsWithLaboratories;
    const projectedRows = transferOnly
      ? portableRows.map((row) => portableTransferRow(tableName, row))
      : portableRows;
    portableTables[tableName] = await serializePortableValue(projectedRows);
  }
  assertAuthorized();
  assertCurrentContext(context);
  const tableCounts = Object.fromEntries(packageTableNames.map((tableName) => [
    tableName,
    portableTables[tableName].length
  ]));
  const coverageStatus = salesCoverage.status === 'partial' ? 'partial' : 'complete';
  const bundle = {
    format: PORTABLE_DATA_FORMAT,
    version: PORTABLE_DATA_VERSION,
    createdAt: new Date().toISOString(),
    schemaVersion: db.verno,
    dataKind: transferOnly ? 'catalog-transfer' : 'business-data-export',
    datasetId: crypto.randomUUID(),
    tableCounts,
    coverage: {
      status: coverageStatus,
      complete: coverageStatus === 'complete',
      sales: salesCoverage
    },
    categories: BACKUP_DATA_CATEGORIES,
    transfer: {
      datasetId: '',
      tables: transferOnly
        ? [...TRANSFER_TABLES_F02]
        : selectedTableNames.filter((name) => TRANSFER_TABLES_F02.includes(name)),
      catalogVariants: buildTransferCatalogVariants(recordsByTable.product_batches),
      rules: {
        inventory: 'Excluded from catalog transfer; new businesses start with zero stock.',
        financialHistory: 'Sales, credit history, payments, cash sessions, and movements are never imported by catalog transfer.'
      }
    },
    data: { tables: portableTables }
  };
  bundle.transfer.datasetId = bundle.datasetId;
  return bundle;
}

export async function downloadPortableDataPackage(options = {}) {
  const bundle = await createPortableDataBundle(options);
  const blob = new Blob([JSON.stringify(bundle)], { type: 'application/json;charset=utf-8' });
  const fileName = `lanzo_portabilidad_${csvDate()}.lanzo.json`;
  options.assertAuthorized?.();
  downloadBlob(blob, fileName);
  return { fileName, size: blob.size, tableCounts: bundle.tableCounts, coverage: bundle.coverage };
}

export const formulaSafeCell = (value) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  let text = typeof value === 'object'
    ? JSON.stringify(value, (_key, item) => (item instanceof Blob ? '[imagen; consulta el paquete JSON]' : item))
    : String(value);
  if (/^[=+@-]/.test(text.trimStart())) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};

export async function downloadPortableTableCsv(tableName, { assertAuthorized = () => {} } = {}) {
  if (!BACKUP_TABLE_NAMES.includes(tableName)) throw new Error('DATA_TRANSFER_TABLE_NOT_SUPPORTED');
  const context = getContext();
  assertAuthorized();
  await db.open();
  assertCurrentContext(context);
  const tables = [db.table(tableName)];
  if (tableName === 'menu' && STORES.LABORATORIES) tables.push(db.table(STORES.LABORATORIES));
  const rows = await db.transaction('r', tables, async () => {
    const records = tableName === 'laboratories'
      ? await laboratoryRepository.list({ includeArchived: true })
      : await db.table(tableName).toArray();
    if (tableName === 'laboratories') return records.map(laboratoryCsvRow);
    if (tableName === 'menu' && STORES.LABORATORIES) {
      const labs = await laboratoryRepository.list({ includeArchived: true });
      return records.map(product => productWithLaboratoryCsv(product, labs));
    }
    return records;
  });
  assertAuthorized();
  assertCurrentContext(context);
  const portableRows = tableName === 'sequences'
    ? rows.filter((row) => row?.id === 'sale_folio')
    : rows;
  const sanitized = await serializePortableValue(portableRows);
  assertAuthorized();
  assertCurrentContext(context);
  const requiredColumns = tableName === 'laboratories' ? ['id', 'name', 'nameKey', 'isActive'] : tableName === 'menu' ? ['laboratory', 'laboratoryId'] : [];
  const columns = [...new Set([...sanitized.flatMap((row) => Object.keys(row || {})), ...requiredColumns])];
  const csv = [columns.map(formulaSafeCell).join(','), ...sanitized.map((row) => (
    columns.map((column) => formulaSafeCell(row?.[column])).join(',')
  ))].join('\r\n');
  const fileName = `lanzo_${tableName}_${csvDate()}.csv`;
  downloadBlob(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }), fileName);
  return { fileName, rowCount: sanitized.length };
}

export function parseCsvDocument(csvContent) {
  const input = String(csvContent || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field.trim());
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[index + 1] === '\n') index += 1;
      row.push(field.trim());
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error('El CSV tiene comillas sin cerrar.');
  row.push(field.trim());
  if (row.some((value) => value !== '')) rows.push(row);
  return rows;
}

const parseCsvProducts = (csvContent) => {
  const rows = parseCsvDocument(csvContent);
  if (rows.length < 2) throw new Error('El archivo está vacío o solo tiene encabezados.');
  const headers = rows[0].map((value) => value.toLowerCase().trim());
  if (!headers.includes('name') || !headers.includes('price')) {
    throw new Error('El archivo debe incluir las columnas name y price.');
  }
  return rows.slice(1).map((values, index) => ({
    rowNumber: index + 2,
    values: Object.fromEntries(headers.map((header, headerIndex) => [header, values[headerIndex] ?? '']))
  }));
};

const stableHash = async (value) => {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value))));
  return Array.from(digest.slice(0, 12), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const laboratoryReviewRows = (rows = []) => rows.map(row => ({ id: row.id, name: row.name, nameKey: row.nameKey, isActive: row.isActive, businessKey: row.businessKey, deletedAt: row.deletedAt, clientIds: row.clientIds, serverVersion: row.serverVersion, pendingOperationId: row.pendingOperationId }))
  .sort((a, b) => String(a.id).localeCompare(String(b.id)));
const csvDestinationSnapshot = ({ existingProducts = [], existingCategories = [], existingBatches = [], existingLaboratories = [] }) => JSON.stringify({
  laboratories: laboratoryReviewRows(existingLaboratories),
  products: existingProducts.map((product) => ({
    id: product.id,
    name: product.name,
    barcode: product.barcode,
    transferSourceKey: product.transferSourceKey,
    stock: product.stock,
    committedStock: product.committedStock,
    cost: product.cost,
    hasBatches: product.hasBatches,
    laboratoryId: product.laboratoryId || product.laboratory_id,
    laboratory: product.laboratory ?? product.laboratorio,
    deletedAt: product.deletedAt,
    deletedTimestamp: product.deletedTimestamp,
    deleted_at: product.deleted_at,
    deleted_timestamp: product.deleted_timestamp
  })).sort((left, right) => String(left.id).localeCompare(String(right.id))),
  categories: existingCategories.map(({ id, name, isActive, deletedAt, deletedTimestamp, deleted_at, deleted_timestamp }) => ({
    id, name, isActive, deletedAt, deletedTimestamp, deleted_at, deleted_timestamp
  }))
    .sort((left, right) => String(left.id).localeCompare(String(right.id))),
  batchIds: existingBatches.map(({ id }) => id).sort((left, right) => String(left).localeCompare(String(right)))
});

const csvImportReviewToken = async (csvContent, snapshot) => stableHash(JSON.stringify({
  csvDigest: await stableHash(csvContent),
  destination: csvDestinationSnapshot(snapshot)
}));

const safeProductFields = (source) => {
  const result = { ...source };
  for (const field of [
    'stock', 'committedStock', 'cost', 'hasBatches', 'activeStockStatus',
    'lowStockAlertStatus', 'pendingOperationId', 'syncStatus', 'serverVersion',
    'lastSyncedAt', 'cloudUpdatedAt', 'cloudSaleId', 'cloudSalesSyncStatus'
  ]) delete result[field];
  for (const key of Object.keys(result)) if (omitField(key)) delete result[key];
  return result;
};

const readCsvRows = (csvContent) => parseCsvProducts(csvContent).map(({ rowNumber, values }) => {
  const name = String(values.name || '').trim();
  const price = values.price === '' ? Number.NaN : Number(values.price);
  const stock = values.stock === undefined || values.stock === '' ? 0 : Number(values.stock);
  const cost = values.cost === undefined || values.cost === '' ? 0 : Number(values.cost);
  const sourceId = String(values.id || '').trim();
  const barcode = String(values.barcode || '').trim();
  const sourceKey = sourceId ? `id:${sourceId}` : barcode ? `barcode:${normalizeBarcode(barcode)}` : '';
  const errors = [];
  if (!name) errors.push('Falta el nombre.');
  if (!Number.isFinite(price) || price < 0) errors.push('El precio debe ser un número válido no negativo.');
  if (!Number.isFinite(stock) || stock < 0) errors.push('El stock debe ser un número válido no negativo.');
  if (!Number.isFinite(cost) || cost < 0) errors.push('El costo debe ser un número válido no negativo.');
  if (!sourceKey) errors.push('Agrega un ID o código de barras para que la importación repetida sea idempotente.');
  const categoryName = String(values.category || '').trim();
  const source = { ...values };
  return {
    rowNumber,
    sourceId,
    sourceKey,
    name,
    barcode,
    categoryName,
    normalizedCategory: normalizeName(categoryName),
    price,
    stock,
    cost,
    errors,
    source
  };
});

const makeProductFromCsv = (entry, id, categoryId, marker) => {
  const source = entry.source;
  const product = {
    id,
    name: entry.name,
    barcode: entry.barcode,
    description: source.description || '',
    price: entry.price,
    cost: entry.cost,
    categoryId: categoryId || '',
    saleType: ['bulk', 'granel', 'kg', 'kilo', 'peso', 'gramos', 'litros', 'lt'].includes(String(source.saletype || source.sale_type || source.tipo_venta || 'unit').toLowerCase()) ? 'bulk' : 'unit',
    productType: ['ingredient', 'ingrediente', 'insumo', 'materia prima'].includes(String(source.producttype || source.product_type || source.tipo_producto || 'sellable').toLowerCase()) ? 'ingredient' : 'sellable',
    minStock: source.minstock ? Number(source.minstock) : null,
    maxStock: source.maxstock ? Number(source.maxstock) : null,
    stock: entry.stock,
    committedStock: 0,
    isActive: true,
    trackStock: true,
    batchManagement: { enabled: true, selectionStrategy: 'fifo' },
    requiresPrescription: ['si', 'sí', 'yes', 'true', '1'].includes(String(source.requiresprescription || source.receta || '').toLowerCase()),
    createdAt: new Date().toISOString(),
    transferSourceKey: marker
  };
  for (const [field, value] of Object.entries(source)) {
    if ([
      'marca', 'brand', 'talla', 'size', 'color', 'genero', 'gender', 'modelo', 'model',
      'active_substance', 'activeingredient', 'sustancia', 'laboratorio', 'laboratory',
      'presentation', 'preparacion_minutos', 'preparationtime', 'preptime', 'alergenos',
      'allergens', 'unidad_medida', 'unit', 'unitofmeasure'
    ].includes(field) && !omitField(field) && value !== '') product[field] = value;
  }
  return product;
};

async function buildCsvImportPlan(csvContent, { existingProducts, existingCategories, existingBatches = [], existingLaboratories = [], businessKey = '' }) {
  const entries = readCsvRows(csvContent);
  const errors = [];
  const existingByMarker = new Map(existingProducts
    .filter((product) => product.transferSourceKey)
    .map((product) => [product.transferSourceKey, product]));
  const existingProductIds = new Set(existingProducts.map((product) => product.id));
  const existingCategoryIds = new Set(existingCategories.map((category) => category.id));
  const existingBatchIds = new Set(existingBatches.map((batch) => batch.id));
  const existingByBarcode = new Map();
  for (const product of existingProducts) {
    const barcode = normalizeBarcode(product.barcode);
    if (!barcode) continue;
    if (!existingByBarcode.has(barcode)) existingByBarcode.set(barcode, []);
    existingByBarcode.get(barcode).push(product);
  }
  const categoriesByName = new Map();
  for (const category of existingCategories) {
    const key = normalizeName(category.name);
    if (!key) continue;
    if (!categoriesByName.has(key)) categoriesByName.set(key, []);
    categoriesByName.get(key).push(category);
  }
  const categoryCreates = new Map();
  const accepted = [];
  const updates = [];
  const duplicates = [];
  const conflicts = [];
  const rejected = [];
  const seenSources = new Set();

  for (const entry of entries) {
    if (entry.errors.length) {
      rejected.push(entry);
      errors.push(`Fila ${entry.rowNumber}: ${entry.errors.join(' ')}`);
      continue;
    }
    const marker = `csv:${entry.sourceKey}`;
    if (seenSources.has(marker)) {
      conflicts.push(entry);
      errors.push(`Fila ${entry.rowNumber}: ID o código de barras repetido dentro del archivo.`);
      continue;
    }
    seenSources.add(marker);
    let categoryId = '';
    if (entry.normalizedCategory) {
      const matches = categoriesByName.get(entry.normalizedCategory) || [];
      if (matches.length > 1) {
        conflicts.push(entry);
        errors.push(`Fila ${entry.rowNumber}: Hay varias categorías con ese nombre; resuelve el conflicto antes de importar.`);
        continue;
      }
      if (matches.length === 1) categoryId = matches[0].id;
      else {
        let category = categoryCreates.get(entry.normalizedCategory);
        if (!category) {
          const id = `transfer-category-${await stableHash(entry.normalizedCategory)}`;
          if (existingCategoryIds.has(id)) {
            conflicts.push(entry);
            errors.push(`Fila ${entry.rowNumber}: El identificador generado para la categoría ya está ocupado.`);
            continue;
          }
          category = { id, name: entry.categoryName, isActive: true };
          categoryCreates.set(entry.normalizedCategory, category);
        }
        categoryId = category.id;
      }
    }
    const existing = existingByMarker.get(marker);
    if (existing) {
      if (normalizeName(existing.name) !== normalizeName(entry.name)
        || normalizeBarcode(existing.barcode) !== normalizeBarcode(entry.barcode)) {
        conflicts.push(entry);
        errors.push(`Fila ${entry.rowNumber}: El ID o código del archivo ya pertenece a otro producto importado.`);
        continue;
      }
      updates.push({ entry, existing, marker, categoryId });
      continue;
    }
    const barcodeMatches = entry.barcode ? existingByBarcode.get(normalizeBarcode(entry.barcode)) || [] : [];
    if (barcodeMatches.length > 0) {
      if (barcodeMatches.length === 1 && normalizeName(barcodeMatches[0].name) === normalizeName(entry.name)) {
        duplicates.push(entry);
        continue;
      }
      conflicts.push(entry);
      errors.push(`Fila ${entry.rowNumber}: El código de barras ya pertenece a otro producto.`);
      continue;
    }
    const id = `transfer-product-${await stableHash(entry.sourceKey)}`;
    if (existingProductIds.has(id)) {
      conflicts.push(entry);
      errors.push(`Fila ${entry.rowNumber}: El identificador interno ya existe; revisa el archivo antes de importar.`);
      continue;
    }
    const batchId = entry.stock > 0 ? `transfer-batch-${await stableHash(marker)}` : null;
    if (batchId && existingBatchIds.has(batchId)) {
      conflicts.push(entry);
      errors.push(`Fila ${entry.rowNumber}: El identificador del lote inicial ya está ocupado.`);
      continue;
    }
    accepted.push({ entry, id, categoryId, marker, batchId });
  }
  const laboratoryPlan = await planLaboratoryImports({
    existingRows: existingLaboratories, businessKey,
    idFactory: async key => 'transfer-lab-' + await stableHash(`${businessKey}:laboratory:${key}`),
    products: [...accepted, ...updates].map(item => ({ key: item.marker, source: {
      laboratory: item.entry.source.laboratory || item.entry.source.laboratorio || '',
      // CSV IDs are not trusted across businesses; a name is mandatory if present.
      ...(item.entry.source.laboratoryid || item.entry.source.laboratory_id ? { csvLaboratoryId: true } : {})
    } }))
  });
  for (const issue of laboratoryPlan.conflicts) {
    const item = [...accepted, ...updates].find(candidate => candidate.marker === issue.key);
    conflicts.push(item?.entry || { rowNumber: null });
    errors.push(`Laboratorio: ${issue.code}${item ? ` (fila ${item.entry.rowNumber})` : ''}`);
  }
  return {
    accepted,
    updates,
    duplicates,
    laboratoryPlan,
    conflicts,
    rejected,
    errors,
    categoryCreates: [...categoryCreates.values()],
    summary: {
      total: entries.length,
      valid: entries.length - rejected.length - conflicts.length,
      create: accepted.length,
      update: updates.length,
      duplicates: duplicates.length,
      conflicts: conflicts.length,
      rejected: rejected.length,
      initialInventoryProducts: accepted.filter(({ entry }) => entry.stock > 0).length,
      categoriesCreated: categoryCreates.size,
      laboratoriesCreated: laboratoryPlan.creates.length
    }
  };
}

const readImportLaboratories = () => laboratoryRepository.list({ includeArchived: true });
const csvImportTables = () => [db.table(STORES.MENU), db.table(STORES.CATEGORIES), db.table(STORES.PRODUCT_BATCHES), db.table(STORES.LABORATORIES)];
const loadCsvDestination = async () => ({
  existingProducts: await db.table(STORES.MENU).toArray(),
  existingCategories: await db.table(STORES.CATEGORIES).toArray(),
  existingBatches: await db.table(STORES.PRODUCT_BATCHES).toArray(),
  existingLaboratories: await readImportLaboratories(),
  businessKey: db.name
});

export async function previewProductCsvImport(csvContent, { assertAuthorized = () => {} } = {}) {
  const context = getContext();
  assertAuthorized();
  await db.open();
  const snapshot = await db.transaction('r', csvImportTables(), loadCsvDestination);
  assertAuthorized();
  assertCurrentContext(context);
  const plan = await buildCsvImportPlan(csvContent, snapshot);
  return { ...plan, reviewToken: await csvImportReviewToken(csvContent, snapshot) };
}

export async function importProductCsv(csvContent, { assertAuthorized = () => {}, expectedReviewToken = null } = {}) {
  const context = getContext();
  assertAuthorized();
  await db.open();
  assertCurrentContext(context);
  const snapshot = await db.transaction('r', csvImportTables(), loadCsvDestination);
  assertAuthorized();
  assertCurrentContext(context);
  const plan = await buildCsvImportPlan(csvContent, snapshot);
  plan.reviewToken = await csvImportReviewToken(csvContent, snapshot);
  if (expectedReviewToken && plan.reviewToken !== expectedReviewToken) {
    throw new Error('DATA_TRANSFER_DESTINATION_CHANGED_REVIEW_AGAIN');
  }
  if (plan.conflicts.length > 0) throw new Error('DATA_TRANSFER_CONFLICTS_REVIEW');
  let result;
  try {
    await db.transaction('rw', csvImportTables(), async () => {
      assertAuthorized();
      assertCurrentContext(context);
      const currentSnapshot = await loadCsvDestination();
      if (csvDestinationSnapshot(currentSnapshot) !== csvDestinationSnapshot(snapshot)) {
        throw new Error('DATA_TRANSFER_DESTINATION_CHANGED_REVIEW_AGAIN');
      }
      const barcodeImportContext = productsRepository.createImportBarcodeValidationContext(currentSnapshot.existingProducts);
      const currentProductsById = new Map(currentSnapshot.existingProducts.map((product) => [product.id, product]));
      for (const laboratory of plan.laboratoryPlan.creates) {
        assertAuthorized();
        await db.table(STORES.LABORATORIES).add(laboratory);
      }
      for (const category of plan.categoryCreates) {
        assertAuthorized();
        await db.table(STORES.CATEGORIES).put(category);
      }
      for (const { entry, id, categoryId, marker, batchId } of plan.accepted) {
        const product = applyImportedLaboratory(makeProductFromCsv(entry, id, categoryId, marker), plan.laboratoryPlan.assignments.get(marker));
        const batches = entry.stock > 0 ? [{
          id: batchId,
          productId: id,
          stock: entry.stock,
          committedStock: 0,
          cost: entry.cost,
          price: entry.price,
          expiryDate: entry.source.expirydate || entry.source.fecha_caducidad || null,
          manufacturerBatchId: entry.source.manufacturerbatchid || entry.source.lote_fabricante || null,
          trackStock: true,
          isActive: true,
          notes: 'Inventario inicial importado'
        }] : [];
        assertAuthorized();
        await productsRepository.createProductWithInitialInventory(product, batches, { barcodeImportContext });
        assertCurrentContext(context);
      }
      for (const { entry, existing, marker, categoryId } of plan.updates) {
        const currentExisting = currentProductsById.get(existing.id);
        if (!currentExisting) throw new Error('DATA_TRANSFER_DESTINATION_CHANGED_REVIEW_AGAIN');
        const updated = {
          ...currentExisting,
          ...safeProductFields(makeProductFromCsv(entry, currentExisting.id, categoryId || currentExisting.categoryId || '', marker)),
          id: currentExisting.id,
          stock: currentExisting.stock,
          committedStock: currentExisting.committedStock,
          cost: currentExisting.cost,
          hasBatches: currentExisting.hasBatches,
          updatedAt: new Date().toISOString()
        };
        const persisted = applyImportedLaboratory(updated, plan.laboratoryPlan.assignments.get(marker));
        await productsRepository.assertImportBarcodeUpdateIsSafe(barcodeImportContext, currentExisting, persisted);
        assertAuthorized();
        await generalRepository.save(STORES.MENU, persisted);
        const savedProduct = await db.table(STORES.MENU).get(persisted.id);
        productsRepository.recordImportBarcodeProduct(barcodeImportContext, savedProduct || persisted);
        assertCurrentContext(context);
      }
      result = {
        success: true,
        importedCount: plan.accepted.length,
        updatedCount: plan.updates.length,
        duplicateCount: plan.duplicates.length,
        conflicts: plan.conflicts.length,
        errors: plan.errors,
        summary: plan.summary
      };
    });
  } catch (error) {
    throw tagImportOutcome(error, 'aborted');
  }
  try {
    assertAuthorized();
    assertCurrentContext(context);
  } catch (error) {
    throw tagImportOutcome(error, 'committed');
  }
  return result;
}

const decodePortableValue = (value) => {
  if (Array.isArray(value)) return value.map(decodePortableValue);
  if (!value || typeof value !== 'object') return value;
  if (value.__lanzoBinary === true && typeof value.data === 'string') {
    return new Blob([decodeBase64(value.data)], { type: value.type || 'application/octet-stream' });
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodePortableValue(item)]));
};

const getPortableTables = (bundle) => {
  if (bundle?.format !== PORTABLE_DATA_FORMAT || bundle?.version !== PORTABLE_DATA_VERSION) {
    throw new Error('El archivo de portabilidad no es compatible.');
  }
  if (bundle?.dataKind !== 'catalog-transfer') {
    throw new Error('Selecciona un paquete de transferencia de catálogo, no una exportación de consulta.');
  }
  if (!bundle?.transfer?.datasetId || !Array.isArray(bundle.transfer.tables)
    || !bundle?.data?.tables || typeof bundle.data.tables !== 'object') {
    throw new Error('El archivo no contiene un catálogo transferible válido.');
  }
  const tables = bundle.data.tables;
  if (PORTABLE_TRANSFER_TABLES.some((name) => !bundle.transfer.tables.includes(name) || !Array.isArray(tables[name]))) {
    throw new Error('El paquete no contiene todas las tablas necesarias para transferir el catálogo.');
  }
  if (bundle.transfer.tables.some((name) => !TRANSFER_TABLES_F02.includes(name) || !Array.isArray(tables[name]))) {
    throw new Error('El paquete solicita importar una tabla no admitida como catálogo.');
  }
  for (const name of bundle.transfer.tables) {
    if (bundle.tableCounts?.[name] !== tables[name].length) {
      throw new Error(`El archivo está incompleto en la tabla ${name}.`);
    }
  }
  if ((tables.menu || []).some(hasStructuredPharmacyComposition)) {
    throw new Error('DATA_TRANSFER_PHARMACY_COMPOSITION_REMAP_REQUIRED');
  }
  return Object.fromEntries(TRANSFER_TABLES_F02.map((name) => [name, bundle.transfer.tables.includes(name) && Array.isArray(tables[name]) ? tables[name] : []]));
};

// Legacy categories without an activity flag remain usable; deletion markers always win.
const isUsableTransferCategory = (category) => Boolean(category?.id)
  && category.isActive !== false
  && !category.deletedAt && !category.deleted_at
  && !category.deletedTimestamp && !category.deleted_timestamp
  && !category.deletionPending;

const catalogDestinationReviewSnapshot = (existing) => ({
  laboratories: laboratoryReviewRows(existing.laboratories),
  categories: existing.categories.map(({ id, name, color, sortOrder, isActive, deletedAt, deleted_at, deletedTimestamp, deleted_timestamp, deletionPending }) => ({
    id, name, color, sortOrder, isActive, deletedAt, deleted_at, deletedTimestamp, deleted_timestamp, deletionPending
  }))
    .sort((left, right) => String(left.id).localeCompare(String(right.id))),
  products: existing.products.map(({ id, name, barcode, categoryId, price, updatedAt, stock, committedStock, transferSourceKey, laboratoryId, laboratory_id, laboratory, laboratorio, deletedAt, deletedTimestamp, deleted_at, deleted_timestamp }) => ({
    id, name, barcode, categoryId, price, updatedAt, stock, committedStock, transferSourceKey, laboratoryId, laboratory_id, laboratory, laboratorio,
    deletedAt, deletedTimestamp, deleted_at, deleted_timestamp
  })).sort((left, right) => String(left.id).localeCompare(String(right.id))),
  customers: existing.customers.map(({ id, name, phone, updatedAt, metadata }) => ({
    id, name, phone, updatedAt, portabilitySourceKey: metadata?.portabilitySourceKey || ''
  })).sort((left, right) => String(left.id).localeCompare(String(right.id))),
  images: existing.images.map(({ id, transferSourceKey }) => ({ id, transferSourceKey }))
    .sort((left, right) => String(left.id).localeCompare(String(right.id))),
  ingredients: existing.ingredients.map(({ id, name, transferSourceKey }) => ({ id, name, transferSourceKey }))
    .sort((left, right) => String(left.id).localeCompare(String(right.id))),
  productBatches: (existing.productBatches || []).map(({ id }) => id)
    .sort((left, right) => String(left).localeCompare(String(right)))
});

async function buildCatalogTransferPlan(bundle, existing) {
  const source = getPortableTables(bundle);
  const datasetId = String(bundle.transfer.datasetId);
  const errors = [];
  const conflicts = [];
  const categoryCreates = [];
  const categoryIdMap = new Map();
  const categorySourceById = new Map(source.categories.map((row) => [row?.id, row]));
  const existingCategories = existing.categories;
  const existingCategoryIds = new Set(existingCategories.map((category) => category.id));
  const categoriesByName = new Map();
  for (const category of existingCategories) {
    if (!isUsableTransferCategory(category)) continue;
    const normalized = normalizeCategoryName(category.name);
    if (!normalized) continue;
    if (!categoriesByName.has(normalized)) categoriesByName.set(normalized, []);
    categoriesByName.get(normalized).push(category);
  }

  const seenCategoryIds = new Set();
  const seenCategoryNames = new Set();
  for (const category of source.categories) {
    if (!category?.id || !String(category.name || '').trim()) {
      errors.push('Se omitió una categoría sin identificador o nombre.');
      continue;
    }
    const normalized = normalizeCategoryName(category.name);
    if (seenCategoryIds.has(category.id)) {
      conflicts.push(`Categoría “${category.name}”: el archivo repite su identificador.`);
      continue;
    }
    seenCategoryIds.add(category.id);
    if (seenCategoryNames.has(normalized)) {
      conflicts.push(`Categoría “${category.name}”: el archivo incluye nombres ambiguos según las reglas de categorías de este negocio.`);
      continue;
    }
    seenCategoryNames.add(normalized);
    const existingMatches = categoriesByName.get(normalized) || [];
    if (existingMatches.length === 1) {
      categoryIdMap.set(category.id, existingMatches[0].id);
    } else if (existingMatches.length > 1) {
      conflicts.push(`Categoría “${category.name}”: hay varias coincidencias en este negocio.`);
    } else {
      const hasColor = Object.prototype.hasOwnProperty.call(category, 'color');
      const color = hasColor ? category.color : DEFAULT_PORTABLE_CATEGORY_COLOR;
      const hasSortOrder = Object.prototype.hasOwnProperty.call(category, 'sortOrder');
      const rawSortOrder = hasSortOrder ? category.sortOrder : 0;
      let sortOrder = null;
      if (typeof rawSortOrder === 'number' && Number.isFinite(rawSortOrder)) sortOrder = rawSortOrder;
      else if (typeof rawSortOrder === 'string' && rawSortOrder.trim() && Number.isFinite(Number(rawSortOrder))) {
        sortOrder = Number(rawSortOrder);
      }
      const normalizedColor = typeof color === 'string' ? color.trim() : '';
      if (!PORTABLE_CATEGORY_COLOR_PATTERN.test(normalizedColor)) {
        conflicts.push(`Categoría “${category.name}”: el color no es válido.`);
        continue;
      }
      if (sortOrder === null) {
        conflicts.push(`Categoría “${category.name}”: el orden no es válido.`);
        continue;
      }
      const id = `transfer-category-${await stableHash(`${datasetId}:category:${category.id}`)}`;
      if (existingCategoryIds.has(id)) {
        conflicts.push(`Categoría “${category.name}”: el identificador generado ya está ocupado en este negocio.`);
        continue;
      }
      const target = {
        id,
        name: String(category.name).trim(),
        color: normalizedColor,
        isActive: category.isActive !== false,
        sortOrder
      };
      categoryCreates.push(target);
      categoryIdMap.set(category.id, target.id);
    }
  }

  const sourceProducts = source.menu;
  const sourceProductIds = new Set(sourceProducts.map((row) => row?.id).filter(Boolean));
  const existingProductsByMarker = new Map(existing.products
    .filter((product) => product.transferSourceKey)
    .map((product) => [product.transferSourceKey, product]));
  const existingProductsById = new Map(existing.products.map((product) => [product.id, product]));
  const existingProductsByBarcode = new Map();
  for (const product of existing.products) {
    const key = normalizeBarcode(product.barcode);
    if (!key) continue;
    if (!existingProductsByBarcode.has(key)) existingProductsByBarcode.set(key, []);
    existingProductsByBarcode.get(key).push(product);
  }
  const productIdMap = new Map();
  const existingBatchIds = new Set((existing.productBatches || []).map(({ id: batchId }) => batchId));
  const newProducts = [];
  const productUpdates = [];
  const productDuplicates = [];
  const productConflicts = [];
  const seenSourceIds = new Set();
  const seenSourceBarcodes = new Set();

  for (const product of sourceProducts) {
    if (!product?.id || !String(product.name || '').trim() || !Number.isFinite(Number(product.price)) || Number(product.price) < 0) {
      errors.push(`Se rechazó un producto sin ID, nombre o precio válido.`);
      continue;
    }
    if (seenSourceIds.has(product.id)) {
      productConflicts.push(`Producto ${product.name}: el archivo repite el identificador de origen.`);
      continue;
    }
    seenSourceIds.add(product.id);
    if (product.categoryId) {
      if (!categorySourceById.has(product.categoryId)) {
        productConflicts.push(`Producto ${product.name}: no se encontró su categoría de origen.`);
        continue;
      }
      const targetCategoryId = categoryIdMap.get(product.categoryId);
      const targetCategory = categoryCreates.find((category) => category.id === targetCategoryId)
        || existingCategories.find((category) => category.id === targetCategoryId);
      if (targetCategory && !isUsableTransferCategory(targetCategory)) {
        productConflicts.push(`Producto ${product.name}: su categoría no está activa o está eliminada.`);
        continue;
      }
      if (!categoryIdMap.has(product.categoryId)) {
        productConflicts.push(`Producto ${product.name}: su categoría tiene un conflicto de nombre o atributos.`);
        continue;
      }
    }
    const barcode = normalizeBarcode(product.barcode);
    if (barcode && seenSourceBarcodes.has(barcode)) {
      productConflicts.push(`Producto ${product.name}: el archivo repite el código de barras.`);
      continue;
    }
    if (barcode) seenSourceBarcodes.add(barcode);
    const marker = `${datasetId}:menu:${product.id}`;
    const found = existingProductsByMarker.get(marker);
    const targetId = found?.id || `transfer-product-${await stableHash(marker)}`;
    productIdMap.set(product.id, targetId);
    if (found) {
      const conflictingBarcode = barcode && (existingProductsByBarcode.get(barcode) || [])
        .some((match) => match.id !== found.id);
      if (conflictingBarcode) {
        productConflicts.push(`Producto ${product.name}: su código de barras coincide con otro producto de este negocio.`);
        continue;
      }
      productUpdates.push({ source: product, existing: found, targetId, marker });
      continue;
    }
    const idCollision = existingProductsById.get(targetId);
    if (idCollision) {
      productConflicts.push(`Producto ${product.name}: el identificador generado ya está ocupado.`);
      continue;
    }
    const barcodeMatches = barcode ? existingProductsByBarcode.get(barcode) || [] : [];
    if (barcodeMatches.length > 0) {
      if (barcodeMatches.length === 1 && normalizeName(barcodeMatches[0].name) === normalizeName(product.name)) {
        productDuplicates.push({ source: product, existing: barcodeMatches[0] });
        productIdMap.set(product.id, barcodeMatches[0].id);
      } else {
        productConflicts.push(`Producto ${product.name}: el código de barras ya existe en otro producto.`);
      }
      continue;
    }
    const sourceIngredientIds = new Set(source.ingredients.map((ingredient) => ingredient?.id).filter(Boolean));
    const missingRecipe = (Array.isArray(product.recipe) ? product.recipe : []).some((component) => {
      const productId = component?.productId;
      const ingredientId = component?.ingredientId || component?.ingredient_id;
      return (productId && !sourceProductIds.has(productId))
        || (ingredientId && !sourceIngredientIds.has(ingredientId));
    });
    if (missingRecipe) {
      productConflicts.push(`Producto ${product.name}: una receta apunta a un insumo ausente del archivo.`);
      continue;
    }
    const variants = (Array.isArray(bundle.transfer.catalogVariants?.[product.id])
      ? bundle.transfer.catalogVariants[product.id]
      : []).map((variant) => ({
      talla: String(variant?.talla || '').trim(),
      color: String(variant?.color || '').trim(),
      sku: String(variant?.sku || '').trim(),
      price: Number.isFinite(Number(variant?.price)) && Number(variant.price) >= 0
        ? Number(variant.price)
        : Number(product.price)
    })).filter((variant) => variant.talla || variant.color);
    const variantBatches = await Promise.all(variants.map(async (variant) => ({
      id: `transfer-variant-${await stableHash(`${datasetId}:variant:${product.id}:${variant.talla}:${variant.color}:${variant.sku}`)}`,
      productId: targetId,
      stock: 0,
      committedStock: 0,
      cost: 0,
      price: variant.price,
      sku: variant.sku || null,
      attributes: { talla: variant.talla, color: variant.color },
      trackStock: true,
      isActive: true,
      status: 'active',
      notes: 'Variante transferida sin existencias'
    })));
    const plannedBatchIds = new Set();
    if (variantBatches.some(({ id: batchId }) => {
      if (existingBatchIds.has(batchId) || plannedBatchIds.has(batchId)) return true;
      plannedBatchIds.add(batchId);
      return false;
    })) {
      productConflicts.push(`Producto ${product.name}: el identificador de una variante ya está ocupado.`);
      continue;
    }
    newProducts.push({ source: product, targetId, marker, variants, variantBatches });
  }

  const existingCustomersByMarker = new Map(existing.customers
    .filter((customer) => customer.metadata?.portabilitySourceKey)
    .map((customer) => [customer.metadata.portabilitySourceKey, customer]));
  const existingCustomersById = new Map(existing.customers.map((customer) => [customer.id, customer]));
  const existingCustomersByPhone = new Map();
  for (const customer of existing.customers) {
    const key = String(customer.phone || '').replace(/\D/g, '');
    if (!key) continue;
    if (!existingCustomersByPhone.has(key)) existingCustomersByPhone.set(key, []);
    existingCustomersByPhone.get(key).push(customer);
  }
  const customerCreates = [];
  const customerDuplicates = [];
  const customerConflicts = [];
  const seenCustomerPhones = new Set();
  for (const customer of source.customers) {
    if (!customer?.id || String(customer.name || '').trim().length < 2) {
      errors.push('Se omitió un cliente sin ID o nombre válido.');
      continue;
    }
    const marker = `${datasetId}:customers:${customer.id}`;
    if (existingCustomersByMarker.has(marker)) {
      customerDuplicates.push(customer);
      continue;
    }
    const phone = String(customer.phone || '').replace(/\D/g, '');
    if (phone && seenCustomerPhones.has(phone)) {
      customerConflicts.push(`Cliente ${customer.name}: el archivo repite el teléfono.`);
      continue;
    }
    if (phone) seenCustomerPhones.add(phone);
    const phoneMatches = phone ? existingCustomersByPhone.get(phone) || [] : [];
    if (phoneMatches.length > 0) {
      if (phoneMatches.length === 1 && normalizeName(phoneMatches[0].name) === normalizeName(customer.name)) {
        customerDuplicates.push(customer);
      } else {
        customerConflicts.push(`Cliente ${customer.name}: el teléfono ya está asociado a otro nombre.`);
      }
      continue;
    }
    const targetId = `transfer-customer-${await stableHash(marker)}`;
    if (existingCustomersById.has(targetId)) {
      customerConflicts.push(`Cliente ${customer.name}: el identificador generado ya está ocupado en este negocio.`);
      continue;
    }
    customerCreates.push({ source: customer, targetId, marker });
  }

  const sourceImages = source.images;
  const existingImagesByMarker = new Map(existing.images
    .filter((image) => image.transferSourceKey)
    .map((image) => [image.transferSourceKey, image]));
  const existingImagesById = new Map(existing.images.map((image) => [image.id, image]));
  const imageIdMap = new Map();
  const imageCreates = [];
  const imageDuplicates = [];
  for (const image of sourceImages) {
    if (!image?.id) continue;
    const marker = `${datasetId}:images:${image.id}`;
    const found = existingImagesByMarker.get(marker);
    const id = found?.id || `transfer-image-${await stableHash(marker)}`;
    imageIdMap.set(image.id, id);
    if (found) imageDuplicates.push(image);
    else if (existingImagesById.has(id)) conflicts.push(`Imagen ${image.id}: el identificador generado ya está ocupado en este negocio.`);
    else if (image.blob) imageCreates.push({ source: image, targetId: id, marker });
  }

  const existingIngredientsByMarker = new Map(existing.ingredients
    .filter((ingredient) => ingredient.transferSourceKey)
    .map((ingredient) => [ingredient.transferSourceKey, ingredient]));
  const existingIngredientsById = new Map(existing.ingredients.map((ingredient) => [ingredient.id, ingredient]));
  const ingredientIdMap = new Map();
  const ingredientCreates = [];
  const ingredientDuplicates = [];
  for (const ingredient of source.ingredients) {
    if (!ingredient?.id || !String(ingredient.name || '').trim()) {
      errors.push('Se omitió un insumo sin identificador o nombre válido.');
      continue;
    }
    const marker = `${datasetId}:ingredients:${ingredient.id}`;
    const existingIngredient = existingIngredientsByMarker.get(marker);
    const targetId = existingIngredient?.id || `transfer-ingredient-${await stableHash(marker)}`;
    ingredientIdMap.set(ingredient.id, targetId);
    if (existingIngredient) {
      ingredientDuplicates.push(ingredient);
      continue;
    }
    if (existingIngredientsById.has(targetId)) {
      conflicts.push(`Insumo ${ingredient.name}: el identificador generado ya está ocupado en este negocio.`);
      continue;
    }
    ingredientCreates.push({
      source: ingredient,
      targetId,
      marker
    });
  }

  const laboratoryPlan = await planLaboratoryImports({
    sourceRows: source.laboratories, existingRows: existing.laboratories || [],
    businessKey: existing.businessKey || '',
    idFactory: async key => 'transfer-lab-' + await stableHash(`${existing.businessKey || ''}:laboratory:${key}`),
    products: [...newProducts, ...productUpdates].map(item => ({ key: item.source.id, source: item.source }))
  });
  for (const issue of laboratoryPlan.conflicts) conflicts.push(`Laboratorio: ${issue.code}${issue.key ? ' (' + issue.key + ')' : ''}`);
  const reviewSnapshot = catalogDestinationReviewSnapshot(existing);
  const reviewSnapshotJson = JSON.stringify(reviewSnapshot);
  const reviewToken = await stableHash(JSON.stringify({ datasetId, reviewSnapshot }));

  const excludedTableCounts = Object.fromEntries(Object.keys(bundle.tableCounts || {})
    .filter((tableName) => !TRANSFER_TABLES_F02.includes(tableName))
    .map((tableName) => [tableName, Number(bundle.tableCounts?.[tableName]) || 0]));
  return {
    source,
    datasetId,
    categoryIdMap,
    categoryCreates,
    productIdMap,
    ingredientIdMap,
    imageIdMap,
    laboratoryPlan,
    newProducts,
    productUpdates,
    productDuplicates,
    productConflicts,
    customerCreates,
    customerDuplicates,
    customerConflicts,
    imageCreates,
    imageDuplicates,
    ingredientCreates,
    ingredientDuplicates,
    conflicts: [...conflicts, ...productConflicts, ...customerConflicts],
    errors,
    reviewToken,
    reviewSnapshotJson,
    summary: {
      categories: { create: categoryCreates.length, reuse: categoryIdMap.size - categoryCreates.length, conflicts: conflicts.length },
      products: { create: newProducts.length, update: productUpdates.length, duplicates: productDuplicates.length, conflicts: productConflicts.length },
      customers: { create: customerCreates.length, duplicates: customerDuplicates.length, conflicts: customerConflicts.length },
      images: { create: imageCreates.length, duplicates: imageDuplicates.length },
      ingredients: { create: ingredientCreates.length, duplicates: ingredientDuplicates.length },
      laboratories: { create: laboratoryPlan.creates.length, reuse: laboratoryPlan.reused, conflicts: laboratoryPlan.conflicts.length },
      rejected: errors.length,
      excludedTableCounts
    }
  };
}

const loadCatalogDestination = async () => ({
  categories: await db.table(STORES.CATEGORIES).toArray(),
  products: await db.table(STORES.MENU).toArray(),
  customers: await db.table(STORES.CUSTOMERS).toArray(),
  images: await db.table(STORES.IMAGES).toArray(),
  ingredients: await db.table(STORES.INGREDIENTS).toArray(),
  productBatches: await db.table(STORES.PRODUCT_BATCHES).toArray(),
  laboratories: await readImportLaboratories(),
  businessKey: db.name
});

export async function previewCatalogTransfer(bundle, { assertAuthorized = () => {} } = {}) {
  const context = getContext();
  assertAuthorized();
  getPortableTables(bundle);
  await db.open();
  const tables = [db.table(STORES.CATEGORIES), db.table(STORES.MENU), db.table(STORES.CUSTOMERS), db.table(STORES.IMAGES), db.table(STORES.INGREDIENTS), db.table(STORES.PRODUCT_BATCHES), db.table(STORES.LABORATORIES)];
  const snapshot = await db.transaction('r', tables, loadCatalogDestination);
  const plan = await buildCatalogTransferPlan(bundle, snapshot);
  assertAuthorized();
  assertCurrentContext(context);
  return { summary: plan.summary, conflicts: plan.conflicts, errors: plan.errors, reviewToken: plan.reviewToken };
}

const decodeProductImageRefs = (product, imageIdMap) => {
  const result = { ...product };
  for (const field of ['image', 'imageRef', 'image_ref']) {
    if (imageIdMap.has(result[field])) result[field] = imageIdMap.get(result[field]);
    else if (typeof result[field] === 'string' && result[field].startsWith('img-')) result[field] = null;
  }
  return result;
};

const remapRecipeReferences = (recipe, productIdMap, ingredientIdMap) => (Array.isArray(recipe) ? recipe.map((component) => {
  if (!component || typeof component !== 'object') return component;
  const next = { ...component };
  for (const field of ['ingredientId', 'ingredient_id']) {
    if (ingredientIdMap.has(next[field])) next[field] = ingredientIdMap.get(next[field]);
  }
  if (productIdMap.has(next.productId)) next.productId = productIdMap.get(next.productId);
  return next;
}) : []);

const portableCatalogProduct = (source, targetId, categoryId, marker, imageIdMap, productIdMap, ingredientIdMap, variants = []) => {
  const product = safeProductFields(source);
  const remapped = decodeProductImageRefs(product, imageIdMap);
  const portableFields = [
    'barcode', 'sku', 'description', 'location', 'rubroContext', 'saleType', 'productType',
    'minStock', 'maxStock', 'trackStock', 'batchManagement', 'recipe', 'modifiers',
    'wholesaleTiers', 'prescriptionType', 'activeSubstance', 'laboratory', 'sustancia',
    'laboratorio', 'requiresPrescription', 'presentation', 'pharmacy', 'expirationMode',
    'shelfLifeValue', 'shelfLifeUnit', 'bulkData', 'conversionFactor', 'unit',
    'unitOfMeasure', 'brand', 'marca', 'talla', 'color', 'genero', 'modelo',
    'preparationTime', 'prepTime', 'alergenos', 'allergens', 'attributes'
  ];
  const selectedFields = Object.fromEntries(portableFields
    .filter((field) => !omitField(field) && Object.prototype.hasOwnProperty.call(remapped, field))
    .map((field) => [field, remapped[field]]));
  return {
    ...selectedFields,
    id: targetId,
    name: String(source.name).trim(),
    price: Number(source.price),
    cost: 0,
    stock: 0,
    committedStock: 0,
    hasBatches: false,
    categoryId: categoryId || '',
    recipe: remapRecipeReferences(source.recipe, productIdMap, ingredientIdMap),
    transferSourceKey: marker,
    hasVariants: variants.length > 0,
    isActive: source.isActive !== false
  };
};

export async function importCatalogTransfer(bundle, expectedPreview = null, { assertAuthorized = () => {} } = {}) {
  const context = getContext();
  assertAuthorized();
  getPortableTables(bundle);
  await db.open();
  assertCurrentContext(context);
  let result;
  const tables = [
    db.table(STORES.CATEGORIES), db.table(STORES.MENU), db.table(STORES.CUSTOMERS),
    db.table(STORES.IMAGES), db.table(STORES.INGREDIENTS), db.table(STORES.PRODUCT_BATCHES), db.table(STORES.LABORATORIES)
  ];
  const snapshot = await db.transaction('r', tables, loadCatalogDestination);
  const plan = await buildCatalogTransferPlan(bundle, snapshot);
  if (expectedPreview?.reviewToken && plan.reviewToken !== expectedPreview.reviewToken) {
    throw new Error('DATA_TRANSFER_DESTINATION_CHANGED_REVIEW_AGAIN');
  }
  if (plan.conflicts.length > 0 || plan.errors.length > 0) {
    throw new Error('DATA_TRANSFER_CONFLICTS_REVIEW');
  }
  assertAuthorized();
  assertCurrentContext(context);
  try {
    await db.transaction('rw', tables, async () => {
      assertAuthorized();
      assertCurrentContext(context);
      const currentSnapshot = await loadCatalogDestination();
      const currentReviewSnapshotJson = JSON.stringify(catalogDestinationReviewSnapshot(currentSnapshot));
      if (currentReviewSnapshotJson !== plan.reviewSnapshotJson) {
        throw new Error('DATA_TRANSFER_DESTINATION_CHANGED_REVIEW_AGAIN');
      }
      const barcodeImportContext = productsRepository.createImportBarcodeValidationContext(currentSnapshot.products);
      const currentProductsById = new Map(currentSnapshot.products.map((product) => [product.id, product]));
      for (const category of plan.categoryCreates) {
        assertAuthorized();
        await db.table(STORES.CATEGORIES).put(category);
      }
      for (const laboratory of plan.laboratoryPlan.creates) {
        assertAuthorized();
        await db.table(STORES.LABORATORIES).add(laboratory);
      }
      for (const image of plan.imageCreates) {
        const decoded = decodePortableValue(image.source);
        assertAuthorized();
        await db.table(STORES.IMAGES).put({ ...decoded, id: image.targetId, transferSourceKey: image.marker });
      }
      for (const ingredient of plan.ingredientCreates) {
        const row = safeProductFields(decodePortableValue(ingredient.source));
        for (const field of ['id', 'stock', 'committedStock', 'cost', 'transferSourceKey']) delete row[field];
        assertAuthorized();
        await db.table(STORES.INGREDIENTS).put({
          ...row,
          id: ingredient.targetId,
          transferSourceKey: ingredient.marker
        });
      }

      for (const item of plan.newProducts) {
        const sourceCategoryId = item.source.categoryId;
        const categoryId = sourceCategoryId ? plan.categoryIdMap.get(sourceCategoryId) : '';
        const product = portableCatalogProduct(
          item.source,
          item.targetId,
          categoryId,
          `${plan.datasetId}:menu:${item.source.id}`,
          plan.imageIdMap,
          plan.productIdMap,
          plan.ingredientIdMap,
          item.variants
        );
        assertAuthorized();
        await productsRepository.createProductWithInitialInventory(
          applyImportedLaboratory(product, plan.laboratoryPlan.assignments.get(item.source.id)),
          item.variantBatches,
          { barcodeImportContext }
        );
        assertCurrentContext(context);
      }
      for (const item of plan.productUpdates) {
        const sourceCategoryId = item.source.categoryId;
        const categoryId = sourceCategoryId ? plan.categoryIdMap.get(sourceCategoryId) : '';
        const incoming = portableCatalogProduct(
          item.source,
          item.targetId,
          categoryId,
          `${plan.datasetId}:menu:${item.source.id}`,
          plan.imageIdMap,
          plan.productIdMap,
          plan.ingredientIdMap,
          Array.isArray(bundle.transfer.catalogVariants?.[item.source.id])
            ? bundle.transfer.catalogVariants[item.source.id]
            : []
        );
        const existing = currentProductsById.get(item.targetId);
        if (!existing) throw new Error('DATA_TRANSFER_DESTINATION_CHANGED_REVIEW_AGAIN');
        const updated = {
          ...existing,
          ...incoming,
          stock: existing.stock,
          committedStock: existing.committedStock,
          cost: existing.cost,
          hasBatches: existing.hasBatches,
          updatedAt: new Date().toISOString()
        };
        const persisted = applyImportedLaboratory(updated, plan.laboratoryPlan.assignments.get(item.source.id));
        await productsRepository.assertImportBarcodeUpdateIsSafe(barcodeImportContext, existing, persisted);
        assertAuthorized();
        await generalRepository.save(STORES.MENU, persisted);
        const savedProduct = await db.table(STORES.MENU).get(persisted.id);
        productsRepository.recordImportBarcodeProduct(barcodeImportContext, savedProduct || persisted);
        assertCurrentContext(context);
      }
      for (const item of plan.customerCreates) {
        const source = item.source;
        assertAuthorized();
        await generalRepository.save(STORES.CUSTOMERS, {
          id: item.targetId,
          name: String(source.name).trim(),
          phone: String(source.phone || '').trim(),
          address: String(source.address || '').trim(),
          debt: 0,
          debtCents: 0,
          creditLimit: 0,
          isActive: source.isActive !== false,
          syncStatus: 'local',
          metadata: { portabilitySourceKey: item.marker }
        });
        assertCurrentContext(context);
      }
      result = {
        imported: {
          categories: plan.categoryCreates.length,
          products: plan.newProducts.length,
          productsUpdated: plan.productUpdates.length,
          customers: plan.customerCreates.length,
          images: plan.imageCreates.length,
          ingredients: plan.ingredientCreates.length,
          laboratories: plan.laboratoryPlan.creates.length
        },
        skippedDuplicates: {
          products: plan.productDuplicates.length,
          customers: plan.customerDuplicates.length,
          images: plan.imageDuplicates.length,
          ingredients: plan.ingredientDuplicates.length
        },
        summary: plan.summary,
        excludedTableCounts: plan.summary.excludedTableCounts
      };
    });
  } catch (error) {
    throw tagImportOutcome(error, 'aborted');
  }
  try {
    assertAuthorized();
    assertCurrentContext(context);
  } catch (error) {
    throw tagImportOutcome(error, 'committed');
  }
  return result;
}

export const portableDataTransferInternals = Object.freeze({
  formulaSafeCell,
  portableTransferRow,
  buildTransferCatalogVariants,
  readAuthorizedCloudSalesSnapshot,
  mergeAuthorizedCloudSales,
  getCloudSalesVisibility,
  matchesActorOwnedSale,
  getPortableTables,
  normalizeName,
  normalizeBarcode,
  safeProductFields,
  buildCsvImportPlan,
  buildCatalogTransferPlan,
  decodePortableValue,
  remapRecipeReferences
});
