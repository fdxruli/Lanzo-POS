// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import ProductFormV2 from '../ProductFormV2';
import { queryBatchesByProductIdAndActive } from '../../../../services/database';
import { findLocalBarcodeConflicts } from '../../../../services/db/products';

const imageMocks = vi.hoisted(() => ({ toastError: vi.fn(), compressImage: vi.fn(async (file) => file) }));

vi.mock('react-hot-toast', () => ({ default: { error: imageMocks.toastError } }));
vi.mock('../../../../services/utils', async (importOriginal) => ({
  ...(await importOriginal()),
  compressImage: (...args) => imageMocks.compressImage(...args)
}));

vi.mock('../../../../services/db/products', () => ({
  findLocalBarcodeConflicts: vi.fn(async () => [])
}));

vi.mock('../../../../services/database', () => ({
  queryBatchesByProductIdAndActive: vi.fn(async () => [])
}));

vi.mock('../../../../hooks/usePharmacyLaboratoryCatalog', () => ({
  default: () => ({ rows: [], loading: false, error: false, identity: 'test-tenant', refresh: vi.fn() })
}));

const openCollapsedProductSections = () => {
  let trigger = document.querySelector('.product-form-v2__accordion-trigger[aria-expanded="false"]');
  while (trigger) {
    fireEvent.click(trigger);
    trigger = document.querySelector('.product-form-v2__accordion-trigger[aria-expanded="false"]');
  }
};
const renderForm = (props = {}) => {
  const { keepSectionsCollapsed = false, ...formProps } = props;
  const view = render(<ProductFormV2 activeRubroContext="abarrotes" categories={[]} features={{ hasExpiry: true }} onSave={() => true} onCancel={() => {}} {...formProps} />);
  if (!keepSectionsCollapsed) openCollapsedProductSections();
  return view;
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  queryBatchesByProductIdAndActive.mockReset();
  queryBatchesByProductIdAndActive.mockResolvedValue([]);
  findLocalBarcodeConflicts.mockReset();
  findLocalBarcodeConflicts.mockResolvedValue([]);
});

beforeEach(() => {
  imageMocks.toastError.mockReset();
  imageMocks.compressImage.mockReset();
  imageMocks.compressImage.mockImplementation(async (file) => file);
});

