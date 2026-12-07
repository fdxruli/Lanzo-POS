import { registerAdminUpdateBlocker } from '../../pwa/adminUpdateSafety';

let activeOperation = null;
let nextOperationId = 0;
const listeners = new Set();

const notify = () => listeners.forEach((listener) => {
  try { listener(); } catch { /* UI observers cannot own operation state. */ }
});

export const getCatalogImportOperation = () => activeOperation;

export const subscribeCatalogImportOperation = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const beginCatalogImportOperation = ({ productCount = null } = {}) => {
  if (activeOperation) return null;

  const id = ++nextOperationId;
  const operation = Object.freeze({ id, phase: 'confirming', productCount });
  const releaseUpdateBlocker = registerAdminUpdateBlocker(
    'Importación de catálogo en curso. Espera a que finalice antes de actualizar.'
  );
  let released = false;

  const handleBeforeUnload = (event) => {
    event.preventDefault();
    event.returnValue = '';
    return '';
  };

  if (typeof window !== 'undefined') window.addEventListener('beforeunload', handleBeforeUnload);
  activeOperation = operation;
  notify();

  return {
    update({ phase = 'importing', productCount: nextProductCount = null } = {}) {
      if (released || activeOperation?.id !== id) return false;
      activeOperation = Object.freeze({ id, phase, productCount: nextProductCount });
      notify();
      return true;
    },
    release() {
      if (released) return;
      released = true;
      if (typeof window !== 'undefined') window.removeEventListener('beforeunload', handleBeforeUnload);
      releaseUpdateBlocker();
      if (activeOperation?.id === id) {
        activeOperation = null;
        notify();
      }
    }
  };
};
