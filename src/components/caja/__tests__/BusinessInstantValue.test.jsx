// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BusinessInstantValue from '../BusinessInstantValue';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('BusinessInstantValue', () => {
  it('renders a semantic time with the configured business timezone and original timestamp', () => {
    render(<BusinessInstantValue value="2026-12-08T21:58:04.000Z" timeZone="America/Merida" />);

    const time = screen.getByText('08/12/2026, 15:58:04', { selector: 'time' });
    expect(time).toHaveAttribute('datetime', '2026-12-08T21:58:04.000Z');
  });

  it('keeps absent, invalid and future values distinct', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T21:58:04.000Z'));
    render(
      <div>
        <BusinessInstantValue value={null} missingText="Sin fecha" />
        <BusinessInstantValue value="invalid" invalidText="Registro inválido" />
        <BusinessInstantValue value="2026-12-08T21:58:05.000Z" timeZone="America/Merida" futureText="Fecha futura" />
      </div>
    );

    expect(screen.getByText('Sin fecha')).toBeVisible();
    expect(screen.getByText('Registro inválido')).toBeVisible();
    expect(document.querySelector('.caja-business-instant--future')).toHaveTextContent('Fecha futura: 08/12/2026, 15:58:05');
    expect(screen.getByText('08/12/2026, 15:58:05', { selector: 'time' })).toBeVisible();
  });

  it('presents a date-only record without adding an hour', () => {
    render(<BusinessInstantValue value="2026-12-08" timeZone="America/Merida" />);

    expect(screen.getByText('08/12/2026', { selector: 'time' })).toHaveAttribute('datetime', '2026-12-08');
  });
});
