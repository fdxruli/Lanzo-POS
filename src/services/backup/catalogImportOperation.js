import { registerAdminUpdateBlocker } from '../../pwa/adminUpdateSafety';

let activeOperation = null;
let pendingConfirmation = null;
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

/**
 * Reserves the import confirmation synchronously without registering unload or
 * update blockers. A confirmed reservation can be promoted to the protected
 * operation; canceling/replacing the prompt releases only this reservation.
 */
export const reserveCatalogImportConfirmation = () => {
  if (activeOperation || pendingConfirmation) return null;

  const id = ++nextOperationId;
  pendingConfirmation = { id };
  let released = false;
  let started = false;

  return {
    start({ productCount = null } = {}) {
      if (
        released
        || started
        || pendingConfirmation?.id !== id
        || activeOperation
      ) return null;

      started = true;
      pendingConfirmation = null;
      return beginCatalogImportOperation({ productCount });
    },
    release() {
      if (released) return;
      released = true;
      if (!started && pendingConfirmation?.id === id) pendingConfirmation = null;
    }
  };
};

export const beginCatalogImportOperationAfterConfirmation = async ({
  confirm,
  assertAuthorized = () => {},
  productCount = null
}) => {
  const reservation = reserveCatalogImportConfirmation();
  if (!reservation) return null;

  try {
    if (!(await confirm())) return null;
    assertAuthorized();
    return reservation.start({ productCount });
  } finally {
    reservation.release();
  }
};

export const beginCatalogImportOperation = ({ productCount = null } = {}) => {
  if (activeOperation || pendingConfirmation) return null;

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
