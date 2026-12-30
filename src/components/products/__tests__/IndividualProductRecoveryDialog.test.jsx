// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  inspectProduct: vi.fn(),
  recoverProduct: vi.fn()
}));

vi.mock('../../../services/products/productIndividualRecoveryService', () => ({
  productIndividualRecoveryService: {
    inspectProduct: mocks.inspectProduct,
    recoverProduct: mocks.recoverProduct
  }
}));

import IndividualProductRecoveryDialog from '../IndividualProductRecoveryDialog';
import { useAppStore } from '../../../store/useAppStore';

const license = (enabled) => ({ license_key: 'tenant-a', features: { cloud_pos_sync: enabled, cloud_products_sync: enabled } });

const product = { id: 'local-product-1', name: 'Algodón QA' };
const report = (canRecover = true) => ({
  success: true,
  canRecover,
  product: {
    id: product.id,
    name: product.name,
    localStatus: 'local',
    active: true,
    stock: 17,
    committedStock: 0,
    trackStock: true,
    pharmacy: { recorded: false, protectedMedicine: false }
  },
  cloud: { product: 'missing' },
  publication: { sourceType: 'local_snapshot', isPublished: true, isAvailable: true },
  batches: [{ id: 'original-batch', label: 'QA-LOTE-ALGODON-1', stock: 17, committedStock: 0, status: 'active', cloudStatus: 'absent' }],
  issues: canRecover ? [] : [{ code: 'PHARMACY_DOCUMENTED_RECEIPT_REQUIRED', message: 'Se requiere recepción documentada.' }]
});

afterEach(() => cleanup());

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({ licenseDetails: license(true) });
  mocks.inspectProduct.mockResolvedValue(report(true));
  mocks.recoverProduct.mockResolvedValue({
    success: true,
    recovered: true,
    verified: true,
    message: 'Producto y lote verificados en Cloud.'
  });
});

