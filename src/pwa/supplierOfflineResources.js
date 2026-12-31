import { ADMIN_STATIC_CACHE } from './adminRuntimeCache';

const HASHED_SCRIPT_OR_STYLE = /^\/assets\/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]+\.(?:js|css)$/;
const HASHED_WORKER = /^\/assets\/supplierImport\.worker-[A-Za-z0-9_-]+\.js$/;

const isAllowedAssetUrl = (value, origin, isWorker = false) => {
  try {
    const url = new URL(value, origin);
    return url.origin === origin && (isWorker
      ? HASHED_WORKER.test(url.pathname)
      : HASHED_SCRIPT_OR_STYLE.test(url.pathname));
  } catch {
    return false;
  }
};

export const collectSupplierModuleAssets = ({
  moduleUrl,
  startedAt = 0,
  resourceEntries = [],
  origin = globalThis.location?.origin
} = {}) => {
  const values = [moduleUrl];
  for (const entry of resourceEntries) {
    if (Number(entry?.startTime) < startedAt) continue;
    values.push(entry?.name);
  }
  return [...new Set(values.filter((value) => isAllowedAssetUrl(value, origin)))];
};

/** Verify real Cache Storage entries; a persisted UI flag is never evidence. */
export const inspectSupplierOfflineResources = async ({
  assetUrls = [],
  workerUrl,
  cacheStorage = globalThis.caches,
  serviceWorkerController = globalThis.navigator?.serviceWorker?.controller,
  origin = globalThis.location?.origin
} = {}) => {
  if (!serviceWorkerController) return { ready: false, reason: 'service_worker_not_controlling', missing: [] };
  if (!cacheStorage?.open || !origin) return { ready: false, reason: 'cache_storage_unavailable', missing: [] };
  const scriptAssets = [...new Set(assetUrls.filter((value) => isAllowedAssetUrl(value, origin)))];
  if (!scriptAssets.length || !isAllowedAssetUrl(workerUrl, origin, true)) {
    return { ready: false, reason: 'module_assets_incomplete', missing: [] };
  }
  try {
    const cache = await cacheStorage.open(ADMIN_STATIC_CACHE);
    const required = [...scriptAssets, workerUrl];
    const missing = [];
    for (const value of required) {
      // A script or worker response can carry a Vary header tied to its fetch
      // destination. This check proves the URL is cached; the browser's real
      // script/style/worker request still matches using its original headers.
      const response = await cache.match(value, { ignoreVary: true });
      if (!response?.ok) missing.push(value);
    }
    return { ready: missing.length === 0, reason: missing.length ? 'cached_asset_missing' : 'ready', missing };
  } catch {
    return { ready: false, reason: 'cache_storage_unavailable', missing: [] };
  }
};
