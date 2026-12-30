import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { useDismissibleHistoryLayer } from '../../hooks/useDismissibleHistoryLayer';
import { useCatalogImportOperation } from '../../hooks/useCatalogImportOperation';
import { useAppStore } from '../../store/useAppStore';
import './CatalogImportOperationGuard.css';

function CatalogImportOperationGuard({ operation }) {
  const dialogRef = useRef(null);
  const isActive = Boolean(operation);

  useDismissibleHistoryLayer({
    isOpen: isActive,
    onDismiss: () => {},
    layerId: 'catalog-import-operation',
    enabled: isActive,
    dismissible: false
  });

  useEffect(() => {
    if (operation?.phase !== 'importing') return undefined;
    const appRoot = document.getElementById('root');
    const previousInertAttribute = appRoot?.getAttribute('inert');
    const previousFocus = document.activeElement;
    if (appRoot) appRoot.setAttribute('inert', '');
    dialogRef.current?.focus();
    return () => {
      if (appRoot) {
        if (previousInertAttribute === null) appRoot.removeAttribute('inert');
        else appRoot.setAttribute('inert', previousInertAttribute);
      }
      if (previousFocus?.isConnected && (!appRoot || !appRoot.hasAttribute('inert'))) previousFocus.focus?.();
    };
  }, [operation?.phase]);

  if (operation?.phase !== 'importing' || typeof document === 'undefined') return null;

  const productCount = Number.isInteger(operation.productCount) && operation.productCount > 0
    ? operation.productCount
    : null;
  const handleKeyDown = (event) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      dialogRef.current?.focus();
    }
  };

  return createPortal(
    <div
      className="ui-modal ui-modal--overlay catalog-import-guard"
      style={{ zIndex: 'var(--z-critical-blocker, 12000)', cursor: 'progress' }}
      onClick={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onKeyDownCapture={handleKeyDown}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <section
        ref={dialogRef}
        className="ui-modal__content ui-modal__content--sm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="catalog-import-guard-title"
        aria-describedby="catalog-import-guard-description"
        aria-busy="true"
        tabIndex={-1}
      >
        <div className="ui-modal__header" style={{ justifyContent: 'flex-start', alignItems: 'center' }}>
          <span className="ui-spinner ui-spinner--sm catalog-import-guard__spinner" aria-hidden="true" />
          <h2 id="catalog-import-guard-title" className="ui-modal__title">Importando catálogo</h2>
        </div>
        <div
          id="catalog-import-guard-description"
          className="ui-modal__body"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          <p>Estamos guardando tus productos de forma segura.</p>
          {productCount && <p>{productCount} productos se están procesando.</p>}
          <p>No cierres la aplicación, recargues la página ni cambies de sección hasta finalizar.</p>
        </div>
      </section>
    </div>,
    document.body
  );
}

export default function NavigationGuard() {
  const hasItems = useActiveOrders((state) => (
    state.currentOrderId
      ? (state.activeOrders.get(state.currentOrderId)?.items?.length ?? 0) > 0
      : false
  ));
  const isBackupLoading = useAppStore((state) => state.isBackupLoading);
  const catalogImportOperation = useCatalogImportOperation();

  useEffect(() => {
    const handleBeforeUnload = (e) => {
      // Si hay productos en el carrito, activar la alerta del navegador
      if (hasItems || isBackupLoading) {
        e.preventDefault();
        e.returnValue = ''; // Estándar para Chrome/Edge
        return ''; // Estándar para otros
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [hasItems, isBackupLoading]);

  return <CatalogImportOperationGuard operation={catalogImportOperation} />;
}
