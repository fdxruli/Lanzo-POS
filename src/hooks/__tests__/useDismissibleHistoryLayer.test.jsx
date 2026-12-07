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
});
