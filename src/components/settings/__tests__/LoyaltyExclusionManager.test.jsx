// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ search: vi.fn(), resolve: vi.fn() }));

vi.mock('../../../services/salesCloud/loyaltyWalletExclusionCatalog', () => ({
  searchLoyaltyExclusionCatalog: (...args) => mocks.search(...args),
  resolveLoyaltyExclusions: (...args) => mocks.resolve(...args)
}));

import LoyaltyExclusionManager from '../LoyaltyExclusionManager';

const emptyIds = () => ({ product: [], category: [], laboratory: [] });
const page = (entityType, items = [], overrides = {}) => ({
  source: 'cloud', verified: true, entityType, query: '', pageSize: 25,
  filters: { categoryId: null, laboratoryId: null, status: null },
  cursorReset: false, items, hasMore: false, nextCursor: null, ...overrides
});
const cloudItem = (id, name, extras = {}) => ({ id, name, status: 'active', selectable: true, ...extras });
const actorHandle = { assertCurrent: vi.fn(() => ({ tenant: { opaqueId: 'tenant-a', databaseName: 'tenant_a', generation: 1 } })) };
const captureSettingsAction = vi.fn(() => actorHandle);

function Harness({ initial = emptyIds(), onChangeSpy = vi.fn(), onAuthorityLost = vi.fn(), readOnly = false }) {
  const [idsByType, setIdsByType] = React.useState(initial);
  const onChange = (type, nextIds, handle) => {
    onChangeSpy(type, nextIds, handle);
    setIdsByType((current) => ({
      ...current,
      [type]: typeof nextIds === 'function' ? nextIds(current[type]) : nextIds
    }));
  };
  return <LoyaltyExclusionManager
    licenseKey="license-a"
    contextKey="tenant-a:license-a:actor-a:g1"
    idsByType={idsByType}
    captureSettingsAction={captureSettingsAction}
    onChange={onChange}
    onAuthorityLost={onAuthorityLost}
    readOnly={readOnly}
  />;
}

