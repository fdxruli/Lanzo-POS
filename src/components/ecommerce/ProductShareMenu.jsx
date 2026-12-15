import { useRef, useState } from 'react';
import { Copy, Download, MessageCircle, Share2, Smartphone } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  buildPublicProductStatusImageUrl,
  buildPublicSharedProductUrl,
  slugifyPublicProductName,
} from '../../config/publicProductShare';
import { copyTextWithFallback } from '../../utils/copyTextWithFallback';
import './ProductShareMenu.css';

const SHARE_REVISION_PATTERN = /^[a-f0-9]{24}$/u;
const SHARE_CODE_PATTERN = /^[A-Za-z0-9_-]{14}$/u;
const MAX_STATUS_IMAGE_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
  return true;
}

export default function ProductShareMenu({
  product,
  slug,
  storeName = '',
  enabled = false,
  label = 'Compartir'
}) {
  const menuRef = useRef(null);
  const preparingStatusRef = useRef(false);
  const sharingStatusRef = useRef(false);
  const downloadingStatusRef = useRef(false);
  const copyingStatusRef = useRef(false);
  const [preparingStatus, setPreparingStatus] = useState(false);
  const [sharingStatus, setSharingStatus] = useState(false);
  const [downloadingStatus, setDownloadingStatus] = useState(false);
  const [copyingStatus, setCopyingStatus] = useState(false);
  const [preparedStatus, setPreparedStatus] = useState(null);
  const [statusNotice, setStatusNotice] = useState(null);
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
  const statusImageUrlRef = useRef(statusImageUrl);
  statusImageUrlRef.current = statusImageUrl;
  const readyStatus = preparedStatus?.sourceUrl === statusImageUrl ? preparedStatus : null;
  const currentStatusNotice = preparedStatus && preparedStatus.sourceUrl !== statusImageUrl
    ? null
    : statusNotice;
  const statusBusy = preparingStatus || sharingStatus;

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

  const downloadPreparedStatusAsset = (status, noticeText) => {
    try {
      downloadStatusImage(status.blob, status.fileName);
      setStatusNotice({ kind: 'info', text: noticeText });
      return true;
    } catch {
      setStatusNotice({ kind: 'error', text: 'No se pudo iniciar la descarga de la tarjeta.' });
      return false;
    }
  };

  const sharePreparedStatus = async (status, { automaticFallback = false } = {}) => {
    if (!status?.canShareFile || !status.file || sharingStatusRef.current) return;
    if (status.sourceUrl !== statusImageUrlRef.current) return;
    sharingStatusRef.current = true;
    setSharingStatus(true);
    setStatusNotice(null);
    try {
      await globalThis.navigator.share({
        files: [status.file],
        title: `${title} | ${storeName || 'Tienda en línea'}`,
        text: productUrl,
      });
      setStatusNotice({
        kind: 'info',
        text: 'La hoja de compartir se cerró. Confirma en WhatsApp si el Estado quedó publicado.',
      });
    } catch (error) {
      if (error?.name === 'AbortError') {
        setStatusNotice({ kind: 'info', text: 'Cancelaste la compartición. La tarjeta sigue lista.' });
      } else if (error instanceof TypeError) {
        setPreparedStatus((current) => current?.sourceUrl === status.sourceUrl
          ? { ...current, canShareFile: false }
          : current);
        if (automaticFallback) {
          downloadPreparedStatusAsset(
            status,
            'El navegador no aceptó compartir el archivo. Si no ves la descarga, usa “Descargar tarjeta PNG”.',
          );
        } else {
          setStatusNotice({ kind: 'info', text: 'Este navegador no aceptó el archivo. Descarga la tarjeta y publícala desde WhatsApp.' });
        }
      } else if (error?.name === 'NotAllowedError') {
        if (automaticFallback) {
          downloadPreparedStatusAsset(
            status,
            'El navegador bloqueó la hoja de compartir. Puedes volver a intentarlo o usar “Descargar tarjeta PNG”.',
          );
        } else {
          setStatusNotice({ kind: 'error', text: 'El navegador bloqueó la hoja de compartir. Puedes descargar la tarjeta o volver a intentarlo.' });
        }
      } else {
        if (automaticFallback) {
          downloadPreparedStatusAsset(
            status,
            'No se pudo abrir la hoja de compartir. Si no ves la descarga, usa “Descargar tarjeta PNG”.',
          );
        } else {
          setStatusNotice({ kind: 'error', text: 'No se pudo compartir la tarjeta. Sigue disponible para descargar.' });
        }
      }
    } finally {
      sharingStatusRef.current = false;
      setSharingStatus(false);
    }
  };

  const generateStatus = async ({ handoff = false } = {}) => {
    const sourceUrl = statusImageUrl;
    if (preparingStatusRef.current || !sourceUrl) return;
    preparingStatusRef.current = true;
    setPreparingStatus(true);
    if (!readyStatus) setPreparedStatus(null);
    setStatusNotice(null);
    try {
      const response = await fetch(sourceUrl, { credentials: 'omit' });
      if (!response.ok || !/^image\/png(?:;|$)/iu.test(response.headers.get('content-type') || '')) {
        throw new Error('STATUS_IMAGE_UNAVAILABLE');
      }
      const blob = await response.blob();
      if (!blob.size || blob.size > MAX_STATUS_IMAGE_BYTES) {
        throw new Error('STATUS_IMAGE_INVALID');
      }
      const signature = new Uint8Array(await blob.slice(0, PNG_SIGNATURE.length).arrayBuffer());
      if (signature.length !== PNG_SIGNATURE.length
        || signature.some((byte, index) => byte !== PNG_SIGNATURE[index])) {
        throw new Error('STATUS_IMAGE_INVALID');
      }

      const fileName = `${slugifyPublicProductName(title)}-estado.png`;
      const file = typeof File === 'function'
        ? new File([blob], fileName, { type: 'image/png' })
        : null;
      let canShareFile = Boolean(
        file
        && nativeShareAvailable
        && typeof globalThis.navigator.canShare === 'function',
      );
      if (canShareFile) {
        try {
          canShareFile = globalThis.navigator.canShare({ files: [file] }) === true;
        } catch {
          canShareFile = false;
        }
      }

      if (statusImageUrlRef.current !== sourceUrl) return;
      const prepared = { blob, file, fileName, canShareFile, sourceUrl };
      setPreparedStatus(prepared);
      if (!handoff) {
        setStatusNotice({ kind: 'ready', text: 'Tarjeta regenerada. Puedes volver a compartirla o descargarla.' });
      } else if (canShareFile) {
        await sharePreparedStatus(prepared, { automaticFallback: true });
      } else {
        downloadPreparedStatusAsset(
          prepared,
          'Este navegador no comparte archivos desde la página. Si no ves la descarga, usa “Descargar tarjeta PNG”.',
        );
      }
    } catch (error) {
      setStatusNotice({
        kind: 'error',
        text: error?.message === 'STATUS_IMAGE_UNAVAILABLE'
          ? 'No pudimos obtener la tarjeta. El producto puede haber cambiado o ya no estar habilitado para compartir.'
          : 'No pudimos preparar una tarjeta PNG válida. Intenta nuevamente.',
      });
    } finally {
      preparingStatusRef.current = false;
      setPreparingStatus(false);
    }
  };

  const downloadPreparedStatus = () => {
    if (!readyStatus || downloadingStatusRef.current) return;
    downloadingStatusRef.current = true;
    setDownloadingStatus(true);
    try {
      downloadPreparedStatusAsset(
        readyStatus,
        'Se inició la descarga. Confirma que la PNG se guardó y súbela a Estado desde WhatsApp.',
      );
    } finally {
      globalThis.setTimeout(() => {
        downloadingStatusRef.current = false;
        setDownloadingStatus(false);
      }, 1_000);
    }
  };

  const copyStatusLink = async () => {
    if (copyingStatusRef.current) return;
    copyingStatusRef.current = true;
    setCopyingStatus(true);
    try {
      const copied = await copyTextWithFallback(productUrl);
      if (copied) {
        setStatusNotice({ kind: 'ready', text: 'Enlace corto copiado. Puedes añadirlo en WhatsApp con el sticker de enlace.' });
        toast.success('Enlace corto del producto copiado.');
      } else {
        setStatusNotice({ kind: 'error', text: 'No se pudo copiar el enlace en este dispositivo.' });
        toast.error('No se pudo copiar el enlace en este dispositivo.');
      }
    } finally {
      copyingStatusRef.current = false;
      setCopyingStatus(false);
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
          {!readyStatus ? (
            <button
              type="button"
              onClick={() => { void generateStatus({ handoff: true }); }}
              disabled={preparingStatus}
            >
              {preparingStatus
                ? <Download className="product-share-menu__spin" size={15} aria-hidden="true" />
                : <Smartphone size={15} aria-hidden="true" />}
              <span>{preparingStatus ? 'Preparando tarjeta…' : 'Compartir en Estado'}</span>
            </button>
          ) : null}
          {nativeShareAvailable ? (
            <button type="button" onClick={() => { void nativeShare(); }}>
              <Share2 size={15} aria-hidden="true" /> <span>Compartir…</span>
            </button>
          ) : null}
        </div>
        {readyStatus ? (
          <div className="product-share-menu__actions product-share-menu__status-actions" role="group" aria-label="Acciones para Estado de WhatsApp">
            {readyStatus.canShareFile ? (
              <button
                type="button"
                onClick={() => { void sharePreparedStatus(readyStatus); }}
                disabled={statusBusy}
              >
                <Share2 size={15} aria-hidden="true" />
                <span>{sharingStatus ? 'Compartiendo…' : 'Reintentar compartir en Estado'}</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={downloadPreparedStatus}
              disabled={statusBusy || downloadingStatus}
            >
              <Download size={15} aria-hidden="true" />
              <span>{downloadingStatus ? 'Descargando PNG…' : 'Descargar tarjeta PNG'}</span>
            </button>
            <button
              type="button"
              onClick={() => { void generateStatus(); }}
              disabled={statusBusy}
            >
              {preparingStatus
                ? <Download className="product-share-menu__spin" size={15} aria-hidden="true" />
                : <Smartphone size={15} aria-hidden="true" />}
              <span>{preparingStatus ? 'Regenerando tarjeta…' : 'Regenerar tarjeta'}</span>
            </button>
            <button type="button" onClick={() => { void copyStatusLink(); }} disabled={copyingStatus || statusBusy}>
              <Copy size={15} aria-hidden="true" />
              <span>{copyingStatus ? 'Copiando enlace…' : 'Copiar enlace para Estado'}</span>
            </button>
          </div>
        ) : null}
        {currentStatusNotice ? (
          <p
            className={`product-share-menu__hint product-share-menu__notice--${currentStatusNotice.kind}`}
            role={currentStatusNotice.kind === 'error' ? 'alert' : 'status'}
            aria-live="polite"
          >
            {currentStatusNotice.text}
          </p>
        ) : null}
        <p className="product-share-menu__hint">
          El chat envía solo la URL corta. Al elegir Estado generamos la tarjeta vertical y abrimos compartir; si el navegador no puede compartir el archivo, la descargamos para publicarla desde WhatsApp.
        </p>
      </div>
    </details>
  );
}
