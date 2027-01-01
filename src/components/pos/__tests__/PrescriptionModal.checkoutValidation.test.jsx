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

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T12:00:00.000Z'));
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

const fillPrescription = ({ prescribedQuantity = 2, stampDeclared = false, retentionDeclared = false } = {}) => {
  fireEvent.change(screen.getByLabelText(/Folio o referencia/), { target: { value: 'RX-TEST-001' } });
  fireEvent.change(screen.getByLabelText(/Fecha de expedición/), { target: { value: '2026-12-01' } });
  fireEvent.change(screen.getByLabelText(/Nombre del prescriptor/), { target: { value: 'Doctora de prueba' } });
  fireEvent.change(screen.getByLabelText(/Cédula profesional/), { target: { value: 'CED12345' } });
  fireEvent.change(screen.getByLabelText(/Domicilio del prescriptor/), { target: { value: 'Domicilio de prueba 123' } });
  fireEvent.change(screen.getByLabelText(/Vigencia del tratamiento/), { target: { value: '2026-12-31' } });
  fireEvent.change(screen.getByLabelText(/Cantidad prescrita/), { target: { value: String(prescribedQuantity) } });
  if (stampDeclared) fireEvent.click(screen.getByLabelText(/Confirmo que sellé físicamente/));
  if (retentionDeclared) fireEvent.click(screen.getByLabelText(/Confirmo su retención física/));
};

const submitPrescription = (container) => fireEvent.submit(container.querySelector('form'));

describe('PrescriptionModal checkout validation', () => {

  it.each([
    ['valid date in the current window', '2026-12-15T12:00:00.000Z', false],
    ['inclusive expiration day in America/Merida', '2027-01-01T05:59:59.999Z', false],
    ['day after expiration in America/Merida', '2027-01-01T06:00:00.000Z', true]
  ])('uses a deterministic clock for %s', async (_case, now, expired) => {
    vi.setSystemTime(new Date(now));
    const onConfirm = vi.fn();
    const { container } = render(
      <PrescriptionModal show onClose={vi.fn()} onConfirm={onConfirm} itemsRequiringPrescription={[controlledItem()]} />
    );
    fillPrescription({ stampDeclared: true });
    submitPrescription(container);

    if (expired) {
      expect(await screen.findByRole('alert')).toHaveTextContent('Verifica las fechas de expedición y vigencia.');
      expect(onConfirm).not.toHaveBeenCalled();
      expect(mocks.lookup).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(mocks.lookup).toHaveBeenCalledTimes(1);
    }
  });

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
