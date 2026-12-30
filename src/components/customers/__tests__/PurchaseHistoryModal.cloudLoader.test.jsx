// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CloudHistoryLoader } from '../PurchaseHistoryModal';
afterEach(cleanup);
it('keeps the modal closable when the Cloud module is unavailable offline', async () => {
  const close = vi.fn();
  const load = vi.fn().mockRejectedValue(new Error('offline'));
  render(<CloudHistoryLoader show customer={{ id: 'c' }} load={load} onClose={close} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo cargar el historial Cloud');
  fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
  expect(close).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
  expect(load).toHaveBeenCalledTimes(2);
});
