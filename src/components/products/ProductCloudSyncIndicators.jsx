import { resolveProductCloudSyncBadge } from '../../services/products/productConstants';
import './ProductCloudSyncIndicators.css';

const asText = (value) => String(value ?? '').trim();
const isHttpUrl = (value) => /^https?:\/\//i.test(asText(value));
const isLocalImageRef = (value) => asText(value).startsWith('img-');
const isSupabaseStorageImage = (value, metadata = {}) => {
  const url = asText(value);
  const storage = metadata?.product_image_storage || {};
  return (
    /\/storage\/v1\/object\/public\/images\//i.test(url)
    || (storage.bucket === 'images' && asText(storage.path).startsWith('public_uploads/'))
  );
};

export const resolveProductImageCloudSyncBadge = (product = {}) => {
  const metadata = product?.metadata || {};
  const imageUrl = [product.imageUrl, product.image_url, product.image].find(isHttpUrl);
  const imageRef = [product.imageRef, product.image_ref, product.image].find(isLocalImageRef);
  const migrationStatus = asText(metadata.image_migration_status).toLowerCase();

  if (migrationStatus === 'failed' || migrationStatus === 'error') {
    return {
      status: 'error',
      label: 'Imagen: Error',
      title: 'La imagen no pudo sincronizarse. Edita el producto para reintentar o volver a seleccionarla.'
    };
  }

  if (imageUrl && isSupabaseStorageImage(imageUrl, metadata)) {
    return {
      status: 'synced',
      label: 'Imagen: Supabase',
      title: 'La imagen está almacenada en el bucket público de Supabase.'
    };
  }

  if (imageUrl) {
    return {
      status: 'external',
      label: 'Imagen: Externa',
      title: 'El producto usa una imagen pública externa; todavía no está almacenada en Supabase.'
    };
  }

  if (imageRef) {
    return {
      status: 'pending',
      label: 'Imagen: Pendiente',
      title: 'La imagen existe en este dispositivo, pero todavía no está almacenada en Supabase.'
    };
  }

  return {
    status: 'empty',
    label: 'Imagen: Sin imagen',
    title: 'Este producto no tiene una imagen asignada.'
  };
};

export default function ProductCloudSyncIndicators({ product, cloudProductsEnabled = false }) {
  const productBadge = resolveProductCloudSyncBadge(product);
  const imageBadge = resolveProductImageCloudSyncBadge(product);
  if (!cloudProductsEnabled) {
    const unresolved = ['pending', 'error', 'conflict'].includes(product?.syncStatus)
      || Boolean(product?.pendingOperationId);
    const cloudHistory = Boolean(product?.serverVersion || product?.lastSyncedAt
      || product?.pendingOperationId || product?.conflictReason);
    if (!unresolved || !cloudHistory) return null;
    return (
      <span className={`product-cloud-sync-badge product-cloud-sync-badge--${productBadge.status}`}
        title="Hay cambios o conflictos de sincronización anteriores; Cloud no está habilitado actualmente.">
        Producto: Revisión Cloud pendiente
      </span>
    );
  }

  return (
    <div className="product-cloud-sync-indicators" role="group" aria-label="Estado de producto e imagen en Cloud">
      <span
        className={`product-cloud-sync-badge product-cloud-sync-badge--${productBadge.status}`}
        title={productBadge.title}
        aria-label={`Producto: ${productBadge.label}`}
      >
        <span className="product-cloud-sync-badge__dot" aria-hidden="true" />
        Producto: {productBadge.label}
      </span>
      <span
        className={`product-cloud-sync-badge product-cloud-sync-badge--${imageBadge.status}`}
        title={imageBadge.title}
        aria-label={imageBadge.label}
      >
        <span className="product-cloud-sync-badge__dot" aria-hidden="true" />
        {imageBadge.label}
      </span>
    </div>
  );
}