describe('ProductFormV2', () => {
  it('reports invalid files, keeps the previous preview, and accepts a later valid selection', async () => {
    renderForm({ initialDraftValues: { image: 'https://cdn.example/old.png', imagePreview: 'https://cdn.example/old.png' } });
    const imageInputs = document.querySelectorAll('input[type="file"]');
    const gallery = imageInputs[1];
    fireEvent.change(gallery, { target: { files: [new File(['text'], 'wrong.txt', { type: 'text/plain' })] } });

    expect(imageMocks.toastError).toHaveBeenCalledWith('El archivo no es válido. Elige una imagen JPG, PNG o WebP.');
    expect(screen.getByAltText('Vista previa del producto')).toHaveAttribute('src', 'https://cdn.example/old.png');
    await waitFor(() => expect(gallery).toHaveValue(''));
    expect(screen.getByRole('button', { name: 'Guardar producto' })).toBeEnabled();

    imageMocks.toastError.mockClear();
    fireEvent.change(gallery, { target: { files: [new File([], 'empty.png', { type: 'image/png' })] } });
    expect(imageMocks.toastError).toHaveBeenCalledWith(
      'El archivo está vacío o no contiene una imagen válida. Selecciona otra imagen.'
    );
    expect(screen.getByAltText('Vista previa del producto')).toHaveAttribute('src', 'https://cdn.example/old.png');
    expect(imageMocks.compressImage).not.toHaveBeenCalled();

    imageMocks.toastError.mockClear();

    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:valid-preview'),
      revokeObjectURL: vi.fn()
    });
    imageMocks.toastError.mockClear();
    fireEvent.change(gallery, { target: { files: [new File(['image'], 'valid.png', { type: 'image/png' })] } });
    await waitFor(() => expect(screen.getByAltText('Vista previa del producto')).toHaveAttribute('src', 'blob:valid-preview'));
    expect(imageMocks.toastError).not.toHaveBeenCalled();
  });

  it('keeps the prior preview and recovers when a supported image cannot be decoded', async () => {
    renderForm({ initialDraftValues: { image: 'https://cdn.example/old.png', imagePreview: 'https://cdn.example/old.png' } });
    imageMocks.compressImage.mockRejectedValueOnce(new Error('image decode failed'));
    const gallery = document.querySelectorAll('input[type="file"]')[1];
    fireEvent.change(gallery, { target: { files: [new File(['broken'], 'broken.png', { type: 'image/png' })] } });

    await waitFor(() => expect(imageMocks.toastError).toHaveBeenCalledWith(
      'No se pudo procesar la imagen. Elige otra JPG, PNG o WebP e intenta de nuevo.'
    ));
    expect(screen.getByAltText('Vista previa del producto')).toHaveAttribute('src', 'https://cdn.example/old.png');
    await waitFor(() => expect(gallery).toHaveValue(''));
    expect(gallery).toBeEnabled();
  });

  it('allows cancel during image processing and ignores the late result after unmount', async () => {
    let finishCompression;
    imageMocks.compressImage.mockImplementationOnce(() => new Promise((resolve) => {
      finishCompression = resolve;
    }));
    const onCancel = vi.fn();
    const createObjectURL = vi.fn(() => 'blob:late-preview');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const view = renderForm({
      onCancel,
      initialDraftValues: {
        image: 'https://cdn.example/old.png',
        imagePreview: 'https://cdn.example/old.png'
      }
    });
    const gallery = document.querySelectorAll('input[type="file"]')[1];
    fireEvent.change(gallery, {
      target: { files: [new File(['image'], 'new.png', { type: 'image/png' })] }
    });

    expect(screen.getByRole('status')).toHaveTextContent('Procesando imagen');
    expect(screen.getByRole('button', { name: /Procesando imagen/ })).toBeDisabled();
    const cancelButton = screen.getByRole('button', { name: 'Cancelar' });
    expect(cancelButton).toBeEnabled();
    fireEvent.click(cancelButton);
    expect(onCancel).toHaveBeenCalledOnce();

    view.unmount();
    finishCompression(new File(['optimized'], 'new.webp', { type: 'image/webp' }));
    await waitFor(() => expect(createObjectURL).not.toHaveBeenCalled());
  });

  it.each([['null', null], ['undefined', undefined]])('mounts the real create form with productToEdit=%s', (_label, productToEdit) => {
    renderForm({ productToEdit });

    expect(screen.getByLabelText(/Nombre del producto/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Precio de venta/i)).toBeInTheDocument();
  });

  it('captures a rapid physical scanner burst only in the explicit barcode field', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    renderForm();

    const barcode = screen.getByRole('textbox', { name: /Código de barras/i });
    [...'Sku-9A'].forEach((key) => {
      fireEvent.keyDown(barcode, { key });
      vi.advanceTimersByTime(20);
    });
    fireEvent.keyDown(barcode, { key: 'Enter' });

    expect(barcode).toHaveValue('Sku-9A');

    const name = screen.getByLabelText(/Nombre del producto/i);
    [...'ABC9'].forEach((key) => {
      fireEvent.keyDown(name, { key });
      vi.advanceTimersByTime(20);
    });
    fireEvent.keyDown(name, { key: 'Enter' });
    expect(barcode).toHaveValue('Sku-9A');
  });

  it('renders main fields and hides only inventory fields when stock control is disabled', () => {
    renderForm();
    expect(screen.getByLabelText(/Nombre del producto/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Existencia inicial/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Controlar inventario/i }));
    expect(screen.queryByLabelText(/Existencia inicial/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Nombre del producto/i)).toBeInTheDocument();
  });

  it('keeps inventory controls read-only when an existing product has no recognized rubric', () => {
    renderForm({
      productToEdit: {
        id: 'legacy-unclassified', name: 'Producto histórico', rubroContext: 'future-business-kind',
        stock: 8, trackStock: true, saleType: 'bulk', unit: 'kg', expirationMode: 'STRICT',
        expiryDate: '2027-12-31', recipe: [{ ingredientId: 'ing-1', quantity: 1 }]
      }
    });

    expect(screen.getByText(/rubro histórico.*no está identificado/i)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Controlar inventario/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Fecha' })).toBeDisabled();
  });

  it('selects a newly saved category from the category manager without resetting product values', () => {
    const onOpenCategoryManager = vi.fn((onCategoryCreated) => {
      onCategoryCreated({ id: 'qa-drinks', name: 'QA Bebidas', success: true });
    });
    renderForm({
      onOpenCategoryManager,
      categories: [{ id: 'qa-drinks', name: 'QA Bebidas', isActive: true }]
    });

    const name = screen.getByLabelText(/Nombre del producto/i);
    const price = screen.getByLabelText(/Precio de venta/i);
    fireEvent.change(name, { target: { value: 'Agua mineral' } });
    fireEvent.change(price, { target: { value: '25' } });
    const manageCategories = screen.getByRole('button', { name: 'Administrar categorías' });
    expect(manageCategories).toHaveTextContent('Administrar');
    expect(manageCategories.querySelector('svg')).toHaveAttribute('width', '16');
    expect(manageCategories.querySelector('svg')).toHaveAttribute('height', '16');
    fireEvent.click(manageCategories);

    expect(onOpenCategoryManager).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('combobox', { name: 'Categoría' })).toHaveValue('qa-drinks');
    expect(name).toHaveValue('Agua mineral');
    expect(price).toHaveValue(25);
  });

  it('hydrates a legacy category_id reference when editing a product', () => {
    renderForm({
      productToEdit: { id: 'legacy-product', name: 'Producto histórico', category_id: 'legacy-category' },
      categories: [{ id: 'legacy-category', name: 'Histórica', isActive: true }]
    });

    expect(screen.getByRole('combobox', { name: 'Categoría' })).toHaveValue('legacy-category');
  });

  it('restores an edit draft and keeps its description and category after tenant readiness blocks save', async () => {
    const onSave = vi.fn().mockResolvedValue({
      success: false,
      code: 'ACTOR_TENANT_NOT_READY',
      phase: 'actor_preflight'
    });
    const onDirtyChange = vi.fn();
    renderForm({
      onSave,
      onDirtyChange,
      productToEdit: {
        id: 'soap-qa', name: 'Jabón QA', description: 'Descripción anterior',
        categoryId: 'hygiene-qa', price: 20, cost: 8
      },
      initialDraftValues: {
        id: 'soap-qa', name: 'Jabón QA', description: 'Descripción editada',
        categoryId: 'hygiene-qa', price: '20', cost: '8'
      },
      categories: [{ id: 'hygiene-qa', name: 'Higiene QA', isActive: true }]
    });

    const description = screen.getByLabelText(/Descripción/i);
    expect(description).toHaveValue('Descripción editada');
    expect(screen.getByRole('combobox', { name: 'Categoría' })).toHaveValue('hygiene-qa');

    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(description).toHaveValue('Descripción editada');
    expect(screen.getByRole('combobox', { name: 'Categoría' })).toHaveValue('hygiene-qa');
    expect(onDirtyChange).toHaveBeenCalledWith(true, expect.objectContaining({
      description: 'Descripción editada', categoryId: 'hygiene-qa'
    }));
  });

  it('restores a valid pharmacy draft when pharmacy is not the first active business type', () => {
    renderForm({
      activeRubroContext: 'abarrotes',
      businessTypes: ['abarrotes', 'farmacia'],
      initialDraftValues: {
        rubroContext: 'farmacia',
        name: 'Medicamento recuperado',
        pharmacyKind: 'medicine',
        sanitaryFraction: 'IV',
        isAntibiotic: true,
        dosageFormCode: 'tablet',
        packageType: 'box',
        packageContentAmount: '10',
        packageContentUnit: 'tableta',
        compositionIngredients: [{
          activeIngredientId: 'draft-paracetamol',
          name: 'Paracetamol',
          amount: '500',
          unit: 'mg',
          basisAmount: '1',
          basisUnit: 'tableta'
        }]
      }
    });

    expect(screen.getByRole('button', { name: 'Farmacia' })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('heading', { name: 'Datos farmacéuticos' })).toBeInTheDocument();
    expect(screen.getByLabelText(/Nombre del producto/i)).toHaveValue('Medicamento recuperado');
    expect(screen.getByLabelText(/Forma farmacéutica/)).toHaveValue('tablet');
    expect(screen.getByLabelText('Cantidad de Paracetamol')).toHaveValue(500);
    expect(screen.getByLabelText('Tipo de envase')).toHaveValue('box');
  });

  it('uses a safe active-rubro fallback for legacy drafts without valid context', () => {
    const onDirtyChange = vi.fn();
    renderForm({
      activeRubroContext: 'abarrotes',
      businessTypes: ['abarrotes', 'farmacia'],
      onDirtyChange,
      initialDraftValues: {
        rubroContext: 'unknown-rubro',
        name: 'Borrador anterior',
        pharmacyKind: 'medicine',
        dosageFormCode: 'tablet',
        compositionIngredients: [{ activeIngredientId: 'stale', name: 'Principio anterior', amount: '500', unit: 'mg' }],
        metadata: { pharmacy: { kind: 'medicine' } }
      }
    });

    expect(screen.getByRole('button', { name: 'Abarrotes' })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('heading', { name: 'Forma de venta y abastecimiento' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Forma farmacéutica')).not.toBeInTheDocument();
    const restoredValues = onDirtyChange.mock.calls.at(-1)[1];
    expect(restoredValues).toMatchObject({
      rubroContext: 'abarrotes',
      name: 'Borrador anterior',
      pharmacyKind: '',
      dosageFormCode: '',
      compositionIngredients: []
    });
    expect(restoredValues.metadata?.pharmacy).toBeUndefined();
  });

  it('keeps an existing product rubro authoritative over a conflicting draft context', () => {
    renderForm({
      activeRubroContext: 'farmacia',
      businessTypes: ['farmacia', 'abarrotes'],
      productToEdit: {
        id: 'existing-grocery-product',
        rubroContext: 'abarrotes',
        name: 'Producto existente',
        cost: 5,
        price: 10
      },
      initialDraftValues: {
        rubroContext: 'farmacia',
        name: 'Nombre editado',
        pharmacyKind: 'medicine',
        dosageFormCode: 'tablet',
        compositionIngredients: [{ activeIngredientId: 'stale', name: 'Principio anterior', amount: '500', unit: 'mg' }]
      }
    });

    expect(screen.getByRole('heading', { name: 'Forma de venta y abastecimiento' })).toBeInTheDocument();
    expect(screen.getByLabelText(/Nombre del producto/i)).toHaveValue('Nombre editado');
    expect(screen.queryByLabelText('Forma farmacéutica')).not.toBeInTheDocument();
  });

  it('shows a confirmed success when the save callback confirms the write', async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Jabón QA' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '25' } });

    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(await screen.findByRole('status')).toHaveTextContent('Producto guardado.');
  });

  it.each([
    ['repository rejection without prior message', () => ({
      success: false,
      code: 'PRODUCT_REPOSITORY_REJECTED',
      message: 'El repositorio rechazó el guardado.'
    }), 'alert', 'El repositorio rechazó el guardado.'],
    ['error object without an explicit success flag', () => ({
      error: { code: 'PRODUCT_REPOSITORY_ERROR', message: 'El repositorio devolvió un error.' }
    }), 'status', 'El repositorio devolvió un error.'],
    ['bare false result', () => false, 'status', 'No recibimos confirmación del guardado.'],
    ['missing result', () => undefined, 'status', 'No recibimos confirmación del guardado.'],
    ['uncertain Cloud result', () => ({
      success: false,
      code: 'PRODUCT_SYNC_CONFIRMATION_MISSING'
    }), 'status', 'Cloud no confirmó el resultado.'],
    ['explicit cancellation', () => ({ success: false, cancelled: true }), 'status', 'Guardado cancelado. Conservamos los cambios del formulario.'],
    ['thrown callback exception', () => { throw new Error('transport detail'); }, 'status', 'No pudimos confirmar el resultado del guardado.']
  ])('keeps the draft visible for %s', async (_name, makeResult, role, message) => {
    const onSave = vi.fn(makeResult);
    const onDirtyChange = vi.fn();
    renderForm({ onSave, onDirtyChange });
    const name = screen.getByLabelText(/Nombre del producto/i);
    fireEvent.change(name, { target: { value: 'Borrador conservado' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '25' } });

    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    expect(await screen.findByRole(role)).toHaveTextContent(message);
    expect(name).toHaveValue('Borrador conservado');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true, expect.objectContaining({ name: 'Borrador conservado' }));
  });

  it('does not duplicate a failure message already presented by the page', async () => {
    const onSave = vi.fn().mockResolvedValue({ success: false, errorPresented: true, code: 'ACTOR_TENANT_NOT_READY' });
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Jabón QA' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '25' } });

    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Nombre del producto/i)).toHaveValue('Jabón QA');
  });

  it('does not toggle inventory tracking when interacting with inventory fields or helper copy', () => {
    renderForm();
    const trackStock = screen.getByRole('checkbox', { name: /Controlar inventario/i });

    fireEvent.change(screen.getByLabelText(/Existencia inicial/i), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText(/Alerta de stock bajo/i), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('heading', { name: 'Inventario' }));

    expect(trackStock).toBeChecked();
    fireEvent.click(trackStock);
    expect(trackStock).not.toBeChecked();
  });

  it('keeps the Apparel variants switch named and associated with its visible control', () => {
    renderForm({ activeRubroContext: 'apparel', features: { hasVariants: true } });
    const toggle = screen.getByRole('checkbox', { name: /producto tiene variantes/i });
    expect(toggle.closest('.product-form-v2')).toHaveClass('product-form-v2--apparel');
    expect(toggle).toHaveAttribute('aria-labelledby', 'product-v2-has-variants-label');
    expect(toggle.nextElementSibling).toHaveAttribute('for', toggle.id);
  });

  it('places grocery classification and identity before the sale, pricing and inventory stages', () => {
    renderForm();
    const selector = screen.getByRole('radiogroup', { name: /qué estás agregando/i });
    expect(selector).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Unidad/i })).toHaveAttribute('aria-checked', 'true');
    expect(selector.compareDocumentPosition(screen.getByLabelText(/Nombre del producto/i)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const sale = screen.getByRole('heading', { name: 'Venta y unidad' });
    const price = screen.getByRole('heading', { name: 'Costo y precio' });
    const inventory = screen.getByRole('heading', { name: 'Inventario' });
    expect(sale.compareDocumentPosition(price) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(price.compareDocumentPosition(inventory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ['abarrotes', 'Forma de venta y abastecimiento'],
    ['hardware', 'Medidas, venta y abastecimiento'],
    ['verduleria/fruteria', 'Duración y conservación'],
    ['apparel', 'Tallas, colores y variantes'],
    ['farmacia', 'Datos farmacéuticos'],
    ['food_service', 'Preparación y venta'],
    ['otro', 'Detalles del producto']
  ])('keeps contextual capture and places details by dependency for %s', (rubro, detailTitle) => {
    const { container } = renderForm({
      activeRubroContext: rubro,
      ...(rubro === 'farmacia' ? { initialDraftValues: { rubroContext: rubro, pharmacyKind: 'medicine' } } : {})
    });
    const identity = container.querySelector('.product-form-v2__identity');
    const rubric = screen.getAllByRole('heading', { name: detailTitle })[0];
    const pricing = screen.getByRole('heading', { name: 'Costo y precio' });
    const inventory = screen.getByRole('heading', { name: 'Inventario' });
    expect(identity.compareDocumentPosition(pricing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pricing.compareDocumentPosition(inventory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    if (rubro === 'apparel') {
      expect(pricing.compareDocumentPosition(rubric) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(rubric.compareDocumentPosition(inventory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } else {
      expect(inventory.compareDocumentPosition(rubric) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('preserves shared product identity and pricing while resetting incompatible rubro configuration', () => {
    renderForm({ activeRubroContext: 'abarrotes', businessTypes: ['abarrotes', 'apparel'] });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Producto compartido' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Código de barras' }), { target: { value: 'SKU-123' } });
    fireEvent.change(screen.getByLabelText(/Costo por pieza/i), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta por pieza/i), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('radio', { name: 'A granel' }));
    fireEvent.change(screen.getByLabelText(/Existencia inicial/i), { target: { value: '6' } });

    fireEvent.click(screen.getByRole('button', { name: 'Ropa y accesorios' }));
    fireEvent.click(screen.getByRole('button', { name: 'Abarrotes' }));

    expect(screen.getByLabelText(/Nombre del producto/i)).toHaveValue('Producto compartido');
    expect(screen.getByRole('textbox', { name: 'Código de barras' })).toHaveValue('SKU-123');
    expect(screen.getByLabelText(/Costo por pieza/i)).toHaveValue(5);
    expect(screen.getByLabelText(/Precio de venta por pieza/i)).toHaveValue(20);
    expect(screen.getByRole('radio', { name: 'Unidad' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText(/Unidad de venta/i)).toHaveValue('pza');
    expect(screen.getByLabelText(/Existencia inicial/i)).toHaveValue(0);
  });

  it('uses destination capabilities when real rubro changes reset specialized defaults', () => {
    const onDirtyChange = vi.fn();
    const getFeaturesForRubro = vi.fn((rubro) => ({ hasExpiry: rubro === 'farmacia' }));
    renderForm({
      activeRubroContext: 'abarrotes',
      businessTypes: ['abarrotes', 'farmacia'],
      features: { hasExpiry: false, getFeaturesForRubro },
      onDirtyChange
    });

    fireEvent.click(screen.getByRole('button', { name: 'Farmacia' }));

    expect(getFeaturesForRubro).toHaveBeenCalledWith('farmacia');
    expect(onDirtyChange.mock.calls.at(-1)[1]).toMatchObject({
      rubroContext: 'farmacia',
      expirationMode: 'STRICT'
    });
  });

  it('does not submit the main product when Enter is pressed in secondary fields, while buttons keep native activation', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => true);
    renderForm({
      activeRubroContext: 'apparel',
      initialDraftValues: {
        rubroContext: 'apparel',
        name: 'Playera QA',
        price: '200',
        cost: '100',
        hasVariants: true,
        quickVariants: [{ id: 'variant-enter', talla: 'S', color: 'Negro', sku: '', stock: '1', cost: '100', price: '200' }]
      },
      onSave
    });

    const color = screen.getByRole('textbox', { name: 'Color para las nuevas tallas' });
    color.focus();
    await user.keyboard('{Enter}');
    expect(onSave).not.toHaveBeenCalled();

    const preset = screen.getByRole('button', { name: 'XS - L' });
    preset.focus();
    await user.keyboard('{Enter}');
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText('Total pzas: 5')).toBeInTheDocument();
  });

  it('opens alerts before focusing an invalid field and supports summary navigation', async () => {
    const onSave = vi.fn();
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{ width: 1, height: 1 }]);
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Producto de prueba' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '10' } });
    const alerts = screen.getByRole('button', { name: /Alertas y almacenamiento/i });
    fireEvent.click(alerts);
    const maxStock = screen.getByLabelText('Stock máximo');
    fireEvent.change(maxStock, { target: { value: '-1' } });
    fireEvent.click(alerts);
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(screen.getByLabelText('Stock máximo')).toHaveFocus(), { timeout: 1000 });
    const reopenedMaxStock = screen.getByLabelText('Stock máximo');
    expect(alerts).toHaveAttribute('aria-expanded', 'true');
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Stock máximo: El stock máximo no puede ser negativo/i }));
    expect(reopenedMaxStock).toHaveFocus();
  });

  it('keeps pharmacy specialties collapsed until requested and retains their draft when toggled', () => {
    const { container } = renderForm({
      activeRubroContext: 'farmacia',
      keepSectionsCollapsed: true,
      initialDraftValues: {
        rubroContext: 'farmacia', pharmacyKind: 'medicine',
        compositionIngredients: [{ activeIngredientId: 'draft-ai', name: 'Paracetamol', amount: '500', unit: 'mg', basisAmount: '1', basisUnit: 'tableta' }]
      }
    });
    const composition = screen.getByRole('button', { name: /Composición y presentación/ });
    expect(composition).toHaveAttribute('aria-expanded', 'false');
    expect(container.querySelector('#product-v2-composition-amount-0')).toBeNull();
    fireEvent.click(composition);
    const amount = screen.getByLabelText('Cantidad de Paracetamol');
    fireEvent.change(amount, { target: { value: '650' } });
    fireEvent.click(composition);
    expect(container.querySelector('#product-v2-composition-amount-0')?.closest('[hidden]')).not.toBeNull();
    fireEvent.click(composition);
    expect(screen.getByLabelText('Cantidad de Paracetamol')).toHaveValue(650);
    expect(container.querySelectorAll('.product-form-v2__accordion-trigger[aria-expanded="true"]')).toHaveLength(1);
  });

  it('supports arrow-key movement across commercial type radios', () => {
    renderForm();
    const unit = screen.getByRole('radio', { name: 'Unidad' });
    unit.focus();
    fireEvent.keyDown(unit, { key: 'ArrowRight' });
    const bulk = screen.getByRole('radio', { name: 'A granel' });
    expect(bulk).toHaveAttribute('aria-checked', 'true');
    expect(bulk).toHaveFocus();
    fireEvent.keyDown(bulk, { key: 'ArrowRight' });
    expect(screen.getByRole('radio', { name: 'Fraccionado' })).toHaveAttribute('aria-checked', 'true');
  });

  it('uses canonical sale and purchase unit selects and restores the compact wholesale action', () => {
    renderForm({ features: { hasExpiry: true, hasWholesale: true } });

    const saleUnit = screen.getByLabelText(/Unidad de venta/i);
    expect(saleUnit.tagName).toBe('SELECT');
    expect(saleUnit).toHaveValue('pza');
    fireEvent.click(screen.getByRole('radio', { name: /A granel/i }));
    expect(saleUnit).toHaveValue('kg');
    fireEvent.click(screen.getByRole('radio', { name: /Fraccionado/i }));

    const purchaseUnit = screen.getByLabelText(/Unidad de compra/i);
    expect(purchaseUnit.tagName).toBe('SELECT');
    expect(Array.from(purchaseUnit.options).map((option) => option.value)).toContain('caja');
    expect(screen.getByRole('button', { name: /Configurar mayoreo/i })).toBeInTheDocument();
  });

  it('exposes hardware sale modes, canonical measure units, and conversion setup', () => {
    renderForm({ activeRubroContext: 'hardware' });

    const selector = screen.getByRole('radiogroup');
    expect(screen.getByRole('radio', { name: /Por pieza/i })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: /Por medida o peso/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Fraccionado/i })).toBeInTheDocument();

    const saleUnit = screen.getByLabelText(/Unidad de venta/i);
    expect(saleUnit).toHaveValue('pza');

    fireEvent.click(screen.getByRole('radio', { name: /Por medida o peso/i }));
    expect(Array.from(saleUnit.options).map((option) => option.value)).toEqual(['kg', 'g', 'lt', 'ml', 'mt', 'cm', 'ft', 'in', 'gal']);
    expect(Array.from(saleUnit.options).find((option) => option.value === 'mt')).toHaveTextContent('Metro (m)');
    expect(saleUnit).toHaveValue('kg');

    fireEvent.click(screen.getByRole('radio', { name: /Fraccionado/i }));
    expect(screen.getByRole('heading', { name: /lo compras/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/Unidad de compra/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: /Por pieza/i }));
    expect(screen.getByLabelText(/Unidad de venta/i)).toHaveValue('pza');
    expect(screen.queryByLabelText(/Unidad de compra/i)).not.toBeInTheDocument();
    expect(selector).toBeInTheDocument();
  });

  it('places the produce sale mode before pricing and limits weight units to kg and g', () => {
    renderForm({ activeRubroContext: 'verduleria/fruteria' });

    const selector = screen.getByRole('radiogroup', { name: /vendes este producto/i });
    const unit = screen.getByLabelText(/Unidad de venta/i);
    expect(screen.getByRole('radio', { name: /Por peso/i })).toHaveAttribute('aria-checked', 'true');
    expect(unit).toHaveValue('kg');
    expect(Array.from(unit.options).map((option) => option.value)).toEqual(['kg', 'g']);
    expect(selector.compareDocumentPosition(screen.getByLabelText(/Costo por kilogramo/i)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(screen.getAllByRole('radio', { name: /Por peso/i })).toHaveLength(1);
    expect(screen.getByRole('group', { name: /Caducidad/i })).toBeInTheDocument();
  });

  it('keeps produce sale modes and units coherent while switching between piece and weight', async () => {
    const onSave = vi.fn(() => true);
    renderForm({ activeRubroContext: 'verduleria/fruteria', onSave });

    fireEvent.click(screen.getByRole('radio', { name: /Por pieza/i }));
    expect(screen.getByRole('radio', { name: /Por pieza/i })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByLabelText(/Unidad de venta/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Se venderá por pieza o unidad/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Precio de venta por pieza/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: /Por peso/i }));
    const unit = screen.getByLabelText(/Unidad de venta/i);
    expect(unit).toHaveValue('kg');
    fireEvent.change(unit, { target: { value: 'g' } });
    expect(unit).toHaveValue('g');

    fireEvent.click(screen.getByRole('radio', { name: /Por pieza/i }));
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Manzana' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta por pieza/i), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({ saleType: 'unit', unit: 'pza' });
  });

  it('hydrates existing produce products with their canonical sale mode and weight unit', () => {
    renderForm({
      activeRubroContext: 'verduleria/fruteria',
      productToEdit: { id: 'produce-g', name: 'Uvas', cost: 15, price: 30, saleType: 'bulk', unit: 'g' }
    });

    expect(screen.getByRole('radio', { name: /Por peso/i })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText(/Unidad de venta/i)).toHaveValue('g');
  });

  it('normalizes existing produce unit sales to pieces', () => {
    renderForm({
      activeRubroContext: 'verduleria/fruteria',
      productToEdit: {
        id: 'produce-unit', name: 'Aguacate', cost: 10, price: 20,
        rubroContext: 'verduleria/fruteria', saleType: 'unit', unit: 'kg'
      }
    });

    expect(screen.getByRole('radio', { name: /Por pieza/i })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByLabelText(/Unidad de venta/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Precio de venta por pieza/i)).toBeInTheDocument();
  });

  it('calculates and saves the fractioned unit cost from purchase cost and content', async () => {
    const onSave = vi.fn(() => true);
    renderForm({ onSave });

    fireEvent.click(screen.getByRole('radio', { name: /Fraccionado/i }));
    fireEvent.change(screen.getByLabelText(/Unidad de compra/i), { target: { value: 'caja' } });
    fireEvent.change(screen.getByLabelText(/Contenido por caja/i), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText(/Costo de la caja/i), { target: { value: '120' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta por pieza/i), { target: { value: '15' } });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Galletas' } });

    await waitFor(() => expect(screen.getAllByText('$10.00').length).toBeGreaterThan(0));
    expect(screen.getByText(/Ganancia estimada: \$5.00 por pieza/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      cost: 10,
      price: 15,
      conversionFactor: { enabled: true, purchaseUnit: 'caja', factor: 12, purchaseCost: 120 }
    });
  });

  it('passes the V2 save-and-add-another intent and keeps the form open', async () => {
    const onSave = vi.fn(() => ({ success: true, message: 'Guardado sin navegar.' }));
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Segundo producto' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar y agregar otro/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][2]).toMatchObject({ intent: 'save_and_add_another', keepFormOpen: true, source: 'product-form-v2' });
    expect(screen.getByRole('status')).toHaveTextContent(/Guardado sin navegar/i);
    expect(screen.getByLabelText(/Nombre del producto/i)).toHaveValue('');
  });

  it('does not submit the same product twice while a save is pending', async () => {
    let resolveSave;
    const onSave = vi.fn(() => new Promise((resolve) => { resolveSave = resolve; }));
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Sin duplicados' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '25' } });

    const saveButton = screen.getByRole('button', { name: /Guardar producto/i });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    resolveSave(true);
  });

  it('uses the latest batch-confirmed parent version on an apparel partial-save retry', async () => {
    const onSave = vi.fn()
      .mockResolvedValueOnce({
        partial: true,
        productRebase: { id: 'product-1', serverVersion: 12 },
        appliedVariants: { updated: [], created: [], removed: [] }
      })
      .mockResolvedValueOnce({ success: true });
    renderForm({
      activeRubroContext: 'apparel',
      features: { hasVariants: true },
      productToEdit: { id: 'product-1', name: 'Camisa', cost: 10, price: 20, serverVersion: 10 },
      onSave
    });

    const saveButton = screen.getByRole('button', { name: /Guardar producto/i });
    fireEvent.click(saveButton);
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][1]).toMatchObject({ serverVersion: 10 });

    fireEvent.click(saveButton);
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1][1]).toMatchObject({ id: 'product-1', serverVersion: 12 });
  });

  it('uses canonical unit options for restaurant ingredients instead of free text', () => {
    renderForm({ activeRubroContext: 'food_service' });
    expect(screen.getByRole('radiogroup', { name: /qué estás agregando/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /Insumo/i }));
    const unit = screen.getByLabelText('Unidad');
    expect(unit.tagName).toBe('SELECT');
    expect(Array.from(unit.options).map((option) => option.text)).toEqual([
      'Pieza / unidad', 'Kilogramo (kg)', 'Gramo (g)', 'Litro (L)', 'Mililitro (ml)'
    ]);
    fireEvent.change(unit, { target: { value: 'kg' } });
    expect(unit).toHaveValue('kg');
  });

  it('keeps apparel variant inputs editable after variants are enabled', () => {
    renderForm({ activeRubroContext: 'apparel', features: { hasVariants: true } });
    const variantsToggle = screen.getByRole('checkbox', { name: /producto tiene variantes/i });
    expect(screen.getAllByRole('checkbox', { name: /producto tiene variantes/i })).toHaveLength(1);
    fireEvent.click(variantsToggle);
    expect(variantsToggle).toBeChecked();

    const color = screen.getByPlaceholderText('Color');
    const size = screen.getByPlaceholderText('Talla');
    const stock = screen.getByPlaceholderText('0');
    fireEvent.change(color, { target: { value: 'neg' } });
    fireEvent.change(size, { target: { value: 'M' } });
    fireEvent.change(stock, { target: { value: '3' } });

    fireEvent.click(screen.getByRole('button', { name: /Agregar variante manual/i }));
    fireEvent.click(screen.getByRole('button', { name: /Agregar variante manual/i }));
    fireEvent.click(screen.getByRole('button', { name: /Agregar variante manual/i }));
    const colors = screen.getAllByPlaceholderText('Color');
    fireEvent.change(colors[3], { target: { value: 'azul' } });

    expect(color).toHaveValue('neg');
    expect(size).toHaveValue('M');
    expect(stock).toHaveValue(3);
    expect(colors).toHaveLength(4);
    expect(colors[3]).toHaveValue('azul');
  });

  it('shows active produce inventory and opens the existing batch manager', async () => {
    queryBatchesByProductIdAndActive.mockResolvedValue([{
      id: 'produce-batch-1', productId: 'produce-1', isActive: true,
      expiryDate: '2026-08-11T00:00:00.000Z', manufacturerBatchId: 'FRUTA-11'
    }]);
    const onOpenBatches = vi.fn();
    const product = {
      id: 'produce-1', name: 'Manzanas', price: 20, cost: 10, stock: 5,
      rubroContext: 'verduleria/fruteria', expirationMode: 'STRICT', expiryDate: '2026-08-11'
    };
    renderForm({ activeRubroContext: 'verduleria/fruteria', productToEdit: product, onOpenBatches });

    await waitFor(() => expect(screen.getByText('1 lote activo')).toBeInTheDocument());
    expect(screen.getByLabelText(/Inventario por lotes/i)).toBeInTheDocument();
    expect(screen.getByText(/Pr.xima caducidad:/i)).toHaveTextContent('11/08/2026');
    expect(screen.getByText(/Lote:/i)).toHaveTextContent('FRUTA-11');
    expect(screen.queryByLabelText(/Fecha de caducidad inicial/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Ver lotes/i }));
    expect(onOpenBatches).toHaveBeenCalledWith(product);
  });

  it('separates current produce batch expiry from the shelf-life default while editing', async () => {
    queryBatchesByProductIdAndActive.mockResolvedValue([{
      id: 'produce-batch-2', productId: 'produce-2', isActive: true,
      expiryDate: '2026-08-11T00:00:00.000Z'
    }]);
    renderForm({
      activeRubroContext: 'verduleria/fruteria',
      productToEdit: {
        id: 'produce-2', name: 'Peras', price: 20, cost: 10, stock: 5,
        rubroContext: 'verduleria/fruteria', expirationMode: 'SHELF_LIFE',
        shelfLifeValue: 7, shelfLifeUnit: 'days'
      }
    });

    await waitFor(() => expect(screen.getByText(/Pr.xima caducidad:/i)).toHaveTextContent('11/08/2026'));
    expect(screen.getByLabelText(/Vida .til promedio/i)).toHaveValue(7);
    expect(screen.getByText(/La vida .til seleccionada se aplicar./i)).toBeInTheDocument();
    expect(screen.getByText(/La fecha del inventario actual se administra desde/i)).toBeInTheDocument();
  });

  it('explains that produce expiration settings require stock tracking', () => {
    renderForm({ activeRubroContext: 'verduleria/fruteria' });

    fireEvent.click(screen.getByRole('checkbox', { name: /Controlar inventario/i }));

    expect(screen.getByText(/La caducidad y vida .til est.n disponibles cuando controlas el inventario/i)).toBeInTheDocument();
  });

  it('shows batch summary instead of initial batch inputs when editing a medicine', () => {
    const onOpenBatches = vi.fn();
    const product = {
      id: 'med-1', name: 'Medicamento', price: 20, cost: 12, stock: 10,
      rubroContext: 'farmacia', expirationMode: 'STRICT', activeSubstance: 'PARACETAMOL',
      laboratory: 'Laboratorio', presentation: 'Caja', prescriptionType: 'otc', requiresPrescription: false
    };
    renderForm({ activeRubroContext: 'farmacia', productToEdit: product, onOpenBatches });

    expect(screen.getByLabelText(/Inventario por lotes/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Fecha de caducidad inicial/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Lote del fabricante/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Esta configuración se aplicará/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Registrar lote/i }));
    expect(onOpenBatches).toHaveBeenCalledWith(product);
  });
});

