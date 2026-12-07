/* @vitest-environment jsdom */

import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDismissibleHistoryLayer } from '../useDismissibleHistoryLayer';
import { beginCatalogImportOperation, getCatalogImportOperation } from '../../services/backup/catalogImportOperation';

function ProtectedLayer({ onDismiss }) {
  useDismissibleHistoryLayer({
    isOpen: true,
    onDismiss,
    layerId: 'protected-import-test',
    dismissible: false
  });
  return <div>protected</div>;
}

function LayerStack({ topOpen, onUnderlyingDismiss = () => {} }) {
  useDismissibleHistoryLayer({
    isOpen: true,
    onDismiss: onUnderlyingDismiss,
    layerId: 'csv-under-import-test'
  });
  useDismissibleHistoryLayer({
    isOpen: topOpen,
    onDismiss: () => {},
    layerId: 'global-import-test',
    dismissible: false
  });
  return <div>layers</div>;
}

describe('useDismissibleHistoryLayer protected mode', () => {
  let activeOperation;
  afterEach(() => {
    activeOperation?.release();
    activeOperation = null;
    cleanup();
  });

  it('keeps replacing the history layer after Back without dismissing the active operation', async () => {
    const onDismiss = vi.fn();
    const initialUrl = window.location.href;
    const view = render(<ProtectedLayer onDismiss={onDismiss} />);
    let token = window.history.state?.__lanzoDismissibleLayer;
    expect(token).toBeTruthy();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await act(async () => { window.history.back(); });
      await waitFor(() => {
        expect(window.history.state?.__lanzoDismissibleLayer).toBeTruthy();
        expect(window.history.state.__lanzoDismissibleLayer).not.toBe(token);
      });
      token = window.history.state.__lanzoDismissibleLayer;
      expect(window.location.href).toBe(initialUrl);
    }

    expect(onDismiss).not.toHaveBeenCalled();
    view.unmount();
  });

  it('checks the synchronous operation lock before dismissing a previously open modal', async () => {
    const onDismiss = vi.fn();
    const initialUrl = window.location.href;
    function ImportAwareLayer() {
      useDismissibleHistoryLayer({
        isOpen: true,
        onDismiss,
        layerId: 'import-aware-test',
        canDismiss: () => !getCatalogImportOperation()
      });
      return <div>modal</div>;
    }

    const view = render(<ImportAwareLayer />);
    const token = window.history.state?.__lanzoDismissibleLayer;
    activeOperation = beginCatalogImportOperation({ productCount: 1 });
    expect(activeOperation).toBeTruthy();

    await act(async () => { window.history.back(); });
    await waitFor(() => {
      expect(window.history.state?.__lanzoDismissibleLayer).toBeTruthy();
      expect(window.history.state.__lanzoDismissibleLayer).not.toBe(token);
    });
    expect(getCatalogImportOperation()).toMatchObject({ phase: 'confirming' });
    expect(window.location.href).toBe(initialUrl);
    expect(onDismiss).not.toHaveBeenCalled();

    activeOperation.release();
    activeOperation = null;
    view.unmount();
  });

  it('consumes each closed top layer entry and restores the underlying CSV layer', async () => {
    const onUnderlyingDismiss = vi.fn();
    const view = render(<LayerStack topOpen onUnderlyingDismiss={onUnderlyingDismiss} />);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const topToken = window.history.state?.__lanzoDismissibleLayer;
      expect(topToken).toContain('global-import-test');

      view.rerender(<LayerStack topOpen={false} onUnderlyingDismiss={onUnderlyingDismiss} />);
      await waitFor(() => {
        expect(window.history.state?.__lanzoDismissibleLayer).toBeTruthy();
        expect(window.history.state.__lanzoDismissibleLayer).not.toBe(topToken);
      });
      const csvToken = window.history.state.__lanzoDismissibleLayer;
      expect(csvToken).toContain('csv-under-import-test');
      expect(onUnderlyingDismiss).not.toHaveBeenCalled();

      if (attempt === 0) {
        window.history.forward();
        await waitFor(() => expect(window.history.state?.__lanzoDismissibleLayer).toBeUndefined());
        expect(onUnderlyingDismiss).not.toHaveBeenCalled();
        window.history.back();
        await waitFor(() => expect(window.history.state?.__lanzoDismissibleLayer).toBe(csvToken));
      }

      if (attempt < 2) view.rerender(<LayerStack topOpen onUnderlyingDismiss={onUnderlyingDismiss} />);
    }

    view.unmount();
    await waitFor(() => expect(window.history.state?.__lanzoDismissibleLayer).toBeUndefined());
  });
});
