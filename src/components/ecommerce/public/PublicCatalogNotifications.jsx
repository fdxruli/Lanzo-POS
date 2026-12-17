import { useEffect, useMemo, useRef } from 'react';
import toast from 'react-hot-toast';
import { buildEcommerceSiteDesignStyle } from '../../../utils/ecommercePortalTheme';

const CATALOG_TOAST_ID = 'public-store-catalog-status';
const CATALOG_TOAST_DELAY_MS = 650;
const CATALOG_RESULT_DURATION_MS = 1_800;
const CATALOG_ERROR_DURATION_MS = 5_000;

const getReducedMotionStyle = () => (
  typeof window !== 'undefined'
  && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ? { animation: 'none', transition: 'none' }
    : undefined
);

function CatalogToast({ kind, style }) {
  const copy = kind === 'loading'
    ? ['Actualizando…', '']
    : kind === 'error'
      ? ['No se pudo actualizar el catálogo.', 'El checkout seguirá bloqueado hasta validar precios y disponibilidad.']
      : ['Catálogo al día', ''];

  return (
    <div
      className={`public-catalog-toast public-catalog-toast--${kind}`}
      style={style}
      role={kind === 'error' ? 'alert' : 'status'}
      aria-live={kind === 'error' ? 'assertive' : 'polite'}
    >
      <span className="public-catalog-toast__indicator" aria-hidden="true" />
      <span className="public-catalog-toast__copy">
        <strong>{copy[0]}</strong>
        <span>{copy[1]}</span>
      </span>
    </div>
  );
}

function showCatalogToast(kind, style, duration) {
  toast.custom(
    () => <CatalogToast kind={kind} style={style} />,
    {
      id: CATALOG_TOAST_ID,
      duration,
      position: 'top-right',
      ariaProps: { role: 'status', 'aria-live': 'polite' },
      style: getReducedMotionStyle()
    }
  );
}

function PublicCatalogNotifications({
  refreshing,
  validated,
  refreshError,
  offline,
  online,
  siteDocument
}) {
  const designStyle = useMemo(() => buildEcommerceSiteDesignStyle({
    theme: siteDocument?.global?.appearance?.theme,
    templateCode: siteDocument?.global?.appearance?.templateCode,
    density: siteDocument?.global?.density,
    contentWidth: siteDocument?.global?.contentWidth
  }), [siteDocument]);
  const designStyleRef = useRef(designStyle);
  const refreshStartedRef = useRef(false);
  const loadingToastShownRef = useRef(false);
  const announcedErrorRef = useRef(null);

  useEffect(() => {
    designStyleRef.current = designStyle;
  }, [designStyle]);

  useEffect(() => {
    if (!refreshing) return undefined;

    refreshStartedRef.current = true;
    loadingToastShownRef.current = false;
    announcedErrorRef.current = null;
    toast.dismiss(CATALOG_TOAST_ID);

    const timer = window.setTimeout(() => {
      loadingToastShownRef.current = true;
      showCatalogToast('loading', designStyleRef.current, Infinity);
    }, CATALOG_TOAST_DELAY_MS);

    return () => window.clearTimeout(timer);
  }, [refreshing]);

  useEffect(() => {
    if (refreshing) return;

    const completedRefresh = refreshStartedRef.current;
    const loadingWasShown = loadingToastShownRef.current;
    refreshStartedRef.current = false;
    loadingToastShownRef.current = false;

    if (refreshError && refreshError !== announcedErrorRef.current) {
      announcedErrorRef.current = refreshError;
      showCatalogToast('error', designStyleRef.current, CATALOG_ERROR_DURATION_MS);
      return;
    }

    announcedErrorRef.current = null;
    if (completedRefresh && loadingWasShown && validated && !offline && online) {
      showCatalogToast('success', designStyleRef.current, CATALOG_RESULT_DURATION_MS);
    } else if (completedRefresh) {
      toast.dismiss(CATALOG_TOAST_ID);
    }
  }, [refreshError, refreshing, validated, offline, online]);

  useEffect(() => () => {
    toast.dismiss(CATALOG_TOAST_ID);
  }, []);

  return null;
}

export default PublicCatalogNotifications;
