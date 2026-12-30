import { Share2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { buildPublicSharedProductUrl, buildProductPromotionalMessage } from '../../../config/publicProductShare';
import { copyTextWithFallback } from '../../../utils/copyTextWithFallback';

export default function PublicProductShareButton({ product, slug, enabled }) {
  const code = String(product?.shareCode ?? '').trim();
  const revision = String(product?.shareRevision ?? '').trim().toLowerCase();
  if (!enabled || !product?.id || product.isPublished === false || !slug
    || !/^[A-Za-z0-9_-]{14}$/u.test(code) || !/^[a-f0-9]{24}$/u.test(revision)) return null;
  let url;
  try {
    url = buildPublicSharedProductUrl(slug, product.name || product.publicName || 'Producto', code);
  } catch {
    return null;
  }
  const copy = async (event) => {
    const button = event.currentTarget;
    const copied = await copyTextWithFallback(buildProductPromotionalMessage(product, url, { context: 'store' }));
    if (button.isConnected) button.focus({ preventScroll: true });
    if (copied) toast.success('Mensaje copiado.');
    else toast.error('No se pudo copiar el mensaje en este dispositivo.');
  };
  return <button type="button" className="public-icon-button" aria-label={`Compartir ${product.name || product.publicName || 'Producto'}`} onClick={copy}>
    <Share2 size={20} aria-hidden="true" />
  </button>;
}
