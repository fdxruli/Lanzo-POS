// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  adjustInventoryValue: vi.fn(),
  onSave: vi.fn(),
  showMessageModal: vi.fn(),
  showConfirmModal: vi.fn(),
  findSkuConflicts: vi.fn(),
  resolveProductRubroContext: vi.fn(),
  createApparelSkuCandidate: vi.fn(),
  cajaActual: null,
  buildBatchPayload: vi.fn()
}));

vi.mock('../../../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({ companyProfile: {
    business_type: ['abarrotes'], timezone: 'America/Merida'
  } })
}));
vi.mock('../../../../store/useStatsStore', () => ({
  useStatsStore: (selector) => selector({ adjustInventoryValue: mocks.adjustInventoryValue })
}));
vi.mock('../../../../hooks/useCaja', () => ({ useCaja: () => ({ cajaActual: mocks.cajaActual }) }));
vi.mock('../../../../services/utils', () => ({
  generateID: () => 'batch-generated',
  showConfirmModal: mocks.showConfirmModal,
  showMessageModal: mocks.showMessageModal
}));
vi.mock('../utils/buildBatchPayload', () => ({ buildBatchPayload: mocks.buildBatchPayload }));
vi.mock('../utils/validateBatchInput', () => ({
  validateBatchInput: vi.fn(() => ({ valid: true, parsed: { nStock: 2, nCost: 5 } }))
}));
vi.mock('../../../../services/db/products', () => ({
  productsRepository: { searchProductBySKU: vi.fn().mockResolvedValue(null) }
}));
vi.mock('../../../../services/products/productLocalRepository', () => ({
  productLocalRepository: { findSkuConflicts: mocks.findSkuConflicts }
}));
vi.mock('../../../../services/products/apparelSku', () => ({
  createApparelSkuCandidate: mocks.createApparelSkuCandidate,
  resolveProductRubroContext: mocks.resolveProductRubroContext
}));
vi.mock('../../../../services/Logger', () => ({ default: { error: vi.fn() } }));

import { useBatchFormController } from '../hooks/useBatchFormController';

const product = (id = 'product-a', overrides = {}) => ({
  id,
  name: `Producto ${id}`,
  price: 20,
  cost: 5,
  expirationMode: 'NONE',
  batchManagement: { enabled: true },
  ...overrides
});

const features = { hasVariants: false, hasRecipes: false, hasExpiry: false, hasLots: false };
const deferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
};

const renderController = (initialProduct = product(), featureSet = features) => renderHook(
  ({ selectedProduct, menuItems, featureSet }) => useBatchFormController({
    product: selectedProduct,
    batchToEdit: null,
    onClose: vi.fn(),
    onSave: mocks.onSave,
    features: featureSet,
    menu: menuItems
  }),
  { initialProps: { selectedProduct: initialProduct, menuItems: [], featureSet } }
);

