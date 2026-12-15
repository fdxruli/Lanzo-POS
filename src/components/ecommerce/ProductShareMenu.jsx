import { Copy, MessageCircle, Share2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { buildPublicProductUrl } from '../../config/publicOrigins';
import { copyTextWithFallback } from '../../utils/copyTextWithFallback';
import './ProductShareMenu.css';

function formatPrice(product) {
  const price = Number(product?.price);
  const currency = typeof product?.currency === 'string' ? product.currency.toUpperCase() : '';
  if (!Number.isFinite(price) || price < 0 || !/^[A-Z]{3}$/.test(currency)) return '';
  try {
    return new Intl.NumberFormat('es-MX', { style: 'currency', currency }).format(price);
  } catch {
    return '';
  }
}

export default function ProductShareMenu({
  product,
  slug,
  storeName = '',
  enabled = false,
  label = 'Compartir'
}) {
  let productUrl = '';
  const shareRevision = typeof product?.shareRevision === 'string'
    ? product.shareRevision.trim().toLowerCase()
    : '';
  if (
    enabled
    && product?.isPublished !== false
    && product?.id
    && slug
    && /^[a-f0-9]{24}$/u.test(shareRevision)
  ) {
    try {
      const versionedUrl = new URL(buildPublicProductUrl(slug, product.id));
      versionedUrl.searchParams.set('rv', shareRevision);
      productUrl = versionedUrl.toString();
    } catch {
      productUrl = '';
    }
  }

  const title = String(product?.name || product?.publicName || 'Producto').trim();
  const configured = product?.requiresConfiguration === true
    || product?.hasVariants === true
    || product?.hasOptionGroups === true
    || product?.configuration?.requiresConfiguration === true
    || product?.configuration?.hasVariants === true
    || product?.configuration?.hasOptionGroups === true;
  const price = configured ? '' : formatPrice(product);
  const message = [
    title,
    storeName ? `En ${storeName}` : '',
    price ? `Precio en línea: ${price}` : (configured ? 'Consulta las opciones y el precio vigente en la tienda.' : ''),
    productUrl
  ].filter(Boolean).join('\n');
  const whatsappUrl = productUrl
    ? `https://wa.me/?text=${encodeURIComponent(message)}`
    : '';

  if (!productUrl) return null;

  const closeMenu = (event) => {
    const menu = event.currentTarget.closest('details');
    if (!menu) return;
    menu.open = false;
    menu.querySelector('summary')?.focus({ preventScroll: true });
  };

  const copyLink = async (event) => {
    closeMenu(event);
    const copied = await copyTextWithFallback(productUrl);
    if (copied) toast.success('Enlace del producto copiado.');
    else toast.error('No se pudo copiar el enlace en este dispositivo.');
  };

  const nativeShare = async (event) => {
    if (typeof globalThis.navigator?.share !== 'function') return;
    closeMenu(event);
    try {
      await globalThis.navigator.share({ title, text: message.replace(`\n${productUrl}`, ''), url: productUrl });
    } catch (error) {
      if (error?.name !== 'AbortError') toast.error('No se pudo compartir el producto.');
    }
  };

  return (
    <details className="product-share-menu" onKeyDown={(event) => {
      if (event.key !== 'Escape' || !event.currentTarget.open) return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu(event);
    }}>
      <summary className="ui-button ui-button--secondary" aria-label={`${label} ${title}`}>
        <Share2 size={16} aria-hidden="true" />
        <span>{label}</span>
      </summary>
      <div className="product-share-menu__actions" role="group" aria-label={`Compartir ${title}`}>
        <button type="button" onClick={copyLink}>
          <Copy size={16} aria-hidden="true" /><span>Copiar enlace</span>
        </button>
        <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" onClick={closeMenu}>
          <MessageCircle size={16} aria-hidden="true" /><span>WhatsApp</span>
        </a>
        {typeof globalThis.navigator !== 'undefined' && typeof globalThis.navigator.share === 'function' ? (
          <button type="button" onClick={nativeShare}>
            <Share2 size={16} aria-hidden="true" /><span>Compartir</span>
          </button>
        ) : null}
      </div>
    </details>
  );
}