function ContextHarness({ contextKey, idsByType = emptyIds() }) {
  const tenant = contextKey.split(':')[0];
  return <LoyaltyExclusionManager
    key={contextKey}
    licenseKey={`license-${tenant}`}
    contextKey={contextKey}
    idsByType={idsByType}
    captureSettingsAction={captureSettingsAction}
    onChange={vi.fn()}
  />;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

beforeEach(() => {
  mocks.resolve.mockImplementation(async ({ idsByType }) => ({
    source: 'cloud', verified: true,
    itemsByType: Object.fromEntries(Object.entries(idsByType).map(([type, ids]) => [type, ids.map((storedId) => ({
      storedId, canonicalId: storedId, name: `Nombre ${storedId}`, status: 'active',
      eligibleForNewExclusion: false, identitySource: 'cloud', reason: null
    }))]))
  }));
  mocks.search.mockImplementation(async ({ entityType }) => page(entityType));
});

describe('LoyaltyExclusionManager', () => {
  it('resolves historical entries in order and removes one duplicate occurrence at a time', async () => {
    const longId = `legacy-${'z'.repeat(900)}`;
    const initial = {
      product: ['archived-id', 'unknown-id', 'pending-id', longId, 'duplicate-id', 'duplicate-id'],
      category: [],
      laboratory: ['lab-alias']
    };
    mocks.resolve.mockResolvedValue({
      source: 'cloud', verified: true,
      itemsByType: {
        product: [
          { storedId: 'archived-id', canonicalId: 'archived-id', name: 'Producto archivado', status: 'archived', identitySource: 'cloud' },
          { storedId: 'unknown-id', canonicalId: null, name: null, status: 'unknown', identitySource: 'unverified' },
          { storedId: 'pending-id', canonicalId: null, name: null, status: 'pending_sync', identitySource: 'unverified' },
          { storedId: longId, canonicalId: null, name: null, status: 'local_only', identitySource: 'unverified' },
          { storedId: 'duplicate-id', canonicalId: 'duplicate-id', name: 'Producto repetido', status: 'inactive', identitySource: 'cloud' },
          { storedId: 'duplicate-id', canonicalId: 'duplicate-id', name: 'Producto repetido', status: 'inactive', identitySource: 'cloud' }
        ],
        category: [],
        laboratory: [{ storedId: 'lab-alias', canonicalId: 'canonical-lab', name: 'Laboratorio canónico', status: 'active', identitySource: 'verified_local_alias' }]
      }
    });
    const onChangeSpy = vi.fn();
    const user = userEvent.setup();
    render(<Harness initial={initial} onChangeSpy={onChangeSpy} />);

    expect(await screen.findByText('Producto archivado')).toBeInTheDocument();
    expect(screen.getByText('Sin confirmar en Cloud')).toBeInTheDocument();
    expect(screen.getByText('Pendiente de sincronizar')).toBeInTheDocument();
    expect(screen.getByText('Solo local')).toBeInTheDocument();
    expect(screen.getByText(longId)).toBeInTheDocument();
    expect(screen.getByText(/el nombre no confirma una exclusión económica efectiva/i)).toBeInTheDocument();
    expect(screen.getByText('canonical-lab')).toBeInTheDocument();
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Productos 6/500');

    await user.click(screen.getByRole('button', { name: 'Retirar ocurrencia 6 de producto Producto repetido' }));
    const removal = onChangeSpy.mock.calls.find(([type]) => type === 'product');
    expect(removal[1](initial.product)).toEqual(['archived-id', 'unknown-id', 'pending-id', longId, 'duplicate-id']);
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Productos 5/500');
  });

  it('searches products, categories and laboratories using Cloud only and combines product filters', async () => {
    const user = userEvent.setup();
    mocks.search.mockImplementation(async ({ entityType, categoryId, laboratoryId }) => {
      if (entityType === 'product') return page('product', [cloudItem('p-1', 'Paracetamol 500 mg', {
        barcode: '750000000001', sku: 'MED-500', presentation: 'Tabletas', activeSubstance: 'Paracetamol',
        category: { id: 'c-1', name: 'Analgésicos', status: 'active' },
        laboratory: { id: 'l-1', name: 'Laboratorio Norte', status: 'active' }
      })], { filters: { categoryId, laboratoryId, status: null } });
      if (entityType === 'category') return page('category', [cloudItem('c-1', 'Analgésicos')]);
      return page('laboratory', [cloudItem('l-1', 'Laboratorio Norte', { matchedAlias: 'Norte Labs' })]);
    });
    render(<Harness />);

    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog', { name: 'Administrar exclusiones' });
    expect(await within(dialog).findByText('Paracetamol 500 mg')).toBeInTheDocument();
    expect(within(dialog).getByText('Código de barras: 750000000001')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /seleccionar todos/i })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /Categorías/ }));
    expect(await within(dialog).findByText('Analgésicos')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Agregar al borrador' }));
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Categorías 1/500');
    await user.click(within(dialog).getByRole('button', { name: 'Usar como filtro de productos' }));
    await waitFor(() => expect(mocks.search).toHaveBeenCalledWith(expect.objectContaining({ entityType: 'product', categoryId: 'c-1' })));

    await user.click(within(dialog).getByRole('button', { name: /Laboratorios/ }));
    expect(await within(dialog).findByText('Laboratorio Norte')).toBeInTheDocument();
    expect(within(dialog).getByText('Alias reconocido por Cloud: Norte Labs')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Agregar al borrador' }));
    await user.click(within(dialog).getByRole('button', { name: 'Usar como filtro de productos' }));
    await waitFor(() => expect(mocks.search).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'product', categoryId: 'c-1', laboratoryId: 'l-1', pageSize: 25
    })));
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Laboratorios 1/500');
    expect(mocks.search).not.toHaveBeenCalledWith(expect.objectContaining({ entityType: 'local' }));
  });

  it('continues with nextCursor and keeps additions in the draft while paging', async () => {
    const user = userEvent.setup();
    mocks.search.mockImplementation(async ({ cursor, entityType }) => cursor
      ? page(entityType, [cloudItem('p-2', 'Producto dos')])
      : page(entityType, [cloudItem('p-1', 'Producto uno')], {
        hasMore: true,
        nextCursor: { sortName: 'producto uno', id: 'p-1', scope: { entityType, query: '', categoryId: null, laboratoryId: null, status: null } }
      }));
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Producto uno')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Agregar al borrador' }));
    await user.click(within(dialog).getByRole('button', { name: 'Cargar más resultados' }));
    expect(await within(dialog).findByText('Producto dos')).toBeInTheDocument();
    expect(within(dialog).getByText('Producto uno')).toBeInTheDocument();
    expect(within(dialog).getByText('Ya agregado')).toBeInTheDocument();
    expect(mocks.search).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: expect.objectContaining({ id: 'p-1' }), pageSize: 25 }));
  });

  it('replaces an active duplicate with archived Cloud evidence from the next page without losing other rows', async () => {
    const user = userEvent.setup();
    const nextCursor = { sortName: 'p1', id: 'P1', scope: { entityType: 'product', query: '', categoryId: null, laboratoryId: null, status: null } };
    mocks.search.mockImplementation(async ({ cursor }) => cursor
      ? page('product', [
        cloudItem('P1', 'Producto P1 archivado', { status: 'archived', selectable: false }),
        cloudItem('P2', 'Producto P2 activo')
      ])
      : page('product', [cloudItem('P1', 'Producto P1 activo')], { hasMore: true, nextCursor }));
    const onChangeSpy = vi.fn();
    const initial = { product: ['legacy-preserved'], category: [], laboratory: [] };
    render(<Harness initial={initial} onChangeSpy={onChangeSpy} />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog');
    const list = within(dialog).getByRole('list', { name: 'Resultados de productos' });
    const firstP1 = within(list).getByText('Producto P1 activo').closest('li');
    expect(within(firstP1).getByRole('button', { name: 'Agregar al borrador' })).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Cargar más resultados' }));

    await within(list).findByText('Producto P1 archivado');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    const archivedP1 = within(list).getByText('Producto P1 archivado').closest('li');
    expect(within(archivedP1).getByText('Archivado en Cloud; evidencia de páginas contradictoria, no seleccionable')).toBeInTheDocument();
    expect(within(archivedP1).queryByRole('button', { name: 'Agregar al borrador' })).not.toBeInTheDocument();
    expect(within(list).getByText('Producto P2 activo')).toBeInTheDocument();
    expect(within(within(list).getByText('Producto P2 activo').closest('li')).getByRole('button', { name: 'Agregar al borrador' })).toBeInTheDocument();
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Productos 1/500');
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(mocks.search).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: nextCursor }));
  });

  it('fails closed when duplicate Cloud rows disagree about selectability', async () => {
    const user = userEvent.setup();
    const nextCursor = { sortName: 'p1', id: 'P1', scope: { entityType: 'product', query: '', categoryId: null, laboratoryId: null, status: null } };
    mocks.search.mockImplementation(async ({ cursor }) => cursor
      ? page('product', [cloudItem('P1', 'Producto P1 con evidencia distinta', { selectable: false })])
      : page('product', [cloudItem('P1', 'Producto P1 activo')], { hasMore: true, nextCursor }));
    const onChangeSpy = vi.fn();
    const initial = { product: ['legacy-preserved'], category: [], laboratory: [] };
    render(<Harness initial={initial} onChangeSpy={onChangeSpy} />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog');
    const list = within(dialog).getByRole('list', { name: 'Resultados de productos' });
    expect(await within(list).findByText('Producto P1 activo')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cargar más resultados' }));

    await within(list).findByText('Producto P1 con evidencia distinta');
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    const conflictedP1 = within(list).getByText('Producto P1 con evidencia distinta').closest('li');
    expect(within(conflictedP1).getByText('Activo en Cloud; evidencia de páginas contradictoria, no seleccionable')).toBeInTheDocument();
    expect(within(conflictedP1).queryByRole('button', { name: 'Agregar al borrador' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Productos 1/500');
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(mocks.search).toHaveBeenCalledTimes(2);
  });

  it('replaces accumulated pages when Cloud returns cursorReset for the active filters', async () => {
    const user = userEvent.setup();
    const nextCursor = { sortName: 'p1', id: 'P1', scope: { entityType: 'product', query: '', categoryId: null, laboratoryId: null, status: null } };
    mocks.search.mockImplementation(async ({ cursor, status }) => cursor
      ? page('product', [cloudItem('P3', 'Producto P3 reiniciado')], { cursorReset: true })
      : page('product', [cloudItem('P1', 'Producto P1 previo')], { hasMore: true, nextCursor, filters: { categoryId: null, laboratoryId: null, status } }));
    render(<Harness initial={{ product: ['legacy-preserved'], category: [], laboratory: [] }} />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog');
    const list = within(dialog).getByRole('list', { name: 'Resultados de productos' });
    expect(await within(list).findByText('Producto P1 previo')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cargar más resultados' }));

    expect(await within(list).findByText('Producto P3 reiniciado')).toBeInTheDocument();
    expect(within(list).queryByText('Producto P1 previo')).not.toBeInTheDocument();
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(dialog).getByText(/cursor dejó de corresponder a este filtro/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Productos 1/500');
    expect(mocks.search).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: nextCursor, status: null }));
  });

  it('does not query a one or two character search and distinguishes empty from unverifiable results', async () => {
    const user = userEvent.setup();
    mocks.search.mockResolvedValueOnce(page('product')).mockResolvedValueOnce(page('product'));
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(mocks.search).toHaveBeenCalledTimes(1));
    const search = within(dialog).getByRole('searchbox', { name: 'Buscar productos' });
    await user.type(search, 'ab');
    expect(await within(dialog).findByText('Escribe al menos tres caracteres. No se consultó el catálogo.')).toBeInTheDocument();
    expect(mocks.search).toHaveBeenCalledTimes(1);

    await user.clear(search);
    await user.click(within(dialog).getByRole('button', { name: 'Buscar' }));
    expect(await within(dialog).findByText(/No encontramos coincidencias/)).toBeInTheDocument();

    mocks.search.mockRejectedValueOnce(Object.assign(new Error('network'), { code: 'LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE' }));
    await user.type(search, 'aspirina');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/no pudo verificarse/i);
    expect(within(dialog).queryByText(/No encontramos coincidencias/)).not.toBeInTheDocument();
  });

  it('ignores late responses from an earlier search and restores focus after Escape', async () => {
    const user = userEvent.setup();
    let resolveFirst;
    mocks.search.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(page('product', [cloudItem('new', 'Resultado vigente')]));
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Administrar exclusiones' });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(resolveFirst).toBeTypeOf('function'));
    await user.type(within(dialog).getByRole('searchbox', { name: 'Buscar productos' }), 'nuevo');
    expect(await within(dialog).findByText('Resultado vigente')).toBeInTheDocument();
    resolveFirst(page('product', [cloudItem('old', 'Resultado obsoleto')]));
    await waitFor(() => expect(within(dialog).queryByText('Resultado obsoleto')).not.toBeInTheDocument());
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('isolates a tenant switch while an earlier catalog request is pending', async () => {
    const user = userEvent.setup();
    let resolveTenantA;
    mocks.search.mockImplementationOnce(() => new Promise((resolve) => { resolveTenantA = resolve; }))
      .mockResolvedValueOnce(page('product', [cloudItem('b-1', 'Tenant B product')]));
    const view = render(<ContextHarness contextKey="tenant-a:license-a:actor-a:g1" />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    await waitFor(() => expect(resolveTenantA).toBeTypeOf('function'));

    view.rerender(<ContextHarness contextKey="tenant-b:license-b:actor-b:g2" />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Tenant B product')).toBeInTheDocument();
    resolveTenantA(page('product', [cloudItem('a-1', 'Tenant A private product')]));
    await waitFor(() => expect(within(dialog).queryByText('Tenant A private product')).not.toBeInTheDocument());
  });

  it('rejects archived and Local-only records, enforces 500, and keeps closed programs read-only', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();
    const initial = { product: Array(500).fill('legacy-id'), category: [], laboratory: [] };
    mocks.search.mockResolvedValue(page('product', [
      cloudItem('archived', 'Archivado', { status: 'archived', selectable: false }),
      cloudItem('active', 'Activo')
    ]));
    render(<Harness initial={initial} onChangeSpy={onChangeSpy} readOnly />);
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Productos 500/500');
    await user.click(screen.getByRole('button', { name: 'Consultar catálogo' }));
    const dialog = await screen.findByRole('dialog');
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(mocks.search).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByText('Archivado', { selector: 'strong' })).toBeInTheDocument();
    expect(within(dialog).getByText('Archivado en Cloud; no seleccionable')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Agregar al borrador' })).not.toBeInTheDocument();
    expect(onChangeSpy).not.toHaveBeenCalled();
  });

  it('fails closed when actor authority changes before a Cloud response completes', async () => {
    const user = userEvent.setup();
    const onAuthorityLost = vi.fn();
    const staleHandle = { assertCurrent: vi.fn().mockImplementationOnce(() => true).mockImplementationOnce(() => {
      throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
    }) };
    captureSettingsAction.mockReturnValueOnce(staleHandle);
    mocks.search.mockResolvedValue(page('product', [cloudItem('p-1', 'Stale result')]));
    render(<Harness onAuthorityLost={onAuthorityLost} />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    await waitFor(() => expect(onAuthorityLost).toHaveBeenCalledWith('tenant-a:license-a:actor-a:g1', 'context'));
    expect(screen.queryByText('Stale result')).not.toBeInTheDocument();
  });

  it('continues multiple Cloud pages in closed read-only mode and resets the cursor when a filter changes', async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();
    const cursor = (id) => ({ sortName: id, id, scope: { entityType: 'product', query: '', categoryId: null, laboratoryId: null, status: null } });
    mocks.search.mockImplementation(async ({ cursor: requestCursor, status, entityType }) => {
      if (status === 'active') return page(entityType, [cloudItem('filtered', 'Producto filtrado')]);
      if (requestCursor?.id === 'p-1') return page(entityType, [cloudItem('p-2', 'Producto página dos')], { hasMore: true, nextCursor: cursor('p-2') });
      if (requestCursor?.id === 'p-2') return page(entityType, [cloudItem('p-3', 'Producto página tres')]);
      return page(entityType, [cloudItem('p-1', 'Producto página uno')], { hasMore: true, nextCursor: cursor('p-1') });
    });
    render(<Harness initial={{ product: ['historical'], category: [], laboratory: [] }} onChangeSpy={onChangeSpy} readOnly />);

    await user.click(screen.getByRole('button', { name: 'Consultar catálogo' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Producto página uno')).toBeInTheDocument();
    const more = within(dialog).getByRole('button', { name: 'Cargar más resultados' });
    expect(more).toBeEnabled();
    await user.click(more);
    expect(await within(dialog).findByText('Producto página dos')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cargar más resultados' }));
    expect(await within(dialog).findByText('Producto página tres')).toBeInTheDocument();

    await user.selectOptions(within(dialog).getByLabelText('Estado Cloud'), 'active');
    expect(await within(dialog).findByText('Producto filtrado')).toBeInTheDocument();
    expect(mocks.search).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: null, status: 'active' }));
    expect(within(dialog).queryByRole('button', { name: 'Agregar al borrador' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /Retirar ocurrencia/ })).not.toBeInTheDocument();
    expect(onChangeSpy).not.toHaveBeenCalled();
  });

  it('treats ACTOR_PERMISSION_DENIED before an RPC as lost authority, not a retryable catalog error', async () => {
    const user = userEvent.setup();
    const onAuthorityLost = vi.fn();
    captureSettingsAction.mockImplementationOnce(() => {
      throw Object.assign(new Error('ACTOR_PERMISSION_DENIED'), { code: 'ACTOR_PERMISSION_DENIED' });
    });
    render(<Harness onAuthorityLost={onAuthorityLost} />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    await waitFor(() => expect(onAuthorityLost).toHaveBeenCalledWith('tenant-a:license-a:actor-a:g1', 'permission'));
    expect(mocks.search).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Reintentar consulta' })).not.toBeInTheDocument();
  });

  it('invalidates exclusion operations once when Cloud revokes settings_controls during search', async () => {
    const user = userEvent.setup();
    const onAuthorityLost = vi.fn();
    const onChangeSpy = vi.fn();
    let resolveStaleSearch;
    mocks.search.mockImplementationOnce(() => new Promise((resolve) => { resolveStaleSearch = resolve; }))
      .mockRejectedValueOnce(Object.assign(new Error('POS_PERMISSION_DENIED:settings_controls'), {
        code: 'POS_PERMISSION_DENIED:settings_controls'
      }));
    render(<Harness
      initial={{ product: ['historical-product'], category: [], laboratory: [] }}
      onAuthorityLost={onAuthorityLost}
      onChangeSpy={onChangeSpy}
    />);

    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(resolveStaleSearch).toBeTypeOf('function'));
    const search = within(dialog).getByRole('searchbox', { name: 'Buscar productos' });
    await user.type(search, 'amoxicilina');

    await waitFor(() => {
      expect(onAuthorityLost).toHaveBeenCalledTimes(1);
      expect(onAuthorityLost).toHaveBeenCalledWith('tenant-a:license-a:actor-a:g1', 'permission');
    });
    expect(mocks.search).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Administrar exclusiones' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Retirar ocurrencia 1 de producto Nombre historical-product' })).toBeDisabled();
    expect(onChangeSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveStaleSearch(page('product', [cloudItem('late-search-result', 'Resultado previo a revocación')]));
    });
    expect(screen.queryByText('Resultado previo a revocación')).not.toBeInTheDocument();
    expect(onAuthorityLost).toHaveBeenCalledTimes(1);
    expect(mocks.search).toHaveBeenCalledTimes(2);
  });

  it('invalidates stored-reference management when Cloud denies history resolution', async () => {
    const onAuthorityLost = vi.fn();
    const onChangeSpy = vi.fn();
    mocks.resolve.mockRejectedValueOnce(Object.assign(new Error('POS_PERMISSION_DENIED:settings_controls'), {
      code: 'POS_PERMISSION_DENIED:settings_controls'
    }));
    render(<Harness
      initial={{ product: ['historical-product'], category: [], laboratory: [] }}
      onAuthorityLost={onAuthorityLost}
      onChangeSpy={onChangeSpy}
    />);

    await waitFor(() => {
      expect(onAuthorityLost).toHaveBeenCalledTimes(1);
      expect(onAuthorityLost).toHaveBeenCalledWith('tenant-a:license-a:actor-a:g1', 'permission');
    });
    expect(screen.getByRole('button', { name: 'Administrar exclusiones' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Retirar ocurrencia 1 de producto' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Reintentar consulta' })).not.toBeInTheDocument();
    expect(mocks.search).not.toHaveBeenCalled();
    expect(onChangeSpy).not.toHaveBeenCalled();
  });

  it('discards a late resolution from tenant A after switching to tenant B', async () => {
    let resolveTenantA;
    mocks.resolve.mockImplementationOnce(() => new Promise((resolve) => { resolveTenantA = resolve; }))
      .mockImplementationOnce(async ({ idsByType }) => ({
        source: 'cloud', verified: true,
        itemsByType: Object.fromEntries(Object.entries(idsByType).map(([type, ids]) => [type, ids.map((storedId) => ({
          storedId, canonicalId: storedId, name: 'Nombre privado tenant B', status: 'active', identitySource: 'cloud'
        }))]))
      }));
    const idsByType = { product: ['same-id'], category: [], laboratory: [] };
    const view = render(<ContextHarness contextKey="tenant-a:license-a:actor-a:g1" idsByType={idsByType} />);
    await waitFor(() => expect(resolveTenantA).toBeTypeOf('function'));
    view.rerender(<ContextHarness contextKey="tenant-b:license-b:actor-b:g2" idsByType={idsByType} />);
    expect(await screen.findByText('Nombre privado tenant B')).toBeInTheDocument();
    resolveTenantA({ source: 'cloud', verified: true, itemsByType: {
      product: [{ storedId: 'same-id', canonicalId: 'same-id', name: 'Nombre privado tenant A', status: 'active', identitySource: 'cloud' }],
      category: [], laboratory: []
    } });
    await waitFor(() => expect(screen.queryByText('Nombre privado tenant A')).not.toBeInTheDocument());
    expect(screen.getByText('Nombre privado tenant B')).toBeInTheDocument();
  });

  it('resolves only newly added references after the initial historical resolution', async () => {
    const user = userEvent.setup();
    const historical = { product: ['old-a', 'old-b'], category: [], laboratory: [] };
    mocks.search.mockImplementation(async ({ query, entityType }) => query.includes('restaurar')
      ? page(entityType, [cloudItem('old-a', 'Producto histórico restaurado')])
      : query.includes('nuevo')
        ? page(entityType, [cloudItem('new-b', 'Producto nuevo B')])
        : page(entityType, [cloudItem('new-a', 'Producto nuevo A')]));
    render(<Harness initial={historical} />);
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledTimes(1));
    const userInterface = screen.getByRole('button', { name: 'Administrar exclusiones' });
    await user.click(userInterface);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Producto nuevo A')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Agregar al borrador' }));
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledTimes(2));
    expect(mocks.resolve.mock.calls[1][0].idsByType).toEqual({ product: ['new-a'], category: [], laboratory: [] });

    const search = within(dialog).getByRole('searchbox', { name: 'Buscar productos' });
    await user.type(search, 'nuevo');
    expect(await within(dialog).findByText('Producto nuevo B')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Agregar al borrador' }));
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledTimes(3));
    expect(mocks.resolve.mock.calls[2][0].idsByType).toEqual({ product: ['new-b'], category: [], laboratory: [] });
    const referencesResolved = mocks.resolve.mock.calls.reduce((total, [input]) => total + Object.values(input.idsByType).flat().length, 0);
    const previousFullResolutionPayload = 2 + 3 + 4;
    expect({ previousFullResolutionPayload, incrementalPayload: referencesResolved }).toEqual({ previousFullResolutionPayload: 9, incrementalPayload: 4 });
    expect(screen.getByLabelText('Conteo de exclusiones')).toHaveTextContent('Productos 4/500');

    await user.click(within(dialog).getByRole('button', { name: 'Listo; conservar borrador' }));
    await user.click(screen.getByRole('button', { name: 'Retirar ocurrencia 1 de producto Nombre old-a' }));
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const newDialog = await screen.findByRole('dialog');
    await user.type(within(newDialog).getByRole('searchbox', { name: 'Buscar productos' }), 'restaurar');
    expect(await within(newDialog).findByText('Producto histórico restaurado')).toBeInTheDocument();
    await user.click(within(newDialog).getByRole('button', { name: 'Agregar al borrador' }));
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledTimes(4));
    expect(mocks.resolve.mock.calls[3][0].idsByType).toEqual({ product: ['old-a'], category: [], laboratory: [] });
  });

  it('rejects a tenant authority change before pagination can show the next page', async () => {
    const user = userEvent.setup();
    const onAuthorityLost = vi.fn();
    let assertions = 0;
    const switchedHandle = { assertCurrent: vi.fn(() => {
      assertions += 1;
      if (assertions === 4) throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
      return true;
    }) };
    captureSettingsAction.mockReturnValue(switchedHandle);
    mocks.search.mockImplementation(async ({ cursor, entityType }) => cursor
      ? page(entityType, [cloudItem('tenant-b-result', 'Resultado tenant B')])
      : page(entityType, [cloudItem('tenant-a-result', 'Resultado tenant A')], {
        hasMore: true,
        nextCursor: { sortName: 'resultado', id: 'tenant-a-result', scope: { entityType, query: '', categoryId: null, laboratoryId: null, status: null } }
      }));
    render(<Harness onAuthorityLost={onAuthorityLost} />);
    await user.click(screen.getByRole('button', { name: 'Administrar exclusiones' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Resultado tenant A')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cargar más resultados' }));
    await waitFor(() => expect(onAuthorityLost).toHaveBeenCalledWith('tenant-a:license-a:actor-a:g1', 'context'));
    expect(within(dialog).queryByText('Resultado tenant B')).not.toBeInTheDocument();
  });

});