describe('useBatchFormController reliability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adjustInventoryValue.mockResolvedValue(undefined);
    mocks.findSkuConflicts.mockResolvedValue([]);
    mocks.showConfirmModal.mockResolvedValue(true);
    mocks.resolveProductRubroContext.mockReturnValue('otro');
    mocks.createApparelSkuCandidate.mockImplementation(({ attempt = 0 }) => `APP-${attempt}`);
    mocks.buildBatchPayload.mockImplementation((input) => input);
    mocks.cajaActual = null;
  });

  afterEach(() => cleanup());

  it('serializes save-and-close and save-and-add across the complete async save', async () => {
    const persistence = deferred();
    mocks.onSave.mockReturnValue(persistence.promise);
    const { result } = renderController();

    await waitFor(() => expect(result.current.formValues.price).toBe(20));
    let first;
    let second;
    act(() => {
      first = result.current.handleProcessSave(false);
      second = result.current.handleProcessSave(true);
    });

    expect(result.current.isSaving).toBe(true);
    expect(mocks.onSave).toHaveBeenCalledTimes(1);
    await act(async () => {
      persistence.resolve({ success: true });
      await Promise.all([first, second]);
    });
    expect(result.current.isSaving).toBe(false);
    expect(mocks.adjustInventoryValue).toHaveBeenCalledWith(10);
  });

  it('preserves captured fields on equivalent catalog refreshes and resets after product identity changes', async () => {
    const { result, rerender } = renderController();
    await waitFor(() => expect(result.current.formValues.price).toBe(20));
    act(() => {
      result.current.setFieldValue('notes', 'Capturado por el comerciante');
      result.current.setFieldValue('cost', '7.25');
    });

    rerender({
      selectedProduct: product('product-a', { price: 23, name: 'Producto actualizado' }),
      menuItems: [{ id: 'ingredient-1', cost: 10 }],
      featureSet: { ...features }
    });
    expect(result.current.formValues).toMatchObject({
      notes: 'Capturado por el comerciante',
      cost: '7.25'
    });

    rerender({
      selectedProduct: product('product-b', { price: 30 }),
      menuItems: [],
      featureSet: features
    });
    await waitFor(() => expect(result.current.formValues.price).toBe(30));
    expect(result.current.formValues.notes).toBe('');
    expect(result.current.formValues.cost).toBe(5);
  });

  it('rejects a duplicate apparel SKU and uses an available generated SKU', async () => {
    mocks.resolveProductRubroContext.mockReturnValue('apparel');
    const apparel = product('shirt-1', { hasVariants: true, rubroContext: 'apparel' });
    const variantFeatures = { ...features, hasVariants: true };
    const { result } = renderController(apparel, variantFeatures);
    await waitFor(() => expect(result.current.formValues.price).toBe(20));
    act(() => {
      result.current.setFieldValue('attribute1', 'M');
      result.current.setFieldValue('attribute2', 'Negro');
      result.current.setFieldValue('sku', 'SKU-DUPLICADO');
    });
    mocks.findSkuConflicts.mockResolvedValueOnce([{ id: 'other-variant' }]);

    let duplicateResult;
    await act(async () => { duplicateResult = await result.current.handleProcessSave(false); });
    expect(duplicateResult).toBe(false);
    expect(mocks.onSave).not.toHaveBeenCalled();
    expect(mocks.showMessageModal).toHaveBeenCalledWith('El SKU "SKU-DUPLICADO" ya está en uso.');

    act(() => result.current.setFieldValue('sku', ''));
    mocks.onSave.mockResolvedValue(true);
    let generatedResult;
    await act(async () => { generatedResult = await result.current.handleProcessSave(false); });
    expect(generatedResult).toBe(true);
    expect(mocks.createApparelSkuCandidate).toHaveBeenCalled();
    expect(mocks.onSave).toHaveBeenCalledWith(expect.objectContaining({ finalSku: 'APP-0' }), null, false);
  });

  it('keeps the explicit below-cost price confirmation and current cash payment details', async () => {
    mocks.cajaActual = { id: 'cash-1', estado: 'abierta' };
    mocks.onSave.mockResolvedValue(true);
    const { result } = renderController(product('product-a', { name: 'Arroz' }));
    await waitFor(() => expect(result.current.formValues.price).toBe(20));
    act(() => {
      result.current.startProductPriceEditing();
      result.current.setFieldValue('price', '4');
      result.current.setFieldValue('pagadoDeCaja', true);
    });

    await act(async () => { await result.current.handleProcessSave(false); });

    expect(mocks.showConfirmModal).toHaveBeenCalledWith(expect.stringContaining('menor que el costo'), expect.objectContaining({
      title: 'Precio menor al costo'
    }));
    expect(mocks.onSave).toHaveBeenCalledWith(expect.any(Object), {
      cajaId: 'cash-1',
      monto: 10,
      concepto: 'Compra Stock: Arroz (x2)'
    }, false);
  });

  it('keeps the form open and releases its save guard when the below-cost confirmation is canceled', async () => {
    mocks.showConfirmModal.mockResolvedValue(false);
    const { result } = renderController(product('product-a', { name: 'Arroz' }));
    await waitFor(() => expect(result.current.formValues.price).toBe(20));
    act(() => {
      result.current.startProductPriceEditing();
      result.current.setFieldValue('price', '4');
    });

    let saveResult;
    await act(async () => { saveResult = await result.current.handleProcessSave(true); });

    expect(saveResult).toBe(false);
    expect(result.current.isSaving).toBe(false);
    expect(mocks.showConfirmModal).toHaveBeenCalledOnce();
    expect(mocks.onSave).not.toHaveBeenCalled();
    expect(mocks.adjustInventoryValue).not.toHaveBeenCalled();
  });

  it('does not adjust inventory when the manager rejects an edit due to a concurrent change', async () => {
    const openedBatch = {
      id: 'batch-edit-conflict', stock: 4, committedStock: 0, cost: 5, price: 20,
      isActive: true, status: 'active', serverVersion: 5
    };
    mocks.onSave.mockResolvedValue(false);
    const selectedProduct = product('product-a');
    const onClose = vi.fn();
    const menu = [];
    const { result } = renderHook(() => useBatchFormController({
      product: selectedProduct,
      batchToEdit: openedBatch,
      onClose,
      onSave: mocks.onSave,
      features,
      menu
    }));
    await waitFor(() => expect(result.current.formValues.stock).toBe(4));

    let saveResult;
    await act(async () => { saveResult = await result.current.handleProcessSave(true); });

    expect(saveResult).toBe(false);
    expect(mocks.onSave).toHaveBeenCalledOnce();
    expect(mocks.buildBatchPayload).toHaveBeenCalledWith(expect.objectContaining({
      businessTimeZone: 'America/Merida'
    }));
    expect(mocks.adjustInventoryValue).not.toHaveBeenCalled();
  });
});
