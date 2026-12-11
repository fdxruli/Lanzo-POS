// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ moduleLoads: 0 }));

vi.mock('../GoogleDriveOAuthSettings', () => {
  state.moduleLoads += 1;
  return {
    default: ({ mode }) => <div data-testid="google-drive-settings">Drive settings: {mode}</div>
  };
});

const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(navigator, 'onLine');

const setOnline = (online) => {
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    value: online
  });
};

afterEach(() => {
  cleanup();
  if (originalOnLineDescriptor) {
    Object.defineProperty(navigator, 'onLine', originalOnLineDescriptor);
  } else {
    delete navigator.onLine;
  }
  state.moduleLoads = 0;
  vi.resetModules();
});

describe('Google Drive settings network boundary', () => {
  it('keeps the local backup fallback available without loading OAuth while offline', async () => {
    setOnline(false);
    const { default: GoogleDriveSettingsPanel } = await import('../GoogleDriveSettingsPanel');

    render(<GoogleDriveSettingsPanel mode="connection" />);

    expect(screen.getByRole('status')).toHaveTextContent('Google Drive requiere conexión a internet.');
    expect(screen.getByText(/copias locales cifradas siguen disponibles/i)).toBeInTheDocument();
    expect(state.moduleLoads).toBe(0);
  });

  it('loads OAuth after reconnect and keeps the active Drive panel mounted if the network drops', async () => {
    setOnline(false);
    const { default: GoogleDriveSettingsPanel } = await import('../GoogleDriveSettingsPanel');
    render(<GoogleDriveSettingsPanel mode="recovery" />);

    setOnline(true);
    window.dispatchEvent(new Event('online'));

    expect(await screen.findByTestId('google-drive-settings')).toHaveTextContent('Drive settings: recovery');
    await waitFor(() => expect(state.moduleLoads).toBe(1));

    setOnline(false);
    window.dispatchEvent(new Event('offline'));

    expect(screen.getByTestId('google-drive-settings')).toBeInTheDocument();
    expect(screen.queryByText(/Google Drive requiere conexión/)).not.toBeInTheDocument();
  });
});