describe('IndividualProductRecoveryDialog', () => {
  it('does not inspect or offer retry without Cloud capability', () => {
    useAppStore.setState({ licenseDetails: license(false) });
    render(<IndividualProductRecoveryDialog product={product} onClose={vi.fn()} />);
    expect(screen.getByText(/no está disponible en el contexto actual/)).toBeInTheDocument();
    expect(mocks.inspectProduct).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /verificar|recuperación/i })).not.toBeInTheDocument();
  });

  it('invalidates an eligible report on loss of capability with the same license', async () => {
    render(<IndividualProductRecoveryDialog product={product} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'Confirmar recuperación' });
    act(() => useAppStore.setState({ licenseDetails: license(false) }));
    expect(screen.queryByRole('button', { name: 'Confirmar recuperación' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /verificar/i })).not.toBeInTheDocument();
    expect(mocks.recoverProduct).not.toHaveBeenCalled();
  });

  it('retains HOLD from a dispatched recovery when capability is lost', async () => {
    let finish;
    mocks.recoverProduct.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<IndividualProductRecoveryDialog product={product} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirmar recuperación' }));
    act(() => useAppStore.setState({ licenseDetails: license(false) }));
    await act(async () => finish({ success: false, uncertain: true, message: 'Conciliación pendiente' }));
    expect(screen.getByText('Resultado incierto · HOLD')).toBeInTheDocument();
    expect(mocks.inspectProduct).toHaveBeenCalledTimes(1);
  });
  it('runs a read-only verification for the exact selected product and shows its original lot', async () => {
    render(<IndividualProductRecoveryDialog product={product} onClose={vi.fn()} />);

    expect(await screen.findByText('QA-LOTE-ALGODON-1')).toBeInTheDocument();
    expect(mocks.inspectProduct).toHaveBeenCalledWith({ productId: 'local-product-1', licenseKey: 'tenant-a' });
    expect(screen.getByText(/La verificación no escribe datos/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirmar recuperación' })).toBeInTheDocument();
  });

  it('does not show confirmation when verification reports a blocker', async () => {
    mocks.inspectProduct.mockResolvedValue(report(false));
    render(<IndividualProductRecoveryDialog product={product} onClose={vi.fn()} />);

    expect(await screen.findByText('Se requiere recepción documentada.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirmar recuperación' })).not.toBeInTheDocument();
    expect(mocks.recoverProduct).not.toHaveBeenCalled();
  });

  it('shows verified portal absence and the exact product and variant facts without displaying null identifiers', async () => {
    mocks.inspectProduct.mockResolvedValue({
      ...report(true),
      portal: { exists: false },
      publication: null,
      product: {
        ...report(true).product,
        productType: 'sellable',
        sku: 'TEE-ORIGINAL',
        barcode: '7501000000017',
        rubroContext: 'apparel',
        references: {
          category: { id: 'category-playeras', name: 'Playeras', local: 'active', cloud: 'missing', action: 'create_with_original_id' },
          recipe: []
        }
      },
      batches: [{
        id: 'variant-size-m-black',
        productId: product.id,
        sku: 'TEE-M-BLK',
        manufacturerBatchId: undefined,
        attributes: { size: 'M', color: 'black' },
        label: 'TEE-M-BLK',
        stock: 5,
        committedStock: 0,
        status: 'active',
        cloudStatus: 'absent'
      }],
      issues: [{ code: 'CLOUD_CATEGORY_NAME_CONFLICT', message: 'Cloud ya tiene una categoría del mismo nombre.' }]
    });

    render(<IndividualProductRecoveryDialog product={product} onClose={vi.fn()} />);

    expect(await screen.findByText(/Portal: No existe; la revisión del catálogo Cloud continúa de forma independiente/)).toBeInTheDocument();
    expect(screen.getByText('Contexto histórico del producto: apparel')).toBeInTheDocument();
    expect(screen.getByText('SKU: TEE-ORIGINAL')).toBeInTheDocument();
    expect(screen.getByText('Código de barras: 7501000000017')).toBeInTheDocument();
    expect(screen.getByText('ID original variant-size-m-black · producto padre local-product-1 · SKU TEE-M-BLK')).toBeInTheDocument();
    expect(screen.getByText('Atributos: size: M · color: black')).toBeInTheDocument();
    expect(screen.getByText(/\[CLOUD_CATEGORY_NAME_CONFLICT\]/)).toBeInTheDocument();
    expect(screen.queryByText(/null|undefined/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Publicación:/)).not.toBeInTheDocument();
  });

  it('shows a portal read error as unknown while retaining the independent Cloud report and blocker code', async () => {
    mocks.inspectProduct.mockResolvedValue({
      ...report(false),
      portal: { exists: null, verified: false },
      issues: [{ code: 'ECOMMERCE_STAFF_PERMISSION_DENIED', message: 'No se pudo confirmar el estado del portal.' }]
    });

    render(<IndividualProductRecoveryDialog product={product} onClose={vi.fn()} />);

    expect(await screen.findByText(/Portal: No se pudo confirmar; la revisión del catálogo Cloud continúa/)).toBeInTheDocument();
    expect(screen.getByText(/\[ECOMMERCE_STAFF_PERMISSION_DENIED\]/)).toBeInTheDocument();
    expect(screen.getByText(/Cloud: Sin fuente con este ID/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirmar recuperación' })).not.toBeInTheDocument();
  });

  it('shows a retryable runtime block and refreshes without starting product recovery', async () => {
    mocks.inspectProduct
      .mockResolvedValueOnce({
        success: false,
        blocked: true,
        retryable: true,
        code: 'TENANT_RUNTIME_NOT_READY',
        product: null,
        batches: [],
        issues: [{
          code: 'TENANT_RUNTIME_NOT_READY',
          message: 'El runtime local no está listo. Reintentar no modifica productos, lotes ni inventario.'
        }]
      })
      .mockResolvedValueOnce(report(false));

    render(<IndividualProductRecoveryDialog product={product} onClose={vi.fn()} />);

    expect(await screen.findByText(/El runtime local no está listo/)).toBeInTheDocument();
    expect(screen.getByText(/Reintentar vuelve a comprobar el negocio/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar verificación' }));

    expect(await screen.findByText('Se requiere recepción documentada.')).toBeInTheDocument();
    expect(mocks.inspectProduct).toHaveBeenCalledTimes(2);
    expect(mocks.recoverProduct).not.toHaveBeenCalled();
  });

  it('shows the actual verified result after explicit confirmation', async () => {
    render(<IndividualProductRecoveryDialog product={product} onClose={vi.fn()} />);
    await screen.findByRole('button', { name: 'Confirmar recuperación' });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar recuperación' }));

    await waitFor(() => expect(mocks.recoverProduct).toHaveBeenCalledWith({ productId: 'local-product-1', licenseKey: 'tenant-a' }));
    expect(await screen.findByText('Recuperación verificada')).toBeInTheDocument();
    expect(screen.getByText('Producto y lote verificados en Cloud.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirmar recuperación' })).not.toBeInTheDocument();
  });
});