describe('ProductFormV2 restored pharmacy inventory threshold', () => {
  const renderPharmacy = (props = {}) => renderForm({
    activeRubroContext: 'farmacia',
    businessTypes: ['farmacia', 'abarrotes'],
    keepSectionsCollapsed: true,
    ...props
  });

  it.each([
    ['number', 10, 10],
    ['numeric string', '10', 10]
  ])('keeps a valid %s minStock draft through cost and margin edits and save', async (_label, minStock, payloadMinStock) => {
    const onDirtyChange = vi.fn();
    const onSave = vi.fn(() => true);
    renderPharmacy({
      onDirtyChange,
      onSave,
      initialDraftValues: {
        rubroContext: 'farmacia', name: 'Medicamento sintético', pharmacyKind: 'other',
        cost: '15', price: '30', margin: '50', minStock
      }
    });

    const minimum = screen.getByLabelText(/Alerta de stock bajo/i);
    expect(minimum.value).toBe('10');
    await waitFor(() => expect(onDirtyChange.mock.calls.at(-1)?.[1]).toMatchObject({ minStock }));

    fireEvent.change(screen.getByLabelText(/Costo por/i), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText('Margen'), { target: { value: '25' } });

    expect(minimum.value).toBe('10');
    await waitFor(() => expect(onDirtyChange.mock.calls.at(-1)?.[1]).toMatchObject({ minStock }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0][0]).toMatchObject({ minStock: payloadMinStock, stock: 0, cost: 20 });
  });

  it('preserves a newly entered threshold when opening and closing image and organization', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => true);
    const onDirtyChange = vi.fn();
    renderPharmacy({ onSave, onDirtyChange, initialDraftValues: {
      rubroContext: 'farmacia', name: 'Producto de farmacia', pharmacyKind: 'other',
      cost: '15', price: '30', margin: '50'
    } });
    const minimum = screen.getByLabelText(/Alerta de stock bajo/i);
    const details = screen.getByRole('button', { name: /Imagen y organización/i });
    expect(minimum.value).toBe('');
    expect(details).toHaveAttribute('aria-expanded', 'false');
    await user.type(minimum, '3');
    expect(minimum).toHaveValue(3);
    await user.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(minimum).toHaveValue(3);
    await user.click(details);
    await user.click(details);
    expect(minimum).toHaveValue(3);
    expect(onDirtyChange.mock.calls.at(-1)?.[1]).toMatchObject({ minStock: '3' });
    await user.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0][0]).toMatchObject({ minStock: 3 });
  });

  it('releases focused threshold on wheel without rewriting its value', async () => {
    const user = userEvent.setup();
    renderPharmacy();
    const minimum = screen.getByLabelText(/Alerta de stock bajo/i);
    await user.type(minimum, '3');
    expect(minimum).toHaveFocus();
    fireEvent.wheel(minimum, { deltaY: 100 });
    expect(minimum).not.toHaveFocus();
    expect(minimum).toHaveValue(3);
  });

  it.each([
    ['zero', 0, '0', 0],
    ['empty', '', '', null],
    ['absent', undefined, '', null]
  ])('preserves the %s threshold representation without coercion', async (_label, minStock, domValue, payloadMinStock) => {
    const onSave = vi.fn(() => true);
    const draft = {
      rubroContext: 'farmacia', name: 'Medicamento sintético', pharmacyKind: 'other',
      cost: '15', price: '30', margin: '50'
    };
    if (minStock !== undefined) draft.minStock = minStock;
    renderPharmacy({ onSave, initialDraftValues: draft });

    expect(screen.getByLabelText(/Alerta de stock bajo/i).value).toBe(domValue);
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0][0].minStock).toBe(payloadMinStock);
  });

  it('keeps an existing pharmacy product threshold while recalculating its margin', async () => {
    const onSave = vi.fn(() => true);
    renderPharmacy({
      onSave,
      productToEdit: {
        id: 'synthetic-pharmacy-edit', rubroContext: 'farmacia', name: 'Producto de farmacia',
        cost: 15, price: 30, stock: 2, minStock: 10, trackStock: true,
        metadata: { pharmacy: { kind: 'other' } }
      }
    });

    const minimum = screen.getByLabelText(/Alerta de stock bajo/i);
    expect(minimum.value).toBe('10');
    fireEvent.change(screen.getByLabelText(/Costo por/i), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '40' } });
    expect(minimum.value).toBe('10');
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0][0]).toMatchObject({ minStock: 10, stock: 2, cost: 20 });
  });

  it.each([
    ['legacy without context', { name: 'Borrador legacy', minStock: 10 }],
    ['incompatible context', { rubroContext: 'food_service', name: 'Borrador de otro rubro', minStock: 10 }]
  ])('does not restore minStock from a %s draft', (_label, initialDraftValues) => {
    renderPharmacy({ initialDraftValues });
    expect(screen.getByLabelText(/Alerta de stock bajo/i).value).toBe('');
  });
});

