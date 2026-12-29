// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CajaSectionTabs from '../CajaSectionTabs';

afterEach(cleanup);

describe('CajaSectionTabs', () => {
  it('exposes tab semantics and supports arrow-key section navigation', () => {
    const onChange = vi.fn();
    render(<CajaSectionTabs
      sections={[{ id: 'turno', label: 'Turno' }, { id: 'historial', label: 'Historial' }]}
      activeSection="turno"
      onChange={onChange}
    />);

    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Turno' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Turno' })).toHaveAttribute('aria-controls', 'caja-section-turno');
    expect(screen.getByRole('tablist')).toHaveClass('tabs-container', 'caja-section-tabs');
    expect(screen.getByRole('tab', { name: 'Turno' })).toHaveClass('tab-btn', 'caja-section-tab', 'active');
    expect(screen.getByRole('tab', { name: 'Historial' })).toHaveAttribute('tabindex', '-1');

    const turnoTab = screen.getByRole('tab', { name: 'Turno' });
    turnoTab.focus();
    fireEvent.keyDown(turnoTab, { key: 'ArrowRight' });

    expect(onChange).toHaveBeenCalledWith('historial');
    expect(screen.getByRole('tab', { name: 'Historial' })).toHaveFocus();
  });

  it('uses Home and End to focus the first and last available tabs', () => {
    const onChange = vi.fn();
    render(<CajaSectionTabs
      sections={[
        { id: 'turno', label: 'Turno' },
        { id: 'movimientos', label: 'Movimientos' },
        { id: 'historial', label: 'Historial' }
      ]}
      activeSection="movimientos"
      onChange={onChange}
    />);

    const middleTab = screen.getByRole('tab', { name: 'Movimientos' });
    middleTab.focus();
    fireEvent.keyDown(middleTab, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith('turno');
    expect(screen.getByRole('tab', { name: 'Turno' })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Turno' }), { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith('historial');
    expect(screen.getByRole('tab', { name: 'Historial' })).toHaveFocus();
  });

  it('keeps focus outside the tablist when activeSection changes externally', () => {
    const sections = [
      { id: 'turno', label: 'Turno' },
      { id: 'negocio', label: 'Negocio' }
    ];
    const renderTabs = (activeSection) => (
      <>
        <button type="button">Control externo</button>
        <CajaSectionTabs sections={sections} activeSection={activeSection} onChange={vi.fn()} />
      </>
    );
    const { rerender } = render(renderTabs('turno'));
    const externalControl = screen.getByRole('button', { name: 'Control externo' });
    externalControl.focus();

    rerender(renderTabs('negocio'));

    expect(screen.getByRole('tab', { name: 'Negocio' })).toHaveAttribute('aria-selected', 'true');
    expect(externalControl).toHaveFocus();
  });
});
