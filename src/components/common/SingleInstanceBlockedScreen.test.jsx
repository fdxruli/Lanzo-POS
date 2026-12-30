// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SingleInstanceBlockedScreen from './SingleInstanceBlockedScreen';

afterEach(cleanup);

describe('SingleInstanceBlockedScreen', () => {
  it('explica el acceso protegido y la recuperación sin afirmar que otra instancia está activa', () => {
    render(<SingleInstanceBlockedScreen onRetry={() => {}} />);

    expect(screen.getByRole('main', { name: 'Aplicación ya abierta' })).toBeTruthy();
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Aplicación ya abierta' })).toBeTruthy();
    expect(screen.getByText(/una sola estación operativa dentro de este navegador/i)).toBeTruthy();
    expect(screen.getByText(/demás pestañas o ventanas del navegador/i)).toBeTruthy();
    expect(screen.getByText(/aplicación instalada \(PWA\)/i)).toBeTruthy();
    expect(screen.getByText(/no cierra las demás ni elimina datos/i)).toBeTruthy();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /cerrar|eliminar|borrar|forzar/i })).toBeNull();
  });

  it('ejecuta onRetry una vez por activación explícita con teclado', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    render(<SingleInstanceBlockedScreen onRetry={onRetry} />);

    const retryButton = screen.getByRole('button', { name: 'Reintentar acceso' });
    expect(onRetry).not.toHaveBeenCalled();

    await user.tab();
    expect(document.activeElement).toBe(retryButton);

    await user.keyboard('{Enter}');
    expect(onRetry).toHaveBeenCalledTimes(1);

    await user.keyboard(' ');
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('ejecuta onRetry una sola vez al pulsar la acción principal', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    render(<SingleInstanceBlockedScreen onRetry={onRetry} />);

    expect(onRetry).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Reintentar acceso' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
