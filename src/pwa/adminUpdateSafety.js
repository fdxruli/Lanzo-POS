// Neutral registry: no database, tenant or network imports in the startup shell.
const blockers = new Set();
let activeWrites = 0;
let readCartState = null;
const activityListeners = new Set();

const notifyActivityListeners = () => activityListeners.forEach((listener) => {
  try { listener(); } catch { /* Activity observers must not interfere with writes. */ }
});

export const subscribeAdminUpdateActivity = (listener) => {
  activityListeners.add(listener);
  return () => activityListeners.delete(listener);
};

// POS registers the reader only when loaded. The PWA startup shell must
// not directly import the cart, Dexie or checkout dependencies.
export function setAdminUpdateCartStateReader(reader) {
  readCartState = typeof reader === 'function' ? reader : null;
}
export const getAdminParkedCheckouts = () => readCartState?.().parkedCheckouts || [];

export function getAdminUpdateCartState() {
  if (!readCartState) return { hasOpenCart: false, checkoutLocked: false };
  try {
    const value = readCartState();
    return {
      hasOpenCart: value?.hasOpenCart === true,
      checkoutLocked: value?.checkoutLocked === true
    };
  } catch {
    return { hasOpenCart: false, checkoutLocked: true };
  }
}
export function registerAdminUpdateBlocker(reason) {
  const blocker = { reason };
  blockers.add(blocker);
  notifyActivityListeners();
  return () => {
    if (blockers.delete(blocker)) notifyActivityListeners();
  };
}
export const getAdminUpdateDraftBlockReason = () => [...blockers][0]?.reason || null;
export const hasAdminUpdateWrites = () => activeWrites > 0;

export function installAdminUpdateWriteTracking(database) {
  database.use({
    stack: 'dbcore', name: 'lanzo-update-write-tracking',
    create: down => ({
      ...down,
      transaction(stores, mode, options) {
        const transaction = down.transaction(stores, mode, options);
        if (mode === 'readwrite') {
          activeWrites += 1;
          notifyActivityListeners();
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            activeWrites -= 1;
            notifyActivityListeners();
          };
          transaction.addEventListener('complete', finish, { once: true });
          transaction.addEventListener('abort', finish, { once: true });
        }
        return transaction;
      },
    }),
  });
  return database;
}
