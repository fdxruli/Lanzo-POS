// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../CashOpeningForm', () => ({
  default: ({ onConfirm, readOnly, submitLabel }) => (
    <form aria-label="Datos de apertura">
      <label>
        Fondo inicial
        <input aria-label="Fondo inicial" />
      </label>
      <button type="button" onClick={() => onConfirm('50')} disabled={readOnly}>{submitLabel}</button>
    </form>
  )
}));
vi.mock('../../../../services/cash/cashActor', () => ({
  getCashMode: () => ({ actor: null, cloudEnabled: false, readOnly: false })
}));

import CajaOpeningPanel from '../CajaOpeningPanel';

afterEach(cleanup);

describe('CajaOpeningPanel', () => {
  it('keeps the opening task and fund form without repeating that opening is required', () => {
    const onOpen = vi.fn();
    render(
      <CajaOpeningPanel
        aperturaPendiente={{ montoSugerido: '50' }}
        onOpen={onOpen}
        cashActor={{ responsibleName: 'Ana' }}
        isCloudCash={false}
        isReadOnly={false}
      />
    );

    expect(screen.getByRole('heading', { level: 2, name: 'Confirma el inicio del turno' })).toBeVisible();
    expect(screen.queryByText('Apertura requerida')).not.toBeInTheDocument();
    expect(screen.getByText('Valida el fondo inicial antes de operar efectivo.')).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Fondo inicial' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar y abrir turno' }));
    expect(onOpen).toHaveBeenCalledWith('50');
  });
});
