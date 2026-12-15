import { useRef, useState } from 'react';
import { Copy, Download, MessageCircle, Share2, Smartphone } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  buildPublicProductStatusImageUrl,
  buildPublicSharedProductUrl,
  slugifyPublicProductName,
} from '../../config/publicOrigins';
import { copyTextWithFallback } from '../../utils/copyTextWithFallback';
import './ProductShareMenu.css';

const SHARE_REVISION_PATTERN = /^[a-f0-9]{24}$/u;
const SHARE_CODE_PATTERN = /^[A-Za-z0-9_-]{14}$/u;
const MAX_STATUS_IMAGE_BYTES = 8 * 1024 * 1024;

function downloadStatusImage(blob, fileName) {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  globalThis.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
}

export default function ProductShareMenu({
  product,
  slug,
  storeName = '',
  enabled = false,
  label = 'Compartir'
}) {
  const menuRef = useRef(null);
  const [preparingStatus, setPreparingStatus] = useState(false);
  const shareRevision = typeof product?.shareRevision === 'string'
    ? product.shareRevision.trim().toLowerCase()
    : '';
  const shareCode = typeof product?.shareCode === 'string' ? product.shareCode.trim() : '';
  let productUrl = '';
  let statusImageUrl = '';
  if (
    enabled
    && product?.isPublished !== false
    && product?.id
    && slug
    && SHARE_REVISION_PATTERN.test(shareRevision)
    && SHARE_CODE_PATTERN.test(shareCode)
  ) {
    try {
      const title = String(product?.name || product?.publicName || 'Producto').trim();
      productUrl = buildPublicSharedProductUrl(slug, title, shareCode);
      statusImageUrl = buildPublicProductStatusImageUrl(slug, shareCode, shareRevision);
    } catch {
      productUrl = '';
      statusImageUrl = '';
    }
  }

  const title = String(product?.name || product?.publicName || 'Producto').trim();
  const whatsappUrl = productUrl
    ? `https://wa.me/?text=${encodeURIComponent(productUrl)}`
    : '';
  const nativeShareAvailable = typeof globalThis.navigator?.share === 'function';

  if (!productUrl) return null;

  const closeMenu = () => {
    const menu = menuRef.current;
    if (!menu) return;
    menu.open = false;
    menu.querySelector('summary')?.focus({ preventScroll: true });
  };

  const copyLink = async () => {
    closeMenu();
    const copied = await copyTextWithFallback(productUrl);
    if (copied) toast.success('Enlace corto del producto copiado.');
    else toast.error('No se pudo copiar el enlace en este dispositivo.');
  };

  const nativeShare = async () => {
    if (!nativeShareAvailable) return;
    closeMenu();
    try {
      await globalThis.navigator.share({ url: productUrl });
    } catch (error) {
      if (error?.name !== 'AbortError') toast.error('No se pudo compartir el producto.');
    }
  };

  const shareStatus = async () => {
    if (preparingStatus) return;
    setPreparingStatus(true);
    try {
      const response = await fetch(statusImageUrl, { credentials: 'omit' });
      if (!response.ok || !/^image\/png(?:;|$)/iu.test(response.headers.get('content-type') || '')) {
        throw new Error('STATUS_IMAGE_UNAVAILABLE');
      }
      const blob = await response.blob();
      if (!blob.size || blob.size > MAX_STATUS_IMAGE_BYTES) {
        throw new Error('STATUS_IMAGE_INVALID');
      }

      const fileName = `${slugifyPublicProductName(title)}-estado.png`;
      const file = typeof File === 'function'
        ? new File([blob], fileName, { type: 'image/png' })
        : null;
      const shareData = file ? {
        files: [file],
        title: `${title} | ${storeName || 'Tienda en línea'}`,
        text: productUrl,
      } : null;
      let canShareFile = Boolean(file && nativeShareAvailable);
      if (canShareFile && typeof globalThis.navigator.canShare === 'function') {
        try {
          canShareFile = globalThis.navigator.canShare({ files: shareData.files });
        } catch {
          canShareFile = false;
        }
      }

      if (canShareFile) {
        closeMenu();
        try {
          await globalThis.navigator.share(shareData);
          toast.success('En la hoja de compartir, elige WhatsApp y luego «Mi estado».');
          return;
        } catch (error) {
          if (error?.name === 'AbortError') return;
          downloadStatusImage(blob, fileName);
          toast.success('Tarjeta descargada. Ábrela en WhatsApp y elige «Mi estado».');
          return;
        }
      }

      downloadStatusImage(blob, fileName);
      closeMenu();
      toast.success('Tarjeta descargada. Ábrela en WhatsApp y elige «Mi estado».');
    } catch {
      closeMenu();
      toast.error('No pudimos preparar la tarjeta para Estado. Intenta nuevamente.');
    } finally {
      setPreparingStatus(false);
    }
  };

  return (
    <details ref={menuRef} className="product-share-menu" onKeyDown={(event) => {
      if (event.key !== 'Escape' || !event.currentTarget.open) return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    }}>
      <summary className="ui-button ui-button--secondary" aria-label={`${label} ${title}`}>
        <Share2 size={16} aria-hidden="true" />
        <span>{label}</span>
      </summary>
      <div className="product-share-menu__panel">
        <div className="product-share-menu__actions" role="group" aria-label={`Compartir ${title}`}>
          <button type="button" onClick={() => { void copyLink(); }}>
            <Copy size={15} aria-hidden="true" /> <span>Copiar enlace corto</span>
          </button>
          <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" onClick={closeMenu}>
            <MessageCircle size={15} aria-hidden="true" /> <span>WhatsApp · chat</span>
          </a>
          <button type="button" onClick={() => { void shareStatus(); }} disabled={preparingStatus}>
            {preparingStatus
              ? <Download className="product-share-menu__spin" size={15} aria-hidden="true" />
              : <Smartphone size={15} aria-hidden="true" />}
            <span>{preparingStatus ? 'Preparando tarjeta…' : 'Estado de WhatsApp'}</span>
          </button>
          {nativeShareAvailable ? (
            <button type="button" onClick={() => { void nativeShare(); }}>
              <Share2 size={15} aria-hidden="true" /> <span>Compartir…</span>
            </button>
          ) : null}
        </div>
        <p className="product-share-menu__hint">
          El chat envía solo el enlace para que WhatsApp cargue la vista previa. Para Estado, preparamos una imagen vertical.
        </p>
      </div>
    </details>
  );
}
