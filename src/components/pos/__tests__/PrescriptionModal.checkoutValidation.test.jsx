// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ lookup: vi.fn() }));

vi.mock('../../../services/pharmacy/pharmacyPrescriptionLookup', () => ({
  getPharmacyPrescriptionHistory: mocks.lookup
}));

import { usePrescriptionFlow } from '../../../hooks/pos/usePrescriptionFlow';
import PrescriptionModal from '../PrescriptionModal';

afterEach(() => cleanup());

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookup.mockResolvedValue({ found: false, dispensedQuantity: 0, history: [] });
});

const controlledItem = ({ quantity = 1 } = {}) => ({
  id: 'controlled-product',
  productId: 'controlled-product',
  name: 'Producto controlado de prueba',
  quantity,
  prescriptionOrderIndex: 0,
  rxAntibiotic: true
});

const dateOnlyFromUtcOffset = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const fillPrescription = ({ prescribedQuantity = 2, stampDeclared = false, retentionDeclared = false } = {}) => {
  const issuedOn = dateOnlyFromUtcOffset(-2);
  const treatmentUntil = dateOnlyFromUtcOffset(365);
  fireEvent.change(screen.getByLabelText(/Folio o referencia/), { target: { value: 'RX-TEST-001' } });
  fireEvent.change(screen.getByLabelText(/Fecha de expedición/), { target: { value: issuedOn } });
  fireEvent.change(screen.getByLabelText(/Nombre del prescriptor/), { target: { value: 'Doctora de prueba' } });
  fireEvent.change(screen.getByLabelText(/Cédula profesional/), { target: { value: 'CED12345' } });
  fireEvent.change(screen.getByLabelText(/Domicilio del prescriptor/), { target: { value: 'Domicilio de prueba 123' } });
  fireEvent.change(screen.getByLabelText(/Vigencia del tratamiento/), { target: { value: treatmentUntil } });
  fireEvent.change(screen.getByLabelText(/Cantidad prescrita/), { target: { value: String(prescribedQuantity) } });
  if (stampDeclared) fireEvent.click(screen.getByLabelText(/Confirmo que sellé físicamente/));
  if (retentionDeclared) fireEvent.click(screen.getByLabelText(/Confirmo su retención física/));
};

const submitPrescription = (container) => fireEvent.submit(container.querySelector('form'));

describe('PrescriptionModal checkout validation', () => {
  it('rejects empty required fields before confirming or opening payment', async () => {
    const onConfirm = vi.fn();
    const { container } = render(
      <PrescriptionModal show onClose={vi.fn()} onConfirm={onConfirm} itemsRequiringPrescription={[controlledItem()]} />
    );

    submitPrescription(container);

    expect(await screen.findByRole('alert')).toHaveTextContent('La cantidad prescrita debe cubrir lo que se surtirá.');
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('rejects completed fields when physical stamp attestation is missing', async () => {
    const onConfirm = vi.fn();
    const { container } = render(
      <PrescriptionModal show onClose={vi.fn()} onConfirm={onConfirm} itemsRequiringPrescription={[controlledItem()]} />
    );
    fillPrescription();

    submitPrescription(container);

    expect(await screen.findByRole('alert')).toHaveTextContent('Confirma que sellaste físicamente la receta.');
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('requires physical retention when an antibiotic prescription is fully dispensed', async () => {
    const onConfirm = vi.fn();
    const { container } = render(
      <PrescriptionModal show onClose={vi.fn()} onConfirm={onConfirm} itemsRequiringPrescription={[controlledItem()]} />
    );
    fillPrescription({ prescribedQuantity: 1, stampDeclared: true });

    submitPrescription(container);

    expect(await screen.findByRole('alert')).toHaveTextContent('Declara la retención física cuando se agota la cantidad prescrita.');
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('keeps payment blocked when prescription lookup fails', async () => {
    mocks.lookup.mockRejectedValue(new Error('PHARMACY_PRESCRIPTION_LOOKUP_UNAVAILABLE'));
    const onConfirm = vi.fn();
    const { container } = render(
      <PrescriptionModal show onClose={vi.fn()} onConfirm={onConfirm} itemsRequiringPrescription={[controlledItem()]} />
    );
    fillPrescription({ stampDeclared: true });

    submitPrescription(container);

    expect(await screen.findByRole('alert')).toHaveTextContent('PHARMACY_PRESCRIPTION_LOOKUP_UNAVAILABLE');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('sends a valid synthetic fixture through the existing prescription flow into payment', async () => {
    const modal = { openModal: vi.fn(), closeModal: vi.fn() };
    const Harness = () => {
      const flow = usePrescriptionFlow(modal);
      return (
        <PrescriptionModal
          show
          onClose={vi.fn()}
          onConfirm={flow.handlePrescriptionConfirm}
          itemsRequiringPrescription={[controlledItem()]}
        />
      );
    };
    const { container } = render(<Harness />);
    fillPrescription({ stampDeclared: true });

    submitPrescription(container);

    await vi.waitFor(() => expect(modal.openModal).toHaveBeenCalledWith('payment'));
    expect(modal.closeModal).toHaveBeenCalledWith('prescription');
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
  });
});
