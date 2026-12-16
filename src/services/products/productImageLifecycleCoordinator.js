import { productLocalRepository } from './productLocalRepository';
import { getProductPublicImageUrl } from './productImageMigrationService';
import { protectPendingProductImageUploads, reconcileStaleImageUploads } from '../storage/imageUploadService';

const IMAGE_PATH_MARKER = '/storage/v1/object/public/images/';
const PRODUCT_UPLOAD_PATH = /^public_uploads\/[a-f0-9]{64}\/product-image\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(jpg|jpeg|png|webp)$/u;
const MAX_LOCAL_PENDING_IMAGES = 100;

function getOwnedProductUploadPath(record) {
  const imageUrl = getProductPublicImageUrl(record);
  if (!imageUrl) return null;
  try {
    const pathname = new URL(imageUrl).pathname;
    const markerIndex = pathname.indexOf(IMAGE_PATH_MARKER);
    if (markerIndex < 0) return null;
    const path = pathname.slice(markerIndex + IMAGE_PATH_MARKER.length);
    return PRODUCT_UPLOAD_PATH.test(path) ? path : null;
  } catch {
    return null;
  }
}

/**
 * Refresh protection for locally queued Cloud product images before asking
 * the server to reconcile expired uploads. If the local tenant catalog cannot
 * be read completely, fail closed and skip cleanup for this pass.
 */
export async function reconcileLocalProductImageUploads({ licenseKey }) {
  if (!licenseKey) return { success: false, skipped: 'license_required' };
  const localProducts = await productLocalRepository.listUnsyncedLocalProductsForImageLifecycle();
  const paths = [...new Set((localProducts || [])
    .filter((product) => !product?.deletedAt && !product?.deleted_at && !product?.deletedTimestamp && !product?.deleted_timestamp)
    .map(getOwnedProductUploadPath)
    .filter(Boolean))];

  if (paths.length > MAX_LOCAL_PENDING_IMAGES) {
    return { success: false, skipped: 'local_pending_image_limit' };
  }
  if (paths.length > 0) {
    await protectPendingProductImageUploads({ licenseKey, paths });
  }
  return reconcileStaleImageUploads({ licenseKey });
}
