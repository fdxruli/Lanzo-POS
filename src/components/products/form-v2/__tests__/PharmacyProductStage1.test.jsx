// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ProductFormV2 from '../ProductFormV2';
import PharmacyCompositionEditor from '../rubros/PharmacyCompositionEditor';
import { activeIngredientRepository } from '../../../../services/pharmacy/activeIngredientRepository';
import { getDefaultPharmacyBaseUnit } from '../../../../services/pharmacy/pharmacyCatalog';

const laboratoryCatalog = vi.hoisted(() => ({ rows: [] }));

vi.mock('../../../../services/pharmacy/activeIngredientRepository', () => ({
  activeIngredientRepository: {
    list: vi.fn(async () => [
      { id: 'ai-amoxicilina', name: 'Amoxicilina', isActive: true },
      { id: 'ai-clavulanato', name: 'Ácido clavulánico', isActive: true }
    ]),
    create: vi.fn(async (name) => ({ id: 'ai-created', name: String(name).trim(), isActive: true }))
  }
}));
vi.mock('../../../../services/pharmacy/laboratoryRepository', () => ({
  laboratoryRepository: {
    list: vi.fn(async () => laboratoryCatalog.rows),
    create: vi.fn(async (name) => {
      const row = { id: 'lab-created', name: String(name).trim(), nameKey: String(name).trim().toLowerCase(), isActive: true };
      laboratoryCatalog.rows = [...laboratoryCatalog.rows, row];
      return row;
    }),
    update: vi.fn(async (id, changes) => {
      const current = laboratoryCatalog.rows.find(row => row.id === id);
      const row = { ...current, ...changes };
      laboratoryCatalog.rows = laboratoryCatalog.rows.map(item => item.id === id ? row : item);
      return row;
    })
  }
}));
vi.mock('../../../../hooks/usePharmacyLaboratoryCatalog', () => ({
  default: () => ({ rows: laboratoryCatalog.rows, identity: 'tenant-a', loading: false, error: false, refresh: async () => laboratoryCatalog.rows })
}));
vi.mock('../../../../services/database', () => ({
  queryBatchesByProductIdAndActive: vi.fn(async () => [])
}));
afterEach(() => {
  cleanup();
  laboratoryCatalog.rows = [];
});

const openCollapsedAccordions = () => {
  let trigger = document.querySelector('.product-form-v2__accordion-trigger[aria-expanded="false"]');
  while (trigger) {
    fireEvent.click(trigger);
    trigger = document.querySelector('.product-form-v2__accordion-trigger[aria-expanded="false"]');
  }
};
const show = (props = {}) => {
  const { keepSectionsCollapsed = false, ...formProps } = props;
  const view = render(<ProductFormV2
    activeRubroContext="farmacia" categories={[]} features={{ hasExpiry: true }}
    onSave={() => true} onCancel={() => {}} {...formProps}
  />);
  if (!keepSectionsCollapsed) openCollapsedAccordions();
  return view;
};
const openSanitary = () => {
  const selector = screen.getByLabelText('Tipo de artículo');
  if (!selector.value) fireEvent.change(selector, { target: { value: 'medicine' } });
  openCollapsedAccordions();
};
const openIngredientAddition = () => {
  const toggle = screen.getByRole('button', { name: /Agregar principio activo|Cerrar selección/ });
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
};
const openIngredientCreation = async () => {
  openIngredientAddition();
  const createButton = screen.getByRole('button', { name: 'Crear nuevo principio activo' });
  await waitFor(() => expect(createButton).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Crear nuevo principio activo' }));
};
const openNewLaboratory = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Nuevo laboratorio' }));
};
const selectStandardPresentation = () => {
  fireEvent.change(screen.getByLabelText(/Forma farmacéutica/), { target: { value: 'tablet' } });
  fireEvent.change(screen.getByLabelText('Tipo de envase'), { target: { value: 'box' } });
  fireEvent.change(screen.getByLabelText('Contenido'), { target: { value: '10' } });
  fireEvent.change(screen.getByLabelText('Unidad del contenido'), { target: { value: 'tableta' } });
};
const ingredientNames = { 'ai-amoxicilina': 'Amoxicilina', 'ai-clavulanato': 'Ácido clavulánico' };
const addIngredient = async (id, amount) => {
  openIngredientAddition();
  await waitFor(() => expect(screen.getByLabelText('Principio activo').querySelectorAll('option')).toHaveLength(3));
  fireEvent.change(screen.getByLabelText('Principio activo'), { target: { value: id } });
  fireEvent.click(screen.getByRole('button', { name: 'Agregar', exact: true }));
  const name = ingredientNames[id];
  fireEvent.change(screen.getByLabelText(`Cantidad de ${name}`), { target: { value: String(amount) } });
  fireEvent.change(screen.getByLabelText(`Unidad de concentración de ${name}`), { target: { value: 'mg' } });
  fireEvent.change(screen.getByLabelText(`Cantidad base de ${name}`), { target: { value: '1' } });
  fireEvent.change(screen.getByLabelText(`Unidad base de ${name}`), { target: { value: 'tableta' } });
};

