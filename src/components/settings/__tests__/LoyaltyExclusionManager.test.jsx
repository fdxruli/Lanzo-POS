// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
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

function ContextHarness({ contextKey }) {
  const tenant = contextKey.split(':')[0];
  return <LoyaltyExclusionManager
    key={contextKey}
    licenseKey={`license-${tenant}`}
    contextKey={contextKey}
    idsByType={emptyIds()}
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
    await waitFor(() => expect(onAuthorityLost).toHaveBeenCalledWith('tenant-a:license-a:actor-a:g1', 'permission'));
    expect(screen.queryByText('Stale result')).not.toBeInTheDocument();
  });
});
