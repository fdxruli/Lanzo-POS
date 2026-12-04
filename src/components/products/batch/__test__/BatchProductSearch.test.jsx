// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BatchProductSearch from '../BatchProductSearch';

const baseProps = (overrides = {}) => ({
  searchTerm: 'cam',
  onSearchTermChange: vi.fn(),
  onClearSelection: vi.fn(),
  showSuggestions: true,
  onSetShowSuggestions: vi.fn(),
  filteredProducts: [{ id: 'product-stable-id', name: 'Camisa', sku: 'CAM-01' }],
  onSelectProduct: vi.fn(),
  searchStatus: 'results',
  onRetrySearch: vi.fn(),
  ...overrides
});

afterEach(() => cleanup());

describe('BatchProductSearch', () => {
  it('selects a suggestion once with ArrowDown and Enter using its stable ID', () => {
    const props = baseProps();
    render(<BatchProductSearch {...props} />);
    const input = screen.getByRole('combobox');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-activedescendant', 'batch-product-search-suggestions-option-product-stable-id');
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(props.onSelectProduct).toHaveBeenCalledTimes(1);
    expect(props.onSelectProduct).toHaveBeenCalledWith(props.filteredProducts[0]);
  });

  it('selects a pointer or touch click once without a pointer-down callback', () => {
    const props = baseProps();
    render(<BatchProductSearch {...props} />);
    const option = screen.getByRole('option', { name: /Camisa/ });

    fireEvent.pointerDown(option);
    expect(props.onSelectProduct).not.toHaveBeenCalled();
    fireEvent.click(option);

    expect(props.onSelectProduct).toHaveBeenCalledTimes(1);
  });

  it('announces loading, no-match, and error states separately', () => {
    const { rerender } = render(<BatchProductSearch {...baseProps({ searchStatus: 'loading', filteredProducts: [] })} />);
    expect(screen.getByRole('status')).toHaveTextContent('Buscando productos');

    rerender(<BatchProductSearch {...baseProps({ searchStatus: 'empty', filteredProducts: [] })} />);
    expect(screen.getByRole('status')).toHaveTextContent('Sin coincidencias');

    const props = baseProps({ searchStatus: 'error', filteredProducts: [] });
    rerender(<BatchProductSearch {...props} />);
    expect(screen.getByRole('alert')).toHaveTextContent('No se pudo consultar');
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar búsqueda' }));
    expect(props.onRetrySearch).toHaveBeenCalledOnce();
  });

  it('closes the suggestions on Escape without losing the query', () => {
    const props = baseProps();
    render(<BatchProductSearch {...props} />);
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(props.onSetShowSuggestions).toHaveBeenCalledWith(false);
    expect(input).toHaveValue('cam');
  });
});