describe('ProductFormV2 live validation after an invalid save', () => {
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
  const inlineError = (id) => document.getElementById(id);

  it('removes corrected errors and keeps focus where the operator is typing', async () => {
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{ width: 1, height: 1 }]);
    const onSave = vi.fn(() => true);
    renderForm({ onSave });
    const name = screen.getByLabelText(/Nombre del producto/i);
    const price = screen.getByLabelText(/Precio de venta/i);

    save();
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveAttribute('aria-describedby', 'product-v2-name-error');
    expect(screen.getByText('No se puede guardar todavía.')).toBeInTheDocument();

    price.focus();
    fireEvent.change(name, { target: { value: 'Producto válido' } });
    expect(price).toHaveFocus();
    expect(name).toHaveAttribute('aria-invalid', 'false');
    expect(name).not.toHaveAttribute('aria-describedby');

    fireEvent.change(price, { target: { value: '25' } });
    expect(price).toHaveFocus();
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('keeps an error and its accessible description while the value is still invalid', () => {
    renderForm({ initialDraftValues: {
      rubroContext: 'abarrotes', name: '', cost: '5', price: '10', margin: '50', trackStock: false
    } });
    const name = screen.getByLabelText(/Nombre del producto/i);

    save();
    expect(inlineError('product-v2-name-error')).toHaveTextContent('El nombre es obligatorio.');
    fireEvent.change(name, { target: { value: '   ' } });

    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveAttribute('aria-describedby', 'product-v2-name-error');
    expect(inlineError('product-v2-name-error')).toHaveTextContent('El nombre es obligatorio.');
    expect(screen.getByText('No se puede guardar todavía.')).toBeInTheDocument();
  });

  it('revalidates the cost, price and margin relationship from the shared validator', () => {
    renderForm({ productToEdit: {
      id: 'margin-revalidation', name: 'Producto de prueba', cost: 15, price: 30, trackStock: false
    } });
    const cost = screen.getByLabelText(/Costo por/i);
    const price = screen.getByLabelText(/Precio de venta/i);
    const margin = screen.getByLabelText('Margen');

    fireEvent.change(margin, { target: { value: '101' } });
    save();
    expect(inlineError('product-v2-margin-help')).toHaveTextContent(/El margen.*menor que 100/i);
    fireEvent.change(cost, { target: { value: '20' } });
    expect(inlineError('product-v2-margin-help')).toHaveTextContent(/El margen.*menor que 100/i);

    fireEvent.change(price, { target: { value: '40' } });
    expect(margin).toHaveValue(50);
    expect(margin).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
  });

  it('updates min and max stock errors and their aria description after correction', () => {
    renderForm({ initialDraftValues: {
      rubroContext: 'abarrotes', name: 'Producto con límites', cost: '5', price: '10', margin: '50',
      minStock: '10', maxStock: '5'
    } });
    const maxStock = screen.getByLabelText('Stock máximo');

    save();
    expect(maxStock).toHaveAttribute('aria-invalid', 'true');
    expect(maxStock).toHaveAttribute('aria-describedby', 'product-v2-max-stock-error');
    expect(inlineError('product-v2-max-stock-error')).toHaveTextContent('El máximo no puede ser menor que el mínimo.');

    fireEvent.change(maxStock, { target: { value: '12' } });
    expect(maxStock).toHaveAttribute('aria-invalid', 'false');
    expect(maxStock).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
  });

  it('revalidates pharmacy composition and presentation when the article type changes', () => {
    renderForm({
      activeRubroContext: 'farmacia',
      initialDraftValues: {
        rubroContext: 'farmacia', name: 'Medicamento sintético', pharmacyKind: 'medicine',
        cost: '15', price: '30', margin: '50', compositionIngredients: []
      }
    });
    const kind = screen.getByLabelText('Tipo de artículo');

    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
    save();
    expect(inlineError('product-v2-composition-error')).toHaveTextContent(/Agrega al menos un principio activo/i);
    expect(inlineError('product-v2-commercial-presentation-error')).toHaveTextContent(/Completa el tipo de envase/i);
    expect(screen.getByText('No se puede guardar todavía.')).toBeInTheDocument();

    kind.focus();
    fireEvent.change(kind, { target: { value: 'other' } });
    expect(kind).toHaveFocus();
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
    expect(screen.queryByText(/Agrega al menos un principio activo/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Forma farmacéutica')).not.toBeInTheDocument();
  });

  it('revalidates expiration mode when shelf-life and expiry data stop conflicting', () => {
    renderForm({
      activeRubroContext: 'farmacia',
      initialDraftValues: {
        rubroContext: 'farmacia', name: 'Producto sintético', pharmacyKind: 'other',
        cost: '15', price: '30', margin: '50', expirationMode: 'STRICT', shelfLifeValue: '3'
      }
    });
    save();
    expect(inlineError('product-v2-expiration-mode-error')).toHaveTextContent('La fecha concreta y la vida útil no pueden coexistir.');

    const shelfLifeMode = screen.getByRole('button', { name: 'Vida útil' });
    fireEvent.click(shelfLifeMode);
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
    expect(screen.queryByText('La fecha concreta y la vida útil no pueden coexistir.')).not.toBeInTheDocument();
  });

  it('revalidates sanitary classification when an antibiotic flag is corrected', () => {
    renderForm({
      activeRubroContext: 'farmacia',
      initialDraftValues: {
        rubroContext: 'farmacia', name: 'Medicamento sintético', pharmacyKind: 'medicine',
        cost: '15', price: '30', margin: '50', sanitaryFraction: 'V', isAntibiotic: true,
        dosageFormCode: 'tablet', packageType: 'box', packageContentAmount: '10', packageContentUnit: 'tableta',
        compositionIngredients: [{
          activeIngredientId: 'synthetic-ai', name: 'Paracetamol', amount: '500', unit: 'mg',
          basisAmount: '1', basisUnit: 'tableta'
        }]
      }
    });
    save();
    expect(inlineError('product-v2-sanitary-fraction-error')).toHaveTextContent('Un antibiótico sujeto a receta no puede clasificarse como medicamento sin receta.');

    const antibiotic = screen.getByRole('checkbox', { name: /Antibiótico sujeto a controles adicionales/i });
    fireEvent.click(antibiotic);
    expect(antibiotic).not.toBeChecked();
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
    expect(screen.queryByText('Un antibiótico sujeto a receta no puede clasificarse como medicamento sin receta.')).not.toBeInTheDocument();
  });

  it('revalidates variant and recipe errors when their controlling type changes', () => {
    const apparel = renderForm({
      activeRubroContext: 'apparel', features: { hasVariants: true },
      initialDraftValues: {
        rubroContext: 'apparel', name: 'Camisa sintética', cost: '10', price: '20', margin: '50',
        hasVariants: true, quickVariants: [{ talla: 'M', color: '', sku: '' }]
      }
    });
    save();
    expect(inlineError('product-v2-variants-error')).toHaveTextContent('Cada variante debe tener talla y color.');
    fireEvent.change(screen.getByPlaceholderText('Color'), { target: { value: 'Azul' } });
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
    apparel.unmount();

    renderForm({
      activeRubroContext: 'food_service',
      initialDraftValues: {
        rubroContext: 'food_service', name: 'Plato sintético', restaurantType: 'dish',
        productType: 'sellable', cost: '10', price: '20', margin: '50',
        recipe: [{ ingredientId: 'synthetic-ingredient', quantity: 0 }]
      }
    });
    save();
    expect(inlineError('product-v2-recipe-error')).toHaveTextContent('La receta contiene ingredientes incompletos.');
    fireEvent.click(screen.getByRole('radio', { name: /Insumo/i }));
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
    expect(screen.queryByText('La receta contiene ingredientes incompletos.')).not.toBeInTheDocument();
  });

  it('retains external persistence failures when local validation is already valid', async () => {
    const onSave = vi.fn().mockResolvedValue({
      success: false, code: 'ACTOR_TENANT_NOT_READY', message: 'El tenant aún no está listo para guardar.'
    });
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Producto válido' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '25' } });
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('El tenant aún no está listo para guardar.');

    fireEvent.change(screen.getByLabelText(/Descripción/i), { target: { value: 'Cambio sin relación con el tenant' } });
    expect(screen.getByRole('alert')).toHaveTextContent('El tenant aún no está listo para guardar.');
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
  });
});

describe('ProductFormV2 duplicate barcode protection', () => {
  const alreadyRegistered = {
    id: 'sodio', name: 'Bicarbonato De Sodio', barcode: '7501400800069',
    isActive: true, stock: 0, trackStock: true, price: 12
  };

  it('shows the existing product, blocks save, and offers safe editing', async () => {
    findLocalBarcodeConflicts.mockResolvedValue([alreadyRegistered]);
    const onSave = vi.fn(async () => ({ success: true }));
    const onOpenExisting = vi.fn();
    renderForm({ onSave, onOpenExisting });

    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Bicarbonato Nordin' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '15' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Código de barras/i }), { target: { value: '7501400800069' } });

    expect(await screen.findByText('Bicarbonato De Sodio')).toBeInTheDocument();
    expect(screen.getByText('Stock: 0', { exact: false })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).not.toHaveBeenCalled());
    expect(screen.getByRole('textbox', { name: /Código de barras/i })).toHaveValue('7501400800069');

    fireEvent.click(screen.getByRole('button', { name: 'Editar existente' }));
    expect(onOpenExisting).toHaveBeenCalledWith(alreadyRegistered);
  });

  it('summarizes a blocking local duplicate and retains it after an unrelated edit', async () => {
    findLocalBarcodeConflicts.mockResolvedValue([alreadyRegistered]);
    const onSave = vi.fn(() => true);
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Bicarbonato Nordin' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '15' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Código de barras/i }), { target: { value: '7501400800069' } });
    await screen.findByText('Bicarbonato De Sodio');

    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    const summary = await screen.findByText('No se puede guardar todavía.');
    expect(summary.parentElement).toHaveTextContent(/Código de barras/);
    expect(summary.parentElement).toHaveTextContent('Este código ya pertenece a otro producto.');
    const barcodeQueries = findLocalBarcodeConflicts.mock.calls.length;

    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Bicarbonato editado' } });
    expect(summary.parentElement).toHaveTextContent('Este código ya pertenece a otro producto.');
    expect(findLocalBarcodeConflicts).toHaveBeenCalledTimes(barcodeQueries);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('does not clear the form on Save and add another with a collision', async () => {
    findLocalBarcodeConflicts.mockResolvedValue([alreadyRegistered]);
    const onSave = vi.fn(async () => true);
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Segundo' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '10' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Código de barras/i }), { target: { value: '7501400800069' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar y agregar otro/i }));
    await screen.findAllByText('Este código ya pertenece a otro producto.');
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/Nombre del producto/i)).toHaveValue('Segundo');
    expect(screen.queryByText('Producto guardado. Puedes capturar el siguiente.')).not.toBeInTheDocument();
  });

  it('allows editing the same barcode without false conflicts', async () => {
    findLocalBarcodeConflicts.mockResolvedValue([alreadyRegistered]);
    const onSave = vi.fn(async () => true);
    renderForm({ onSave, productToEdit: {
      ...alreadyRegistered, name: 'Bicarbonato De Sodio', rubroContext: 'abarrotes',
      cost: 5, price: 12, trackStock: false
    } });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Sodio editado' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(findLocalBarcodeConflicts).not.toHaveBeenCalled();
  });

  it('surfaces a Cloud duplicate rejection without marking the form saved', async () => {
    findLocalBarcodeConflicts.mockResolvedValue([]);
    const onSave = vi.fn(async () => ({ success: false, code: 'DUPLICATE_PRODUCT_KEY' }));
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Producto' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '20' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Código de barras/i }), { target: { value: '009955' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await screen.findByText(/Cloud rechazó la operación/i);
    expect(screen.getByRole('textbox', { name: /Código de barras/i })).toHaveValue('009955');
    const summary = document.querySelector('.product-form-v2__error-summary');
    expect(summary).toHaveTextContent(/Código de barras/);
    const barcodeQueries = findLocalBarcodeConflicts.mock.calls.length;
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '22' } });
    expect(summary).toHaveTextContent(/Este código de barras ya está registrado\./);
    expect(findLocalBarcodeConflicts).toHaveBeenCalledTimes(barcodeQueries);
    expect(screen.queryByText(/Producto guardado\./i)).not.toBeInTheDocument();
  });

  it('clears a temporary local barcode-check error after a later authorized check succeeds', async () => {
    findLocalBarcodeConflicts.mockResolvedValue([]);
    const onSave = vi.fn(async () => ({
      success: false, code: 'TEMPORARY_SAVE_FAILURE', message: 'El repositorio no confirmó el guardado.'
    }));
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Producto de prueba' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '20' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Código de barras/i }), { target: { value: '009956' } });
    await waitFor(() => expect(findLocalBarcodeConflicts).toHaveBeenCalled());

    findLocalBarcodeConflicts.mockRejectedValueOnce(new Error('fallo local temporal'));
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    expect(await screen.findAllByText('No se pudo comprobar el código localmente. Inténtalo de nuevo.')).not.toHaveLength(0);
    expect(onSave).not.toHaveBeenCalled();

    findLocalBarcodeConflicts.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await screen.findByText('El repositorio no confirmó el guardado.');
    expect(screen.queryByText('No se pudo comprobar el código localmente. Inténtalo de nuevo.')).not.toBeInTheDocument();
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('keeps a Cloud barcode conflict after a later local check succeeds', async () => {
    findLocalBarcodeConflicts.mockResolvedValue([]);
    const onSave = vi.fn()
      .mockResolvedValueOnce({ success: false, code: 'DUPLICATE_PRODUCT_KEY' })
      .mockResolvedValueOnce({ success: false, code: 'TEMPORARY_SAVE_FAILURE', message: 'Falló el guardado.' });
    renderForm({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Producto de prueba' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '20' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Código de barras/i }), { target: { value: '009957' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await screen.findByText(/Cloud rechazó la operación/i);

    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await screen.findByText('Falló el guardado.');
    expect(document.querySelector('.product-form-v2__error-summary')).toHaveTextContent('Este código de barras ya está registrado.');
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it('keeps an external SKU verification conflict until that variant is changed', async () => {
    const onSave = vi.fn().mockResolvedValue({
      success: false, code: 'APPAREL_SKU_CHECK_FAILED', message: 'Cloud no pudo comprobar el SKU; revisa la variante.'
    });
    renderForm({
      activeRubroContext: 'apparel', features: { hasVariants: true }, onSave,
      initialDraftValues: {
        rubroContext: 'apparel', name: 'Camisa sintética', cost: '10', price: '20', margin: '50',
        hasVariants: true, quickVariants: [{ talla: 'M', color: 'Azul', sku: 'SKU-1' }]
      }
    });

    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(document.getElementById('product-v2-variants-error'))
      .toHaveTextContent('Cloud no pudo comprobar el SKU; revisa la variante.'));
    const summary = document.querySelector('.product-form-v2__error-summary');
    expect(summary).toHaveTextContent('Cloud no pudo comprobar el SKU; revisa la variante.');

    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Camisa editada' } });
    expect(summary).toHaveTextContent('Cloud no pudo comprobar el SKU; revisa la variante.');
    fireEvent.change(screen.getByRole('textbox', { name: 'SKU de la variante 1' }), { target: { value: 'SKU-2' } });
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
  });

  it('preserves a SKU conflict during variant price edits and retires it when variants are disabled', async () => {
    const conflict = 'Cloud no pudo comprobar el SKU; revisa la variante.';
    const onSave = vi.fn().mockResolvedValue({ success: false, code: 'APPAREL_SKU_CHECK_FAILED', message: conflict });
    renderForm({
      activeRubroContext: 'apparel', features: { hasVariants: true }, onSave,
      initialDraftValues: {
        rubroContext: 'apparel', name: 'Camisa sintética', cost: '10', price: '20', margin: '50',
        hasVariants: true, quickVariants: [{ talla: 'M', color: 'Azul', sku: 'SKU-1', stock: '2', cost: '10', price: '20' }]
      }
    });

    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(document.getElementById('product-v2-variants-error')).toHaveTextContent(conflict));
    const summary = document.querySelector('.product-form-v2__error-summary');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Precio de la variante 1' }), { target: { value: '24' } });
    expect(summary).toHaveTextContent(conflict);

    fireEvent.click(screen.getByRole('checkbox', { name: /¿El producto tiene variantes\?/i }));
    await waitFor(() => expect(screen.queryByText(conflict)).not.toBeInTheDocument());
    expect(screen.queryByText('No se puede guardar todavía.')).not.toBeInTheDocument();
    expect(document.querySelector('.product-form-v2__error-summary')).not.toBeInTheDocument();
  });

  it('clears stale external field errors after a confirmed save', async () => {
    const conflict = 'Cloud no pudo comprobar el SKU; revisa la variante.';
    const onSave = vi.fn()
      .mockResolvedValueOnce({ success: false, code: 'APPAREL_SKU_CHECK_FAILED', message: conflict })
      .mockResolvedValueOnce({ success: true });
    renderForm({
      activeRubroContext: 'apparel', features: { hasVariants: true }, onSave,
      initialDraftValues: {
        rubroContext: 'apparel', name: 'Camisa sintética', cost: '10', price: '20', margin: '50',
        hasVariants: true, quickVariants: [{ talla: 'M', color: 'Azul', sku: 'SKU-1' }]
      }
    });

    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    expect(await screen.findAllByText(conflict)).not.toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await screen.findByText('Producto guardado.');
    expect(screen.queryByText(conflict)).not.toBeInTheDocument();
    expect(document.querySelector('.product-form-v2__error-summary')).not.toBeInTheDocument();
  });
});

describe('F06: commercial margin in the shared product form', () => {
  const editProduct = { id: 'margin-product', name: 'Producto de prueba', cost: 15, price: 30, trackStock: false };
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
  const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const price = () => screen.getByLabelText(/Precio de venta/i);
  const margin = () => screen.getByLabelText('Margen');

  it('recovers the effective margin without modifying saved cost and price', async () => {
    const onSave = vi.fn(() => true);
    renderForm({ productToEdit: { ...editProduct, cost: 15.13, price: 30.17 }, onSave });
    expect(margin()).toHaveValue(49.9);
    expect(price()).toHaveValue(30.17);
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ cost: 15.13, price: 30.17 });
  });

  it.each(['100', '101.5'])('rejects an impossible margin of %s without changing price and permits correction', async (invalid) => {
    const onSave = vi.fn(() => true);
    renderForm({ productToEdit: editProduct, onSave });
    expect(margin()).toHaveValue(50);
    change('Margen', invalid);
    expect(price()).toHaveValue(30);
    expect(margin()).toHaveAttribute('aria-invalid', 'true');
    save();
    expect(onSave).not.toHaveBeenCalled();
    change('Margen', '25');
    expect(price()).toHaveValue(20);
    expect(margin()).toHaveAttribute('aria-invalid', 'false');
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ cost: 15, price: 20 });
  });

  it('uses a decimal margin without clamping and clears a draft margin without recalculating price', () => {
    renderForm({ productToEdit: editProduct });
    change('Margen', '99.95');
    expect(price()).toHaveValue(30000);
    change('Margen', '');
    expect(price()).toHaveValue(30000);
    change(/Precio de venta/i, '12');
    expect(margin()).toHaveValue(-25);
  });

  it('permits manual prices with zero cost and rejects an explicit impossible margin', async () => {
    const onSave = vi.fn(() => true);
    renderForm({ productToEdit: { ...editProduct, cost: 0 }, onSave });
    expect(margin()).toHaveValue(null);
    change('Margen', '25');
    expect(price()).toHaveValue(30);
    expect(margin()).toHaveAttribute('aria-invalid', 'true');
    save();
    expect(onSave).not.toHaveBeenCalled();
    change('Margen', '100');
    save();
    expect(onSave).not.toHaveBeenCalled();
    change(/Precio de venta/i, '35');
    expect(margin()).toHaveValue(null);
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ cost: 0, price: 35 });
  });
});
