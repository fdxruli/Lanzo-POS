// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, waitFor } from '@testing-library/react';
import {
  closeGlobalShellTools,
  consumeGlobalShellToolRequest,
  createGlobalShellToolContext,
  focusGlobalShellLauncher,
  focusGlobalShellSurface,
  getGlobalShellToolsSnapshot,
  GLOBAL_SHELL_TOOLS,
  reconcileGlobalShellToolContext,
  requestGlobalShellTool,
  setGlobalShellAssistantAvailability
} from '../globalShellTools';

const actor = {
  status: 'granted',
  generation: 4,
  actorKey: 'admin:operator-4',
  sessionId: 'session-4',
  tenant: { opaqueId: 'tenant-4', generation: 2 }
};

beforeEach(() => {
  closeGlobalShellTools();
  setGlobalShellAssistantAvailability('available');
});

afterEach(() => {
  cleanup();
  closeGlobalShellTools();
  setGlobalShellAssistantAvailability('available');
  vi.restoreAllMocks();
});

describe('global shell tool lifecycle', () => {
  it('keeps only the latest request and consumes it once by identity', () => {
    const context = createGlobalShellToolContext(actor, '/caja', '?tab=history');
    const first = requestGlobalShellTool(GLOBAL_SHELL_TOOLS.assistant, context);
    const latest = requestGlobalShellTool(GLOBAL_SHELL_TOOLS.assistant, context);

    expect(first).not.toBe(latest);
    expect(getGlobalShellToolsSnapshot().request).toMatchObject({ id: latest, tool: 'assistant', ...context });
    expect(consumeGlobalShellToolRequest(first, GLOBAL_SHELL_TOOLS.assistant)).toBe(false);
    expect(consumeGlobalShellToolRequest(latest, GLOBAL_SHELL_TOOLS.assistant)).toBe(true);
    expect(getGlobalShellToolsSnapshot().request).toBeNull();
  });

  it('invalidates requests after actor, route, configuration, or recovery context changes', () => {
    const context = createGlobalShellToolContext(actor, '/caja', '');
    requestGlobalShellTool(GLOBAL_SHELL_TOOLS.assistant, context);
    reconcileGlobalShellToolContext({ ...context, routeKey: '/configuracion', assistantEnabled: true });
    expect(getGlobalShellToolsSnapshot().request).toBeNull();

    requestGlobalShellTool(GLOBAL_SHELL_TOOLS.assistant, context);
    reconcileGlobalShellToolContext({ ...context, actorScopeKey: 'next-session', assistantEnabled: true });
    expect(getGlobalShellToolsSnapshot().request).toBeNull();

    requestGlobalShellTool(GLOBAL_SHELL_TOOLS.assistant, context);
    reconcileGlobalShellToolContext({ ...context, assistantEnabled: false });
    expect(getGlobalShellToolsSnapshot().request).toBeNull();
  });

  it('turns an unavailable lazy resource into scoped feedback rather than a stale opening request', () => {
    const context = createGlobalShellToolContext(actor, '/caja', '');
    requestGlobalShellTool(GLOBAL_SHELL_TOOLS.assistant, context);

    setGlobalShellAssistantAvailability('unavailable');

    expect(getGlobalShellToolsSnapshot().assistantAvailability).toBe('unavailable');
    expect(getGlobalShellToolsSnapshot().request).toBeNull();
    expect(getGlobalShellToolsSnapshot().feedback).toMatchObject({ kind: 'unavailable', ...context });
    reconcileGlobalShellToolContext({ ...context, routeKey: '/configuracion' });
    expect(getGlobalShellToolsSnapshot().feedback).toBeNull();
  });

  it('returns focus only to a visible enabled launcher and leaves focus in a higher priority dialog', async () => {
    vi.stubGlobal('requestAnimationFrame', undefined);
    const shell = document.createElement('div');
    const hiddenParent = document.createElement('div');
    hiddenParent.style.display = 'none';
    const hiddenLauncher = document.createElement('button');
    hiddenLauncher.dataset.globalShellTool = GLOBAL_SHELL_TOOLS.assistant;
    hiddenParent.appendChild(hiddenLauncher);
    const disabledLauncher = document.createElement('button');
    disabledLauncher.dataset.globalShellTool = GLOBAL_SHELL_TOOLS.assistant;
    disabledLauncher.disabled = true;
    const launcher = document.createElement('button');
    launcher.dataset.globalShellTool = GLOBAL_SHELL_TOOLS.assistant;
    shell.append(hiddenParent, disabledLauncher, launcher);
    document.body.appendChild(shell);

    focusGlobalShellLauncher(GLOBAL_SHELL_TOOLS.assistant);
    await waitFor(() => expect(launcher).toHaveFocus());

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    const dialogAction = document.createElement('button');
    dialog.appendChild(dialogAction);
    document.body.appendChild(dialog);
    dialogAction.focus();

    focusGlobalShellLauncher(GLOBAL_SHELL_TOOLS.assistant);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(dialogAction).toHaveFocus();

    const activePanel = document.createElement('section');
    activePanel.tabIndex = -1;
    dialog.appendChild(activePanel);
    focusGlobalShellSurface(() => activePanel);
    await waitFor(() => expect(activePanel).toHaveFocus());

    const outsidePanel = document.createElement('section');
    outsidePanel.tabIndex = -1;
    shell.appendChild(outsidePanel);
    focusGlobalShellSurface(() => outsidePanel);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(activePanel).toHaveFocus();

    dialog.removeAttribute('aria-modal');
    dialog.className = 'ui-modal';
    focusGlobalShellLauncher(GLOBAL_SHELL_TOOLS.assistant);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(activePanel).toHaveFocus();
  });
});