describe('Farmacia - recorrido visual de Etapa 1', () => {
  const acceptanceMedication = {
    id: 'acceptance-medication', rubroContext: 'farmacia', name: 'Paracetamol QA',
    activeSubstance: 'Paracetamol', price: 30, cost: 15, stock: 2, minStock: 0,
    trackStock: true, metadata: { pharmacy: { kind: 'medicine', concentration: '500 mg por 1' } }
  };

  it('F06 acceptance: rejects keyboard-entered 100% then submits the restored 50% price', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => true);
    show({ productToEdit: acceptanceMedication, onSave });
    const margin = screen.getByLabelText('Margen');
    const price = screen.getByLabelText(/Precio de venta/i);
    const save = screen.getByRole('button', { name: 'Guardar producto' });
    expect(margin).toHaveValue(50);
    expect(price).toHaveValue(30);
    await user.clear(margin);
    await user.keyboard('1');
    expect(margin).toHaveValue(1);
    await user.keyboard('0');
    expect(margin).toHaveValue(10);
    await user.keyboard('0');
    expect(margin).toHaveValue(100);
    expect(margin).toHaveAttribute('aria-invalid', 'true');
    await user.click(save);
    expect(onSave).not.toHaveBeenCalled();
    await user.clear(margin);
    await user.keyboard('5');
    expect(margin).toHaveValue(5);
    await user.keyboard('0');
    expect(margin).toHaveValue(50);
    expect(price).toHaveValue(30);
    expect(margin).toHaveAttribute('aria-invalid', 'false');
    await user.click(save);
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({ id: acceptanceMedication.id, cost: 15, price: 30 });
  });

  it('F06 acceptance: sends the edited low stock threshold without changing stock or price', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => true);
    show({ productToEdit: acceptanceMedication, onSave });
    const minimum = screen.getByLabelText(/Alerta de stock bajo/i);
    expect(minimum).toHaveValue(0);
    await user.clear(minimum);
    await user.keyboard('2');
    expect(minimum).toHaveValue(2);
    await user.click(screen.getByRole('button', { name: 'Guardar producto' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({ id: acceptanceMedication.id, minStock: 2, stock: 2, cost: 15, price: 30 });
  });

  it('pide el tipo de artículo antes de mostrar los datos de medicamento', () => {
    show();
    const selector = screen.getByLabelText('Tipo de artículo');
    expect(selector).toHaveValue('');
    expect(screen.queryByLabelText('Forma farmacéutica')).not.toBeInTheDocument();
    expect(screen.getByText('Elige el tipo de artículo para mostrar la configuración que corresponde.')).toBeInTheDocument();

    fireEvent.change(selector, { target: { value: 'medicine' } });
    expect(screen.getByRole('heading', { name: 'Datos farmacéuticos' })).toBeInTheDocument();
    const composition = screen.getByRole('button', { name: /Composición y presentación/ });
    expect(composition).toHaveAttribute('aria-expanded', 'false');
    expect(composition).toHaveTextContent('Por completar');
  });

  it('places pharmacy identity, editable pricing and inventory before collapsed specialty sections', () => {
    show({ keepSectionsCollapsed: true, initialDraftValues: { rubroContext: 'farmacia', pharmacyKind: 'medicine' } });
    const itemKind = screen.getByLabelText('Tipo de artículo');
    const name = screen.getByLabelText(/Nombre del producto/i);
    const barcode = screen.getByLabelText('Código de barras');
    const price = screen.getByRole('heading', { name: 'Costo y precio' });
    const inventory = screen.getByRole('heading', { name: 'Inventario' });
    const specialty = screen.getByRole('button', { name: /Datos farmacéuticos/ });
    expect(itemKind.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(name.compareDocumentPosition(barcode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(barcode.compareDocumentPosition(price) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(price.compareDocumentPosition(inventory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(inventory.compareDocumentPosition(specialty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByLabelText('Margen')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Composición y presentación/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText('Forma farmacéutica')).not.toBeInTheDocument();
    expect(screen.getByText(/Clasificación pendiente.*no habilita venta ni dispensación/i)).toBeInTheDocument();
  });

  it('keeps zero-stock pharmacy expiration values and defers receipt fields', async () => {
    const onDirtyChange = vi.fn();
    show({
      keepSectionsCollapsed: true,
      onDirtyChange,
      initialDraftValues: {
        rubroContext: 'farmacia', pharmacyKind: 'medicine', trackStock: true, stock: '0',
        expirationMode: 'STRICT', expiryDate: '2027-02-03', manufacturerBatchId: 'QA-LOT-0'
      }
    });
    const expiration = screen.getByRole('button', { name: /Caducidad/ });
    fireEvent.click(expiration);
    expect(screen.queryByLabelText('Fecha de caducidad inicial')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Lote del fabricante')).not.toBeInTheDocument();
    expect(screen.getByText(/Lote y fecha se capturan al recibir existencias/i)).toBeInTheDocument();
    fireEvent.click(expiration);
    fireEvent.click(expiration);
    await waitFor(() => expect(onDirtyChange.mock.calls.at(-1)?.[1]).toMatchObject({
      stock: '0', expirationMode: 'STRICT', expiryDate: '2027-02-03', manufacturerBatchId: 'QA-LOT-0'
    }));
  });

  it('opens all invalid pharmacy sections and focuses the first corrective control after save', async () => {
    const onSave = vi.fn();
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{ width: 1, height: 1 }]);
    show({
      keepSectionsCollapsed: true,
      onSave,
      initialDraftValues: { rubroContext: 'farmacia', pharmacyKind: 'medicine' }
    });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Medicamento QA' } });
    fireEvent.change(screen.getByLabelText(/Costo por/i), { target: { value: '15' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('Margen'), { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));

    const addIngredient = await screen.findByRole('button', { name: 'Agregar principio activo' });
    await waitFor(() => expect(addIngredient).toHaveFocus());
    expect(screen.getByRole('button', { name: /Composición y presentación/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: /Datos farmacéuticos/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByText(/Agrega al menos un principio activo/i).length).toBeGreaterThan(0);
    expect(screen.getByLabelText(/Nombre del producto/i)).toHaveValue('Medicamento QA');
    expect(screen.getByLabelText(/Precio de venta/i)).toHaveValue(30);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('selects the canonical stable ID when legacy accent-equivalent rows are present', async () => {
    activeIngredientRepository.list.mockResolvedValueOnce([
      {
        id: 'ai-accent-legacy', name: 'Paracetamól', nameKey: 'paracetamól',
        createdAt: '2026-11-27T23:19:00.000Z'
      },
      {
        id: 'ai-paracetamol', name: 'Paracetamol', nameKey: 'paracetamol',
        createdAt: '2026-11-27T18:40:00.000Z'
      }
    ]);
    const onCompositionChange = vi.fn();
    render(<PharmacyCompositionEditor
      values={{ compositionIngredients: [], dosageFormCode: 'tablet' }}
      onCompositionChange={onCompositionChange}
    />);

    openIngredientAddition();
    const select = screen.getByLabelText('Principio activo');
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(2));
    const option = screen.getByRole('option', { name: 'Paracetamol' });
    expect(option).toHaveValue('ai-paracetamol');
    expect(screen.queryByRole('option', { name: 'Paracetamól' })).not.toBeInTheDocument();

    fireEvent.change(select, { target: { value: 'ai-paracetamol' } });
    fireEvent.click(screen.getByRole('button', { name: 'Agregar', exact: true }));
    expect(onCompositionChange).toHaveBeenCalledWith([
      expect.objectContaining({ activeIngredientId: 'ai-paracetamol', name: 'Paracetamol' })
    ]);
  });

  it('blocks duplicate submission while a new identity is being saved', async () => {
    let resolveCreate;
    activeIngredientRepository.create.mockReturnValueOnce(new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const onCompositionChange = vi.fn();
    render(<PharmacyCompositionEditor
      values={{ compositionIngredients: [], dosageFormCode: 'tablet' }}
      onCompositionChange={onCompositionChange}
    />);
    await openIngredientCreation();
    await waitFor(() => expect(screen.getByLabelText('Nombre del principio activo')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Nombre del principio activo'), { target: { value: 'Paracetamol' } });

    const createButton = screen.getByRole('button', { name: 'Crear y agregar' });
    fireEvent.click(createButton);
    fireEvent.click(createButton);
    expect(activeIngredientRepository.create).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Guardando/i })).toBeDisabled();
    });

    resolveCreate({ id: 'ai-paracetamol', name: 'Paracetamol', isActive: true });
    await waitFor(() => expect(onCompositionChange).toHaveBeenCalledTimes(1));
  });

  it('preserves pharmacy values and validation errors when the active rubro is selected again', async () => {
    laboratoryCatalog.rows = [{
      id: 'lab-alpha',
      name: 'Laboratorio QA',
      nameKey: 'laboratorio qa',
      isActive: true
    }];
    const onSave = vi.fn();
    const onDirtyChange = vi.fn();
    show({ businessTypes: ['farmacia', 'abarrotes'], onSave, onDirtyChange });
    openSanitary();
    selectStandardPresentation();
    await addIngredient('ai-amoxicilina', 500);
    fireEvent.change(screen.getByLabelText(/Fracción sanitaria/i), { target: { value: 'IV' } });
    fireEvent.click(screen.getByLabelText(/Antibiótico sujeto/i));
    fireEvent.change(screen.getByLabelText('Laboratorio'), { target: { value: 'lab-alpha' } });

    fireEvent.click(screen.getByRole('button', { name: 'Guardar producto' }));
    expect(screen.getByText('No se puede guardar todavía.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Farmacia' }));
    openCollapsedAccordions();

    expect(screen.getByText('No se puede guardar todavía.')).toBeInTheDocument();
    expect(screen.getByLabelText(/Forma farmacéutica/)).toHaveValue('tablet');
    expect(screen.getByLabelText('Tipo de envase')).toHaveValue('box');
    expect(screen.getByLabelText('Cantidad de Amoxicilina')).toHaveValue(500);
    expect(screen.getByLabelText('Laboratorio')).toHaveValue('lab-alpha');
    expect(screen.getByLabelText(/Fracción sanitaria/i)).toHaveValue('IV');
    expect(screen.getByLabelText(/Antibiótico sujeto/i)).toBeChecked();
    expect(onSave).not.toHaveBeenCalled();
    expect(onDirtyChange).toHaveBeenCalled();
  });

  it('adds a deferred ingredient to the current composition without restoring edited or removed rows', async () => {
    let resolveCreate;
    activeIngredientRepository.list.mockResolvedValueOnce([
      { id: 'ai-paracetamol', name: 'Paracetamol', isActive: true },
      { id: 'ai-clavulanato', name: 'Ácido clavulánico', isActive: true }
  ]);
    activeIngredientRepository.create.mockReturnValueOnce(new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const onDirtyChange = vi.fn();
    show({
      onDirtyChange,
      initialDraftValues: {
        rubroContext: 'farmacia',
        name: 'Medicamento QA',
        cost: '15',
        price: '30',
        pharmacyKind: 'medicine',
        sanitaryFraction: 'IV',
        dosageFormCode: 'tablet',
        compositionIngredients: [
          {
            activeIngredientId: 'legacy-paracetamol',
            name: 'Paracetamol',
            amount: '500',
            unit: 'mg',
            basisAmount: '1',
            basisUnit: 'legacy-tableta'
          },
          {
            activeIngredientId: 'legacy-clavulanato',
            name: 'Ácido clavulánico',
            amount: '125',
            unit: 'mg',
            basisAmount: '1',
            basisUnit: 'tableta'
          }
        ]
      }
    });
    openIngredientAddition();
    await waitFor(() => expect(screen.getByLabelText('Principio activo').querySelectorAll('option')).toHaveLength(3));
    await openIngredientCreation();
    fireEvent.change(screen.getByLabelText('Nombre del principio activo'), { target: { value: 'Ibuprofeno' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear y agregar' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Guardando/i })).toBeDisabled());

    fireEvent.change(screen.getByLabelText('Cantidad de Paracetamol'), { target: { value: '650' } });
    fireEvent.click(screen.getByRole('button', { name: /Quitar Ácido clavulánico/ }));
    fireEvent.change(screen.getByLabelText(/Forma farmacéutica/), { target: { value: 'capsule' } });

    await act(async () => {
      resolveCreate({ id: 'ai-ibuprofeno-created', name: 'Ibuprofeno', isActive: true });
    });
    await waitFor(() => expect(screen.getByLabelText('Cantidad de Ibuprofeno')).toBeInTheDocument());

    expect(screen.getByLabelText('Cantidad de Paracetamol')).toHaveValue(650);
    expect(screen.queryByLabelText('Cantidad de Ácido clavulánico')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Unidad base de Ibuprofeno')).toHaveValue(getDefaultPharmacyBaseUnit('capsule'));
    const currentValues = onDirtyChange.mock.calls.at(-1)[1];
    expect(currentValues.compositionIngredients).toEqual([
      expect.objectContaining({
        activeIngredientId: 'legacy-paracetamol',
        amount: '650',
        unit: 'mg',
        basisUnit: 'legacy-tableta'
      }),
      expect.objectContaining({
        activeIngredientId: 'ai-ibuprofeno-created',
        name: 'Ibuprofeno',
        basisUnit: getDefaultPharmacyBaseUnit('capsule')
      })
    ]);
  });

  it('preserves a concurrent composition update while a matching catalog create is pending', async () => {
    let resolveCreate;
    activeIngredientRepository.list.mockResolvedValueOnce([
      { id: 'ai-existing-ibuprofen', name: 'Ibuprofeno', isActive: true }
    ]);
    activeIngredientRepository.create.mockReturnValueOnce(new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    let currentValues = { compositionIngredients: [], dosageFormCode: 'tablet' };
    const rerenderComposition = { current: null };
    const onCompositionUpdate = (updater) => {
      currentValues = updater(currentValues);
      rerenderComposition.current(<PharmacyCompositionEditor values={currentValues} onCompositionUpdate={onCompositionUpdate} />);
    };
    const view = render(<PharmacyCompositionEditor values={currentValues} onCompositionUpdate={onCompositionUpdate} />);
    rerenderComposition.current = view.rerender;
    await openIngredientCreation();
    await waitFor(() => expect(screen.getByLabelText('Nombre del principio activo')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Nombre del principio activo'), { target: { value: 'Ibuprofeno' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear y agregar' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Guardando/i })).toBeDisabled());

    currentValues = {
      ...currentValues,
      compositionIngredients: [{ activeIngredientId: 'ai-existing-ibuprofen', name: 'Ibuprofeno', amount: '200', unit: 'mg', basisAmount: '1', basisUnit: 'tableta' }]
    };
    view.rerender(<PharmacyCompositionEditor values={currentValues} onCompositionUpdate={onCompositionUpdate} />);
    await act(async () => {
      resolveCreate({ id: 'ai-created-ibuprofen', name: 'Ibuprofeno', isActive: true });
    });

    expect(currentValues.compositionIngredients).toHaveLength(1);
    expect(currentValues.compositionIngredients[0]).toMatchObject({ activeIngredientId: 'ai-existing-ibuprofen', amount: '200' });
  });

  it('creates an active ingredient from the keyboard without submitting the product', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    show({ onSave });
    openSanitary();
    await openIngredientCreation();
    const input = screen.getByLabelText('Nombre del principio activo');
    fireEvent.change(input, { target: { value: 'Aspirina' } });
    input.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(screen.getByLabelText('Cantidad de Aspirina')).toBeInTheDocument());
    expect(onSave).not.toHaveBeenCalled();
  });

  it('unlocks ingredient creation when scope changes during an obsolete request', async () => {
    let resolveCreate;
    activeIngredientRepository.create.mockReturnValueOnce(new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const onCompositionChange = vi.fn();
    const props = {
      values: { compositionIngredients: [], dosageFormCode: 'tablet' },
      onCompositionChange
    };
    const view = render(<PharmacyCompositionEditor {...props} identity="tenant-a" contextKey="product-a" />);
    await openIngredientCreation();
    await waitFor(() => expect(screen.getByLabelText('Nombre del principio activo')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Nombre del principio activo'), { target: { value: 'Principio obsoleto' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear y agregar' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Guardando/i })).toBeDisabled());

    view.rerender(<PharmacyCompositionEditor {...props} identity="tenant-b" contextKey="product-b" />);
    resolveCreate({ id: 'ai-stale', name: 'Principio obsoleto', isActive: true });

    await openIngredientCreation();
    const nameInput = screen.getByLabelText('Nombre del principio activo');
    await waitFor(() => expect(nameInput).toBeEnabled());
    expect(onCompositionChange).not.toHaveBeenCalled();
    fireEvent.change(nameInput, { target: { value: 'Principio del nuevo negocio' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear y agregar' }));
    await waitFor(() => expect(onCompositionChange).toHaveBeenCalledTimes(1));
    expect(onCompositionChange).toHaveBeenCalledWith([
      expect.objectContaining({ activeIngredientId: 'ai-created', name: 'Principio del nuevo negocio' })
    ]);
  });

  it('crea un medicamento combinado normalizado y recupera los mismos datos al editar', async () => {
    const onSave = vi.fn(() => true);
    const view = show({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Amoxicilina + ácido clavulánico QA' } });
    fireEvent.change(screen.getByLabelText(/Costo por/i), { target: { value: '25.5' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '40' } });
    openSanitary();
    openSanitary();
    selectStandardPresentation();
    await addIngredient('ai-amoxicilina', '500.5');
    await addIngredient('ai-clavulanato', '125.25');
    fireEvent.change(screen.getByLabelText(/Fracción sanitaria/), { target: { value: 'IV' } });
    fireEvent.click(screen.getByLabelText(/Antibiótico sujeto/i));
    expect(screen.getByText(/Requiere receta médica y controles adicionales/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Requiere receta')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = onSave.mock.calls[0][0];
    expect(saved).toMatchObject({
      prescriptionType: 'antibiotic', requiresPrescription: true,
      activeSubstance: 'Amoxicilina, Ácido clavulánico',
      unit: 'pza', stock: 0, cost: 25.5, price: 40,
      presentation: 'Caja con 10 tabletas',
      metadata: { pharmacy: {
        fraction: 'IV', antibiotic: true, dosageFormCode: 'tablet', dosageForm: 'Tableta',
        concentration: '500.5 mg por tableta; 125.25 mg por tableta',
        commercialPresentation: { version: 1, packageType: 'box', contentAmount: 10, contentUnit: 'tableta' },
        composition: { version: 1, activeIngredients: [
          { activeIngredientId: 'ai-amoxicilina', name: 'Amoxicilina', amount: 500.5, unit: 'mg', basisAmount: 1, basisUnit: 'tableta' },
          { activeIngredientId: 'ai-clavulanato', name: 'Ácido clavulánico', amount: 125.25, unit: 'mg', basisAmount: 1, basisUnit: 'tableta' }
        ] }
      } }
    });
    view.unmount();
    const onEditSave = vi.fn(() => true);
    show({ productToEdit: saved, onSave: onEditSave });
    openSanitary();
    expect(screen.getByLabelText(/Fracción sanitaria/)).toHaveValue('IV');
    expect(screen.getByLabelText('Cantidad de Amoxicilina')).toHaveValue(500.5);
    expect(screen.getByLabelText('Cantidad de Ácido clavulánico')).toHaveValue(125.25);
    expect(screen.getByLabelText('Unidad de concentración de Amoxicilina')).toHaveValue('mg');
    expect(screen.getByLabelText('Unidad de concentración de Ácido clavulánico')).toHaveValue('mg');
    expect(screen.getByLabelText('Unidad base de Amoxicilina')).toHaveValue('tableta');
    expect(screen.getByLabelText('Unidad base de Ácido clavulánico')).toHaveValue('tableta');
    expect(screen.getByLabelText(/Forma farmacéutica/)).toHaveValue('tablet');
    expect(screen.getByLabelText('Tipo de envase')).toHaveValue('box');
    expect(screen.getByLabelText('Contenido')).toHaveValue(10);
    fireEvent.change(screen.getByLabelText('Laboratorio'), { target: { value: 'Muse QA' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onEditSave).toHaveBeenCalledTimes(1));
    expect(onEditSave.mock.calls[0][0].metadata.pharmacy).toMatchObject(saved.metadata.pharmacy);
    expect(onEditSave.mock.calls[0][0]).toMatchObject({ unit: 'pza', stock: 0, cost: 25.5, price: 40 });
  });

  it('usa la forma como unidad base inicial y no cambia una concentración ya capturada', async () => {
    show();
    openSanitary();
    openIngredientAddition();
    fireEvent.change(screen.getByLabelText(/Forma farmacéutica/), { target: { value: 'suspension' } });
    await waitFor(() => expect(screen.getByLabelText('Principio activo').querySelectorAll('option')).toHaveLength(3));
    fireEvent.change(screen.getByLabelText('Principio activo'), { target: { value: 'ai-amoxicilina' } });
    openIngredientAddition();
    fireEvent.click(screen.getByRole('button', { name: 'Agregar', exact: true }));
    expect(screen.getByLabelText('Unidad base de Amoxicilina')).toHaveValue('mL');

    fireEvent.change(screen.getByLabelText('Cantidad de Amoxicilina'), { target: { value: '250.5' } });
    fireEvent.change(screen.getByLabelText('Unidad de concentración de Amoxicilina'), { target: { value: 'mg' } });
    fireEvent.change(screen.getByLabelText(/Forma farmacéutica/), { target: { value: 'tablet' } });
    expect(screen.getByLabelText('Unidad base de Amoxicilina')).toHaveValue('mL');
    expect(screen.getByText('250.5 mg por mL')).toBeInTheDocument();
  });

  it('guarda una concentración líquida simple con decimales y resumen comprensible', async () => {
    const onSave = vi.fn(() => true);
    show({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Amoxicilina suspensión QA' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '30' } });
    openSanitary();
    openIngredientAddition();
    fireEvent.change(screen.getByLabelText(/Forma farmacéutica/), { target: { value: 'suspension' } });
    fireEvent.change(screen.getByLabelText('Tipo de envase'), { target: { value: 'bottle' } });
    fireEvent.change(screen.getByLabelText('Contenido'), { target: { value: '120' } });
    fireEvent.change(screen.getByLabelText('Unidad del contenido'), { target: { value: 'mL' } });
    await waitFor(() => expect(screen.getByLabelText('Principio activo').querySelectorAll('option')).toHaveLength(3));
    fireEvent.change(screen.getByLabelText('Principio activo'), { target: { value: 'ai-amoxicilina' } });
    openIngredientAddition();
    fireEvent.click(screen.getByRole('button', { name: 'Agregar', exact: true }));
    fireEvent.change(screen.getByLabelText('Cantidad de Amoxicilina'), { target: { value: '250.5' } });
    fireEvent.change(screen.getByLabelText('Unidad de concentración de Amoxicilina'), { target: { value: 'mg' } });
    fireEvent.change(screen.getByLabelText('Cantidad base de Amoxicilina'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText(/Fracción sanitaria/), { target: { value: 'IV' } });

    expect(screen.getByText('250.5 mg por 5 mL')).toBeInTheDocument();
    expect(screen.getByText('Frasco con 120 mL')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].metadata.pharmacy).toMatchObject({
      concentration: '250.5 mg por 5 mL',
      commercialPresentation: { version: 1, packageType: 'bottle', contentAmount: 120, contentUnit: 'mL' },
      composition: { version: 1, activeIngredients: [{
        activeIngredientId: 'ai-amoxicilina', name: 'Amoxicilina', amount: 250.5, unit: 'mg', basisAmount: 5, basisUnit: 'mL'
      }] }
    });
  });

  it('mantiene los datos históricos plegados, editables y sin asumir una unidad base', () => {
    show({ productToEdit: {
      id: 'legacy-concentration', rubroContext: 'farmacia', name: 'Medicamento anterior',
      activeSubstance: 'Paracetamol', price: 30, stock: 2,
      metadata: { pharmacy: { kind: 'medicine', concentration: '500 mg por 1' } }
    } });
    expect(screen.getByText('Datos anteriores del medicamento')).toBeInTheDocument();
    const legacyDetails = screen.getByText('Datos anteriores del medicamento').closest('details');
    expect(legacyDetails).not.toHaveAttribute('open');
    fireEvent.click(screen.getByText('Datos anteriores del medicamento'));
    expect(screen.getByLabelText('Sustancia activa anterior')).toHaveValue('Paracetamol');
    expect(screen.getByLabelText('Concentración anterior')).toHaveValue('500 mg por 1');
    expect(screen.getByText('Dato anterior: Paracetamol · 500 mg por 1')).toBeInTheDocument();
    expect(screen.queryByText(/500 mg por tableta/i)).not.toBeInTheDocument();
  });

  it('mantiene visible la concentración histórica al reemplazarla y guarda el valor nuevo', async () => {
    const onSave = vi.fn(() => true);
    show({ onSave, productToEdit: {
      id: 'legacy-replace-concentration', rubroContext: 'farmacia', name: 'Medicamento anterior',
      activeSubstance: 'Paracetamol', price: 30, stock: 2,
      metadata: { pharmacy: { kind: 'medicine', concentration: '500 mg por 1' } }
    } });
    fireEvent.click(screen.getByText('Datos anteriores del medicamento'));

    fireEvent.change(screen.getByLabelText('Concentración anterior'), { target: { value: '' } });
    expect(screen.getByLabelText('Concentración anterior')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Concentración anterior'), { target: { value: '250 mg por 5 mL' } });
    expect(screen.getByLabelText('Concentración anterior')).toHaveValue('250 mg por 5 mL');

    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].metadata.pharmacy.concentration).toBe('250 mg por 5 mL');
  });

  it('conserva el laboratorio histórico al editar otro campo', async () => {
    const onSave = vi.fn(() => true);
    show({ onSave, productToEdit: {
      id: 'legacy-preserve-fields', rubroContext: 'farmacia', name: 'Medicamento anterior',
      activeSubstance: 'Paracetamol', laboratory: 'Laboratorio anterior', presentation: 'Caja histórica',
      price: 30, cost: 10, stock: 2,
      metadata: { pharmacy: { kind: 'medicine', concentration: '500 mg por 1' } }
    } });
    await waitFor(() => expect(screen.getByLabelText('Laboratorio')).toHaveValue('__legacy__'));
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '35' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

    expect(onSave.mock.calls[0][0]).toMatchObject({
      activeSubstance: 'Paracetamol',
      presentation: 'Caja histórica',
      laboratory: 'Laboratorio anterior',
      price: 35,
      metadata: { pharmacy: { concentration: '500 mg por 1' } }
    });
  });

  it('crea y selecciona un laboratorio del catálogo antes de guardar', async () => {
    const onSave = vi.fn(() => true);
    show({
      onSave,
      productToEdit: {
        id: 'catalog-lab-product', rubroContext: 'farmacia', name: 'Medicamento existente',
        price: 30, cost: 10, stock: 2,
        metadata: { pharmacy: { kind: 'medicine', concentration: '500 mg por 1' } }
      }
    });
    await waitFor(() => expect(screen.getByLabelText('Laboratorio')).toHaveValue(''));
    fireEvent.click(screen.getByRole('button', { name: 'Administrar' }));
    openNewLaboratory();
    fireEvent.change(screen.getByLabelText('Nombre del laboratorio'), { target: { value: 'Laboratorio del Norte' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear y seleccionar' }));

    await waitFor(() => expect(screen.getByLabelText('Laboratorio')).toHaveValue('lab-created'));
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      laboratory: 'Laboratorio del Norte',
      laboratoryId: 'lab-created'
    });
  });

  it('crea la fracción II inactiva y explica que no puede dispensarse', async () => {
    const onSave = vi.fn(() => true);
    show({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Medicamento II QA' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '60' } });
    openSanitary();
    openSanitary();
    selectStandardPresentation();
    await addIngredient('ai-amoxicilina', '500');
    fireEvent.change(screen.getByLabelText(/Fracción sanitaria/), { target: { value: 'II' } });
    expect(screen.getByText(/Este medicamento se guarda inactivo.*no habilita venta genérica ni dispensación/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      isActive: false, prescriptionType: 'controlled', requiresPrescription: true
    });
  });

  it('edits an inactive unclassified medicine without reactivating it and explains the saved state', async () => {
    const onSave = vi.fn(() => true);
    const product = {
      id: 'inactive-unclassified', rubroContext: 'farmacia', name: 'Pendiente QA',
      isActive: false, price: 24, cost: 10, stock: 0,
      metadata: { pharmacy: { kind: 'medicine', status: 'pending', fraction: null } }
    };
    show({ onSave, productToEdit: product });

    expect(screen.getByText(/Guardar correcciones administrativas o sanitarias conservará ese estado/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({ isActive: false, id: product.id });
  });

  it('keeps the authorized procedure guard when editing an inactive controlled medicine', async () => {
    const onSave = vi.fn(() => true);
    show({ onSave, productToEdit: {
      id: 'inactive-controlled', rubroContext: 'farmacia', name: 'Controlado QA',
      isActive: false, price: 24, cost: 10, stock: 0, prescriptionType: 'controlled', requiresPrescription: true,
      metadata: { pharmacy: { kind: 'medicine', status: 'confirmed', fraction: 'II' } }
    } });
    openSanitary();
    fireEvent.change(screen.getByLabelText(/Fracción sanitaria/), { target: { value: 'VI' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));

    expect(await screen.findAllByText(/reclasificación.*procedimiento autorizado/i)).not.toHaveLength(0);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('conserva los indicadores históricos al editar sin asignarles fracción automática', async () => {
    const onSave = vi.fn(() => true);
    show({ onSave, productToEdit: {
      id: 'legacy-medicine', rubroContext: 'farmacia', name: 'Producto heredado',
      price: 32, cost: 12, stock: 3, prescriptionType: 'antibiotic', requiresPrescription: true
    } });
    openSanitary();
    expect(screen.getByText(/Los datos históricos de receta se conservan\./i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = onSave.mock.calls[0][0];
    expect(saved).toMatchObject({ prescriptionType: 'antibiotic', requiresPrescription: true, stock: 3 });
    expect(saved.metadata).not.toHaveProperty('pharmacy');
  });

  it('exige clasificar artículos nuevos y permite activar los marcados como otro producto', async () => {
    const onSave = vi.fn(() => true);
    show({ onSave });
    fireEvent.change(screen.getByLabelText(/Nombre del producto/i), { target: { value: 'Termómetro QA' } });
    fireEvent.change(screen.getByLabelText(/Precio de venta/i), { target: { value: '120' } });
    expect(screen.getByLabelText('Tipo de artículo')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    expect(screen.getByLabelText('Tipo de artículo')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getAllByText(/Selecciona si se trata de un medicamento u otro producto de farmacia/i)).toHaveLength(2);
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Tipo de artículo'), { target: { value: 'other' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar producto/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toMatchObject({
      isActive: true, requiresPrescription: false, prescriptionType: 'otc',
      metadata: { pharmacy: { kind: 'other', status: 'confirmed' } }
    });
  });
});
