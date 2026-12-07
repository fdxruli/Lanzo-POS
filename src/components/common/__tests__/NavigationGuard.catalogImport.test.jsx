/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NavigationGuard from '../NavigationGuard';
import { beginCatalogImportOperation, getCatalogImportOperation } from '../../../services/backup/catalogImportOperation';
import { useDismissibleHistoryLayer } from '../../../hooks/useDismissibleHistoryLayer';

function CsvModalLayer({ onDismiss }) {
  useDismissibleHistoryLayer({
    isOpen: true,
    onDismiss,
    layerId: 'data-transfer-modal-test'
  });
  return <div role="dialog" aria-label="CSV import preview">CSV</div>;
}

describe('catalog import application guard', () => {
  let operation;
  let appRoot;

  afterEach(() => {
    operation?.release();
    operation = null;
    cleanup();
    appRoot?.remove();
    appRoot = null;
  });

  it('shows an unclosable accessible state and restores the app after completion', async () => {
    appRoot = document.createElement('div');
    appRoot.id = 'root';
    document.body.appendChild(appRoot);
    render(<NavigationGuard />, { container: appRoot });
    operation = beginCatalogImportOperation({ productCount: 7 });

    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => operation.update({ phase: 'importing', productCount: 7 }));
    const dialog = await screen.findByRole('dialog', { name: 'Importando catálogo' });
    expect(dialog).toHaveAttribute('aria-busy', 'true');
    expect(dialog).toHaveTextContent('7 productos se están procesando.');
    expect(dialog).toHaveTextContent('No cierres la aplicación');
    expect(appRoot).toHaveAttribute('inert');

    fireEvent.click(document.querySelector('.catalog-import-guard'));
    const escape = fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(escape).toBe(false);
    expect(getCatalogImportOperation()).toMatchObject({ phase: 'importing' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    act(() => operation.release());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(appRoot).not.toHaveAttribute('inert');
  });

  it('keeps unload protection after the guard component unmounts while the import is active', async () => {
    appRoot = document.createElement('div');
    appRoot.id = 'root';
    document.body.appendChild(appRoot);
    const view = render(<NavigationGuard />, { container: appRoot });
    operation = beginCatalogImportOperation({ productCount: 2 });
    act(() => operation.update({ phase: 'importing', productCount: 2 }));
    await screen.findByRole('dialog', { name: 'Importando catálogo' });

    view.unmount();
    expect(getCatalogImportOperation()).toMatchObject({ phase: 'importing' });
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    operation.release();
    operation = null;
    const afterRelease = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterRelease);
    expect(afterRelease.defaultPrevented).toBe(false);
  });

  it('protects the route above the CSV modal and restores its history layer on completion', async () => {
    appRoot = document.createElement('div');
    appRoot.id = 'root';
    document.body.appendChild(appRoot);
    const onCsvDismiss = vi.fn();
    render(
      <>
        <CsvModalLayer onDismiss={onCsvDismiss} />
        <NavigationGuard />
      </>,
      { container: appRoot }
    );
    const csvToken = window.history.state?.__lanzoDismissibleLayer;
    expect(csvToken).toContain('data-transfer-modal-test');

    operation = beginCatalogImportOperation({ productCount: 2 });
    act(() => operation.update({ phase: 'importing', productCount: 2 }));
    await screen.findByRole('dialog', { name: 'Importando catálogo' });
    const importToken = window.history.state?.__lanzoDismissibleLayer;
    await waitFor(() => {
      expect(window.history.state?.__lanzoDismissibleLayer).toContain('catalog-import-operation');
      expect(window.history.state.__lanzoDismissibleLayer).not.toBe(csvToken);
    });

    await act(async () => { window.history.back(); });
    await waitFor(() => {
      expect(window.history.state?.__lanzoDismissibleLayer).toContain('catalog-import-operation');
      expect(window.history.state.__lanzoDismissibleLayer).not.toBe(importToken);
    });
    expect(onCsvDismiss).not.toHaveBeenCalled();
    expect(getCatalogImportOperation()).toMatchObject({ phase: 'importing' });

    act(() => operation.release());
    operation = null;
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Importando catálogo' })).toBeNull());
    await waitFor(() => expect(window.history.state?.__lanzoDismissibleLayer).toBe(csvToken));
    expect(onCsvDismiss).not.toHaveBeenCalled();

    await act(async () => { window.history.back(); });
    await waitFor(() => expect(onCsvDismiss).toHaveBeenCalledOnce());
    expect(getCatalogImportOperation()).toBeNull();
  });
});
