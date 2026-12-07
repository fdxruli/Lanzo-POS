import { useCallback, useEffect, useRef, useState } from 'react';
import { useActorRuntimeSnapshot } from '../services/auth/useActorRuntimeSnapshot';
import { captureActiveTenantWorkerContext, isActiveTenantWorkerContext } from '../services/tenant/tenantWorkerContext';
import { subscribeProductCatalogEvents } from '../services/products/productCatalogEvents';
import { laboratoryRepository } from '../services/pharmacy/laboratoryRepository';

const actorIdentityOf = (actor = {}) => JSON.stringify([
  actor.status, actor.actorKey, actor.sessionId, actor.generation,
  actor.tenant?.opaqueId, actor.tenant?.databaseName, actor.tenant?.generation
]);

const activeTenantIdentity = () => {
  try {
    const context = captureActiveTenantWorkerContext();
    return JSON.stringify([context.databaseName, context.generation, [...context.tenantAliases].sort()]);
  } catch {
    return 'tenant-unavailable';
  }
};

/** Read the tenant-scoped laboratory catalog and keep it current with sync events. */
export default function usePharmacyLaboratoryCatalog(enabled = true) {
  const actor = useActorRuntimeSnapshot();
  const actorIdentity = JSON.stringify([actorIdentityOf(actor), activeTenantIdentity()]);
  const requestId = useRef(0);
  const [snapshot, setSnapshot] = useState({ identity: null, rows: [], loading: true, error: false });

  const refresh = useCallback(async () => {
    const currentRequest = ++requestId.current;
    const identity = actorIdentity;
    if (!enabled) {
      setSnapshot({ identity, rows: [], loading: false, error: false });
      return [];
    }

    let tenantContext;
    try {
      tenantContext = captureActiveTenantWorkerContext();
      const rows = await laboratoryRepository.list({ includeArchived: true });
      if (currentRequest !== requestId.current || !isActiveTenantWorkerContext(tenantContext)) return [];
      setSnapshot({ identity, rows, loading: false, error: false });
      return rows;
    } catch {
      if (currentRequest === requestId.current
          && (!tenantContext || isActiveTenantWorkerContext(tenantContext))) {
        setSnapshot({ identity, rows: [], loading: false, error: true });
      }
      return [];
    }
  }, [actorIdentity, enabled]);

  useEffect(() => {
    if (!enabled) {
      void refresh();
      return undefined;
    }

    let active = true;
    const reload = () => {
      if (active) void refresh();
    };
    void refresh();
    const unsubscribe = subscribeProductCatalogEvents(reload);
    globalThis.addEventListener?.('focus', reload);
    return () => {
      active = false;
      requestId.current += 1;
      unsubscribe();
      globalThis.removeEventListener?.('focus', reload);
    };
  }, [enabled, refresh]);

  const current = snapshot.identity === actorIdentity;
  return {
    rows: current ? snapshot.rows : [],
    loading: !current || snapshot.loading,
    error: current && snapshot.error,
    identity: actorIdentity,
    refresh
  };
}
