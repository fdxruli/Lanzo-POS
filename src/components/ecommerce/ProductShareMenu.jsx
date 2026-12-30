import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Copy, Download, MessageCircle, FileText, Share2, Smartphone } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  buildPublicProductStatusImageUrl,
  buildProductPromotionalMessage,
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

export default function ProductShareMenu(props) {
  const { product, slug, enabled } = props;
  const identity = JSON.stringify([product?.id, slug, product?.shareCode, product?.shareRevision, product?.isPublished, enabled]);
  return <ProductShareMenuContent key={identity} {...props} />;
}

function ProductShareMenuContent({
  product,
  slug,
  storeName = '',
  enabled = false,
  context = 'admin',
  label = 'Compartir'
}) {
  const menuRef = useRef(null);
  const activeRef = useRef(true);
  const menuSessionRef = useRef(0);
  const statusPanelId = useId();
  const copyPanelId = useId();
  const [statusExpanded, setStatusExpanded] = useState(false);
  const [copyExpanded, setCopyExpanded] = useState(false);
  useEffect(() => {
    activeRef.current = true;
    return () => { activeRef.current = false; };
  }, []);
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
  const promotionalMessage = buildProductPromotionalMessage(product, productUrl, { context });
  const whatsappUrl = productUrl
    ? `https://wa.me/?text=${encodeURIComponent(promotionalMessage)}`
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
    menuSessionRef.current += 1;
    setCopyExpanded(false);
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
    if (!nativeShareAvailable) {
      setCopyExpanded(true);
      return;
    }
    try {
      await globalThis.navigator.share({ text: buildProductPromotionalMessage(product, productUrl, { whatsapp: false, context }) });
      closeMenu();
    } catch (error) {
      if (error?.name !== 'AbortError') setCopyExpanded(true);
    }
  };

  const copyMessage = async () => {
    closeMenu();
    const copied = await copyTextWithFallback(promotionalMessage);
    if (copied) toast.success(context === 'store' ? 'Mensaje copiado.' : 'Mensaje promocional copiado.');
    else toast.error('No se pudo copiar el mensaje en este dispositivo.');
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

  const sharePreparedStatus = async (status) => {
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
      if (!activeRef.current) return;
      setStatusNotice({
        kind: 'info',
        text: 'La hoja de compartir se cerró. Confirma en WhatsApp si el Estado quedó publicado.',
      });
    } catch (error) {
      if (!activeRef.current) return;
      if (error?.name === 'AbortError') {
        setStatusNotice({ kind: 'info', text: 'Cancelaste la compartición. La tarjeta sigue lista.' });
      } else if (error instanceof TypeError) {
        setPreparedStatus((current) => current?.sourceUrl === status.sourceUrl
          ? { ...current, canShareFile: false }
          : current);
        setStatusNotice({
          kind: 'info',
          text: 'Este navegador no admite compartir la tarjeta como archivo. Puedes descargarla para publicarla desde WhatsApp.',
        });
      } else if (error?.name === 'NotAllowedError') {
        setStatusNotice({
          kind: 'info',
          text: 'El navegador bloqueó la hoja de compartir. La tarjeta sigue lista; pulsa “Compartir tarjeta” para intentarlo de nuevo.',
        });
      } else {
        setStatusNotice({
          kind: 'error',
          text: 'No se pudo abrir la hoja de compartir. La tarjeta sigue lista para volver a compartirla o descargarla.',
        });
      }
    } finally {
      sharingStatusRef.current = false;
      setSharingStatus(false);
    }
  };

  const generateStatus = async ({ handoff = false } = {}) => {
    const sourceUrl = statusImageUrl;
    const menuSession = menuSessionRef.current;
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

      if (!activeRef.current || statusImageUrlRef.current !== sourceUrl) return;
      const prepared = { blob, file, fileName, canShareFile, sourceUrl };
      setPreparedStatus(prepared);
      if (!handoff) {
        setStatusNotice({ kind: 'ready', text: 'Tarjeta regenerada. Puedes volver a compartirla o descargarla.' });
      } else if (canShareFile && menuRef.current?.open && menuSession === menuSessionRef.current) {
        await sharePreparedStatus(prepared);
      } else if (canShareFile) {
        setStatusNotice({ kind: 'ready', text: 'Tarjeta lista. Pulsa “Compartir tarjeta” para compartirla.' });
      } else {
        setStatusNotice({
          kind: 'info',
          text: 'La tarjeta está lista. Este navegador no admite compartir archivos desde la página; puedes descargarla para publicarla desde WhatsApp.',
        });
      }
    } catch (error) {
      if (!activeRef.current || statusImageUrlRef.current !== sourceUrl) return;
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
    <details ref={menuRef} className="product-share-menu" onToggle={(event) => {
      if (!event.currentTarget.open) setCopyExpanded(false);
    }} onKeyDown={(event) => {
      if (event.key !== 'Escape' || !event.currentTarget.open) return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    }}>
      <summary className="ui-button ui-button--secondary" aria-label={`${label} ${title}`} onClick={() => { if (menuRef.current?.open) { menuSessionRef.current += 1; setCopyExpanded(false); } }}>
        <Share2 size={16} aria-hidden="true" />
        <span>{label}</span>
      </summary>
      <div className="product-share-menu__panel">
        <div className="product-share-menu__actions" role="group" aria-label={`Compartir ${title}`}>
          <div className="product-share-menu__share-row">
            <button type="button" onClick={() => { void nativeShare(); }}>
              <Share2 size={15} aria-hidden="true" /> <span>Compartir…</span>
            </button>
            <button
              type="button"
              className="product-share-menu__options-toggle"
              aria-label="Opciones para compartir"
              aria-expanded={copyExpanded}
              aria-controls={copyPanelId}
              onClick={() => setCopyExpanded((expanded) => !expanded)}
            >
              {copyExpanded ? <ChevronUp size={15} aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
            </button>
          </div>
          <div id={copyPanelId} className="product-share-menu__actions product-share-menu__secondary-actions" role="group" aria-label="Opciones para compartir" hidden={!copyExpanded}>
            <button type="button" onClick={() => { void copyLink(); }}>
              <Copy size={15} aria-hidden="true" /> <span>Copiar enlace corto</span>
            </button>
            <button type="button" onClick={() => { void copyMessage(); }}>
              <FileText size={15} aria-hidden="true" /> <span>{context === 'store' ? 'Copiar mensaje' : 'Copiar mensaje promocional'}</span>
            </button>
          </div>
          <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" onClick={closeMenu}>
            <MessageCircle size={15} aria-hidden="true" /> <span>WhatsApp · Chat</span>
          </a>
          <button
            type="button"
            aria-expanded={statusExpanded}
            aria-controls={statusPanelId}
            onClick={() => {
              if (statusBusy || preparingStatusRef.current || sharingStatusRef.current) return;
              if (statusExpanded) {
                setStatusExpanded(false);
              } else {
                setStatusExpanded(true);
                if (!readyStatus) void generateStatus({ handoff: true });
              }
            }}
            disabled={statusBusy}
          >
            {preparingStatus
              ? <Download className="product-share-menu__spin" size={15} aria-hidden="true" />
              : <Smartphone size={15} aria-hidden="true" />}
            <span>{preparingStatus ? 'Preparando tarjeta…' : 'Compartir en Estado'}</span>
            {statusExpanded ? <ChevronUp className="product-share-menu__chevron" size={15} aria-hidden="true" /> : <ChevronDown className="product-share-menu__chevron" size={15} aria-hidden="true" />}
          </button>
        </div>
        <div id={statusPanelId} hidden={!statusExpanded}>
        {readyStatus ? (
          <div className="product-share-menu__actions product-share-menu__status-actions" role="group" aria-label="Acciones para Estado de WhatsApp">
            {readyStatus.canShareFile ? (
              <button
                className="product-share-menu__status-share-primary"
                type="button"
                onClick={() => { void sharePreparedStatus(readyStatus); }}
                disabled={statusBusy}
              >
                <Share2 size={15} aria-hidden="true" />
                <span>{sharingStatus ? 'Abriendo compartir…' : 'Compartir tarjeta'}</span>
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
        </div>
        <p className="product-share-menu__hint">
          Comparte un mensaje con el enlace del producto o genera una tarjeta para Estado.
        </p>
      </div>
    </details>
  );
}
