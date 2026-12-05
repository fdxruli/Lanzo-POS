// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BatchFormModal from '../BatchFormModal';

const mocks = vi.hoisted(() => ({
  adjustInventoryValue: vi.fn(),
  onSave: vi.fn(),
  showMessageModal: vi.fn(),
  showConfirmModal: vi.fn(),
  findSkuConflicts: vi.fn(),
  searchProductBySKU: vi.fn(),
  resolveProductRubroContext: vi.fn()
}));

vi.mock('../../../../store/useAppStore', () => ({
  useAppStore: (selector) => selector({ companyProfile: { business_type: ['farmacia'] } })
}));
vi.mock('../../../../store/useStatsStore', () => ({
  useStatsStore: (selector) => selector({ adjustInventoryValue: mocks.adjustInventoryValue })
}));
vi.mock('../../../../hooks/useCaja', () => ({ useCaja: () => ({ cajaActual: null }) }));
vi.mock('../../../../services/utils', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    generateID: () => 'batch-medicine-zero',
    showConfirmModal: mocks.showConfirmModal,
    showMessageModal: mocks.showMessageModal
  };
});
vi.mock('../../../../services/db/products', () => ({
  productsRepository: { searchProductBySKU: mocks.searchProductBySKU }
}));
vi.mock('../../../../services/products/productLocalRepository', () => ({
  productLocalRepository: { findSkuConflicts: mocks.findSkuConflicts }
}));
vi.mock('../../../../services/products/apparelSku', () => ({
  createApparelSkuCandidate: vi.fn(),
  resolveProductRubroContext: mocks.resolveProductRubroContext
}));
vi.mock('../../../../services/Logger', () => ({ default: { error: vi.fn() } }));
vi.mock('../../../../hooks/useDismissibleHistoryLayer', () => ({
  useDismissibleHistoryLayer: ({ onDismiss }) => onDismiss
}));

const medicine = {
  id: 'medicine-zero',
  name: 'Medicamento de prueba',
  price: 20,
  cost: 5,
  trackStock: true,
  expirationMode: 'STRICT',
  batchManagement: { enabled: true },
  metadata: { pharmacy: { kind: 'medicine', status: 'confirmed', fraction: 'VI' } }
};
const features = {
  hasVariants: false,
  hasRecipes: false,
  hasExpiry: true,
  hasLots: true,
  hasLabFields: false,
  hasSuppliers: false
};

function renderMedicineModal({ product = medicine, batchToEdit = null } = {}) {
  const onClose = vi.fn();
  render(<BatchFormModal
    product={product}
    batchToEdit={batchToEdit}
    onClose={onClose}
    onSave={mocks.onSave}
    features={features}
    menu={[]}
    rubroGroup="pharmacy"
  />);
  return { onClose };
}

function fillStrictMedicineIdentity() {
  fireEvent.change(screen.getByLabelText(/Lote del fabricante/i), { target: { value: 'FAB-2026-01' } });
  fireEvent.change(screen.getByLabelText(/Fecha de caducidad/i), { target: { value: '2099-12-31' } });
}

describe('BatchFormModal with the real form controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adjustInventoryValue.mockResolvedValue(undefined);
    mocks.onSave.mockResolvedValue({ success: true });
    mocks.showConfirmModal.mockResolvedValue(true);
    mocks.findSkuConflicts.mockResolvedValue([]);
    mocks.searchProductBySKU.mockResolvedValue(null);
    mocks.resolveProductRubroContext.mockReturnValue('pharmacy');
  });

  afterEach(() => cleanup());

  it('starts at zero and keeps zero through consecutive save-and-add actions', async () => {
    renderMedicineModal();
    const stock = screen.getByRole('spinbutton', { name: /Existencia del lote/i });
    expect(stock).toHaveValue(0);
    expect(stock).toBeDisabled();
    fillStrictMedicineIdentity();

    fireEvent.click(screen.getByRole('button', { name: /Guardar y agregar otro/i }));
    await waitFor(() => expect(mocks.onSave).toHaveBeenCalledTimes(1));
    expect(mocks.onSave.mock.calls[0][0]).toMatchObject({ stock: 0, manufacturerBatchId: 'FAB-2026-01' });
    await waitFor(() => expect(stock).toHaveValue(0));

    fireEvent.click(screen.getByRole('button', { name: /Guardar y agregar otro/i }));
    await waitFor(() => expect(mocks.onSave).toHaveBeenCalledTimes(2));
    expect(mocks.onSave.mock.calls[1][0]).toMatchObject({ stock: 0, manufacturerBatchId: 'FAB-2026-01' });
    expect(mocks.adjustInventoryValue).toHaveBeenCalledTimes(2);
    expect(mocks.adjustInventoryValue).toHaveBeenNthCalledWith(1, 0);
    expect(mocks.adjustInventoryValue).toHaveBeenNthCalledWith(2, 0);
  });

  it('saves and closes a new medicine record with zero stock through strict validation', async () => {
    const { onClose } = renderMedicineModal();
    fillStrictMedicineIdentity();

    fireEvent.click(screen.getByRole('button', { name: /Guardar y cerrar/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());

    expect(mocks.onSave).toHaveBeenCalledOnce();
    expect(mocks.onSave.mock.calls[0][0]).toMatchObject({ stock: 0, manufacturerBatchId: 'FAB-2026-01' });
  });

  it('preserves the original disabled stock when editing a medicine record', async () => {
    renderMedicineModal({
      batchToEdit: {
        id: 'medicine-batch-1',
        stock: 7,
        cost: 4,
        price: 20,
        manufacturerBatchId: 'FAB-OLD',
        expiryDate: '2099-12-31'
      }
    });

    await waitFor(() => expect(screen.getByRole('spinbutton', { name: /Existencia del lote/i })).toHaveValue(7));
    expect(screen.getByRole('spinbutton', { name: /Existencia del lote/i })).toBeDisabled();
  });

  it('keeps ordinary stock controls for non-medicinal pharmacy products', async () => {
    renderMedicineModal({
      product: {
        ...medicine,
        id: 'skin-care-product',
        name: 'Crema corporal',
        expirationMode: 'NONE',
        metadata: { pharmacy: { kind: 'other', status: 'confirmed' } }
      }
    });

    const stock = screen.getByRole('spinbutton', { name: /Cantidad inicial/i });
    await waitFor(() => expect(stock).toHaveValue(null));
    expect(stock).toBeEnabled();
    expect(screen.queryByLabelText(/PAO/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Lote del fabricante/i)).not.toBeInTheDocument();
  });
});
