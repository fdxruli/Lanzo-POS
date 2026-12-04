// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  actor: { status: 'ready', actorKey: 'tenant-a', sessionId: 'session-a', generation: 1 },
  tenant: { key: 'tenant-a' },
  listeners: new Set(),
  list: vi.fn()
}));

vi.mock('../../services/auth/useActorRuntimeSnapshot', () => ({
  useActorRuntimeSnapshot: () => harness.actor
}));
vi.mock('../../services/tenant/tenantWorkerContext', () => ({
  captureActiveTenantWorkerContext: () => harness.tenant,
  isActiveTenantWorkerContext: (context) => context === harness.tenant
}));
vi.mock('../../services/products/productCatalogEvents', () => ({
  subscribeProductCatalogEvents: (listener) => {
    harness.listeners.add(listener);
    return () => harness.listeners.delete(listener);
  }
}));
vi.mock('../../services/pharmacy/laboratoryRepository', () => ({
  laboratoryRepository: { list: harness.list }
}));

import usePharmacyLaboratoryCatalog from '../usePharmacyLaboratoryCatalog';

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

describe('usePharmacyLaboratoryCatalog', () => {
  beforeEach(() => {
    harness.actor = { status: 'ready', actorKey: 'tenant-a', sessionId: 'session-a', generation: 1 };
    harness.tenant = { key: 'tenant-a' };
    harness.listeners.clear();
    harness.list.mockReset();
  });

  it('refreshes the tenant catalog after a product catalog synchronization event', async () => {
    harness.list
      .mockResolvedValueOnce([{ id: 'lab-1', name: 'Pisa' }])
      .mockResolvedValueOnce([{ id: 'lab-1', name: 'Pisa Renombrado' }]);
    const { result, unmount } = renderHook(() => usePharmacyLaboratoryCatalog());

    await waitFor(() => expect(result.current.rows[0]?.name).toBe('Pisa'));
    act(() => [...harness.listeners][0]?.());
    await waitFor(() => expect(result.current.rows[0]?.name).toBe('Pisa Renombrado'));
    expect(harness.list).toHaveBeenCalledTimes(2);
    unmount();
    expect(harness.listeners.size).toBe(0);
  });

  it('discards a pending response when the actor and tenant change', async () => {
    const oldRead = deferred();
    const newRead = deferred();
    harness.list.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    const { result, rerender } = renderHook(() => usePharmacyLaboratoryCatalog());
    await waitFor(() => expect(harness.list).toHaveBeenCalledTimes(1));

    harness.actor = { status: 'ready', actorKey: 'tenant-b', sessionId: 'session-b', generation: 2 };
    harness.tenant = { key: 'tenant-b' };
    rerender();
    await waitFor(() => expect(harness.list).toHaveBeenCalledTimes(2));

    await act(async () => oldRead.resolve([{ id: 'private-a', name: 'Tenant A' }]));
    expect(result.current.rows).toEqual([]);
    await act(async () => newRead.resolve([{ id: 'private-b', name: 'Tenant B' }]));
    await waitFor(() => expect(result.current.rows).toEqual([{ id: 'private-b', name: 'Tenant B' }]));
  });
});
