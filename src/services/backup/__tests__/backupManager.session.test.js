/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  clearPersistedBackupKey: vi.fn(),
  getLegacyBackupConfiguration: vi.fn(),
  getBackupSettings: vi.fn(),
  getPersistedBackupKey: vi.fn(),
  savePersistedBackupKey: vi.fn(),
  saveBackupSettings: vi.fn(),
  tenantContext: null
}));

vi.mock('../../auth/actorRuntimeController', () => ({
  actorRuntimeController: { capture: vi.fn(() => ({ actorType: 'admin', assertCurrent: vi.fn() })) }
}));

vi.mock('../../db/dexie', () => ({
  db: {
    open: vi.fn(),
    close: vi.fn(),
    tables: []
  }
}));

vi.mock('../../BackupRiskEvaluator', () => ({
  evaluator: {
    markBackupCompleted: vi.fn()
  }
}));

vi.mock('../../Logger', () => ({
  default: {
    error: vi.fn()
  }
}));

vi.mock('../../tenant/tenantWorkerContext', () => ({
  captureActiveTenantWorkerContext: () => {
    if (!mocks.tenantContext) throw new Error('LOCAL_TENANT_WORKER_CONTEXT_REQUIRED');
    return mocks.tenantContext;
  },
  isActiveTenantWorkerContext: (context) => Boolean(mocks.tenantContext)
    && context?.databaseName === mocks.tenantContext.databaseName
    && context?.generation === mocks.tenantContext.generation
}));

vi.mock('../backupConfigDb', () => ({
  clearPersistedBackupKey: mocks.clearPersistedBackupKey,
  DEFAULT_BACKUP_SETTINGS: {
    configured: false,
    directoryHandle: null
  },
  getLegacyBackupConfiguration: mocks.getLegacyBackupConfiguration,
  getBackupSettings: mocks.getBackupSettings,
  getPersistedBackupKey: mocks.getPersistedBackupKey,
  savePersistedBackupKey: mocks.savePersistedBackupKey,
  saveBackupSettings: mocks.saveBackupSettings
}));

import {
  BACKUP_KEY_SESSION_MARKER,
  BACKUP_PIN_SESSION_KEY,
  backupManager
} from '../backupManager';
import { localTenantAccessController } from '../../tenant/localTenantPolicy';
import { actorRuntimeController } from '../../auth/actorRuntimeController';

const configuredSettings = {
  configured: true,
  directoryHandle: null,
  salt: 'salt',
  verifier: 'verifier',
  iterations: 1000
};

const persistedCryptoKey = {
  type: 'secret',
  extractable: false,
  algorithm: { name: 'AES-GCM' },
  usages: ['encrypt', 'decrypt']
};

describe('BackupManager persisted key', () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    localTenantAccessController.reset();
    mocks.tenantContext = {
      databaseName: `LanzoDB_t_t_${'a'.repeat(32)}`,
      generation: 1,
      tenantAliases: ['license-id:test-license']
    };
    sessionStorage.clear();
    mocks.clearPersistedBackupKey.mockReset();
    mocks.getLegacyBackupConfiguration.mockReset();
    mocks.getBackupSettings.mockReset();
    mocks.getPersistedBackupKey.mockReset();
    mocks.savePersistedBackupKey.mockReset();
    mocks.saveBackupSettings.mockReset();
    mocks.getBackupSettings.mockResolvedValue({ ...configuredSettings });
    mocks.getLegacyBackupConfiguration.mockResolvedValue({ available: false });
    mocks.getPersistedBackupKey.mockResolvedValue(null);
    mocks.savePersistedBackupKey.mockResolvedValue();
    mocks.clearPersistedBackupKey.mockResolvedValue();
    backupManager.worker = null;
    backupManager.pending.clear();
    backupManager.settings = {};
    backupManager.tenantKey = null;
    backupManager.tenantContext = null;
    backupManager.state.initialized = false;
    backupManager.state.configured = false;
    backupManager.state.unlocked = false;
    backupManager.state.supported = false;
    backupManager.state.permission = 'unsupported';
    vi.restoreAllMocks();
  });

  it('bloquea backup antes de tocar el worker si no hay tenant concedido', async () => {
    mocks.tenantContext = null;
    const workerSpy = vi.spyOn(backupManager, 'callWorker');

    await expect(backupManager.backup()).rejects.toThrow('BACKUP_TENANT_ACCESS_REQUIRED');
    expect(workerSpy).not.toHaveBeenCalled();
  });

  it('distinguishes a tenant with no PIN from a configured locked session before reading business data', async () => {
    mocks.getBackupSettings.mockResolvedValue({ configured: false, directoryHandle: null });
    const worker = vi.spyOn(backupManager, 'callWorker');
    const read = vi.spyOn(backupManager, 'getMutationSnapshot');
    await expect(backupManager.backup({ reason: 'cash_close' })).rejects.toThrow('BACKUP_NOT_CONFIGURED');
    expect(backupManager.getStatus().configured).toBe(false);
    expect(backupManager.getStatus().unlocked).toBe(false);
    expect(worker).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    await expect(backupManager.unlock('12345678')).rejects.toThrow('BACKUP_NOT_CONFIGURED');

    mocks.tenantContext = { ...mocks.tenantContext, databaseName: `LanzoDB_t_t_${'b'.repeat(32)}`, generation: 2 };
    mocks.getBackupSettings.mockResolvedValue({ ...configuredSettings });
    await expect(backupManager.backup({ reason: 'cash_close' })).rejects.toThrow('BACKUP_SESSION_LOCKED');
    expect(backupManager.getStatus().configured).toBe(true);
    expect(backupManager.getStatus().unlocked).toBe(false);
    expect(worker).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(mocks.saveBackupSettings).not.toHaveBeenCalled();
  });

  it('keeps a configured backup locked if the existing PIN is rejected', async () => {
    const worker = vi.spyOn(backupManager, 'callWorker').mockRejectedValue(new Error('BACKUP_PIN_INVALID'));
    await expect(backupManager.unlock('87654321')).rejects.toThrow('BACKUP_PIN_INVALID');
    expect(backupManager.getStatus().unlocked).toBe(false);
    await expect(backupManager.backup({ reason: 'manual_settings' })).rejects.toThrow('BACKUP_SESSION_LOCKED');
    expect(worker).toHaveBeenCalledTimes(1);
    expect(mocks.savePersistedBackupKey).not.toHaveBeenCalled();
  });

  it('restores on a clean device without requiring prior backup configuration', async () => {
    mocks.getBackupSettings.mockResolvedValue({ configured: false, directoryHandle: null });
    mocks.getPersistedBackupKey.mockResolvedValue(null);
    const workerSpy = vi.spyOn(backupManager, 'callWorker').mockResolvedValue({
      restored: true,
      partial: false,
      coverage: { complete: true }
    });
    const file = new Blob(['encrypted archive']);
    const preview = { destinationHasBusinessData: false };
    workerSpy.mockResolvedValueOnce(preview);
    await backupManager.inspectRestore(file, '12345678');
    const result = await backupManager.restore(file, '12345678', preview);

    expect(result.restored).toBe(true);
    expect(workerSpy).toHaveBeenCalledWith('restore', expect.objectContaining({
      file,
      pin: '12345678',
      expectedDestinationHasBusinessData: false
    }));
    expect(workerSpy).not.toHaveBeenCalledWith('backup', expect.anything());
  });

  it('rejects restore with pending destination operations before making a pre-restore copy', async () => {
    const preview = {
      destinationHasBusinessData: true,
      destinationPendingOperationCounts: { sync_outbox: 1, financial_intents: 0 }
    };
    const workerSpy = vi.spyOn(backupManager, 'callWorker').mockResolvedValue(preview);
    const file = new Blob(['encrypted archive']);
    await backupManager.inspectRestore(file, '12345678');
    workerSpy.mockClear();
    await expect(backupManager.restore(file, '12345678', preview)).rejects.toThrow('BACKUP_RESTORE_PENDING_OPERATIONS');

    expect(workerSpy).not.toHaveBeenCalled();
  });

  it('requires destination protection and never restores when the preventive copy fails', async () => {
    const file = new Blob(['encrypted archive']);
    const preview = { destinationHasBusinessData: true };
    const workerSpy = vi.spyOn(backupManager, 'callWorker').mockResolvedValue(preview);
    await backupManager.inspectRestore(file, '12345678');
    await backupManager.ensureTenantContext(mocks.tenantContext);
    backupManager.state.configured = false;
    await expect(backupManager.restore(file, '12345678', preview))
      .rejects.toThrow('BACKUP_DESTINATION_PROTECTION_REQUIRED');
    backupManager.state.configured = true;
    backupManager.state.unlocked = true;
    const copy = vi.spyOn(backupManager, 'backup').mockResolvedValue({ success: false });
    await expect(backupManager.restore(file, '12345678', preview)).rejects.toThrow('BACKUP_PRE_RESTORE_FAILED');
    expect(copy).toHaveBeenCalledWith({ reason: 'pre_restore', manual: true });
    expect(workerSpy).not.toHaveBeenCalledWith('restore', expect.anything());
  });

  it('requires a fresh review when the file or the actor that inspected it changes', async () => {
    const reviewedActor = { actorType: 'admin', assertCurrent: vi.fn() };
    vi.mocked(actorRuntimeController.capture).mockReturnValueOnce(reviewedActor);
    const file = new Blob(['encrypted archive']);
    const preview = { destinationHasBusinessData: false };
    const workerSpy = vi.spyOn(backupManager, 'callWorker').mockResolvedValue(preview);
    await backupManager.inspectRestore(file, '12345678');
    workerSpy.mockClear();
    await expect(backupManager.restore(new Blob(['different file']), '12345678', preview))
      .rejects.toThrow('BACKUP_RESTORE_REVIEW_REQUIRED');
    reviewedActor.assertCurrent.mockImplementation(() => { throw new Error('ACTOR_CONTEXT_STALE'); });
    await expect(backupManager.restore(file, '12345678', preview)).rejects.toThrow('ACTOR_CONTEXT_STALE');
    expect(workerSpy).not.toHaveBeenCalled();
  });

  it.each(['actor', 'tenant'])('denies worker write authorization after %s revocation', async (revocation) => {
    const assertCurrent = vi.fn();
    vi.mocked(actorRuntimeController.capture).mockReturnValueOnce({ actorType: 'admin', assertCurrent });
    vi.stubGlobal('Worker', class {
      postMessage = vi.fn();
    });
    const operation = backupManager.callWorker('restore', { context: mocks.tenantContext });
    const worker = backupManager.worker;
    const id = worker.postMessage.mock.calls[0][0].id;
    if (revocation === 'actor') assertCurrent.mockImplementation(() => { throw new Error('ACTOR_CONTEXT_STALE'); });
    else mocks.tenantContext = null;
    worker.onmessage({ data: { type: 'restore-authority', id, requestId: 10 } });
    expect(worker.postMessage).toHaveBeenLastCalledWith({ command: 'restore-authority', requestId: 10, authorized: false });
    worker.onmessage({ data: { type: 'error', id, error: { message: 'BACKUP_TENANT_CONTEXT_STALE' } } });
    await expect(operation).rejects.toThrow('BACKUP_TENANT_CONTEXT_STALE');
  });

  it('surfaces an unassigned prior configuration without reading its key into the active business', async () => {
    mocks.getBackupSettings.mockResolvedValue({ configured: false, directoryHandle: null });
    mocks.getLegacyBackupConfiguration.mockResolvedValue({
      available: true,
      configured: true,
      hasPersistedKey: true,
      directoryName: 'Respaldos anteriores',
      lastBackupFile: 'RESPALDO_LANZO_legacy.lzbk'
    });
    const workerSpy = vi.spyOn(backupManager, 'callWorker');

    const status = await backupManager.initialize();

    expect(status.configured).toBe(false);
    expect(status.legacyConfiguration).toMatchObject({
      available: true,
      hasPersistedKey: true,
      directoryName: 'Respaldos anteriores'
    });
    expect(mocks.getPersistedBackupKey).toHaveBeenCalledWith(`t_${'a'.repeat(32)}`);
    expect(mocks.getPersistedBackupKey).not.toHaveBeenCalledWith('primary');
    expect(workerSpy).not.toHaveBeenCalled();
  });

  it('loads a separate configuration after the active business changes', async () => {
    const configurationKeys = [];
    mocks.getBackupSettings.mockImplementation(async (tenantKey) => {
      configurationKeys.push(tenantKey);
      return { configured: tenantKey === `t_${'a'.repeat(32)}`, directoryHandle: null };
    });
    await backupManager.initialize();
    mocks.tenantContext = {
      databaseName: `LanzoDB_t_t_${'b'.repeat(32)}`,
      generation: 2,
      tenantAliases: ['license-id:second-business']
    };

    await backupManager.ensureTenantContext(mocks.tenantContext);

    expect(configurationKeys).toEqual([`t_${'a'.repeat(32)}`, `t_${'b'.repeat(32)}`]);
    expect(backupManager.state.configured).toBe(false);
  });

  it('persiste solo la CryptoKey despues de desbloquear correctamente', async () => {
    vi.spyOn(backupManager, 'callWorker').mockResolvedValue({
      key: persistedCryptoKey,
      verifier: 'verifier'
    });

    await backupManager.unlock('12345678');

    expect(sessionStorage.getItem(BACKUP_PIN_SESSION_KEY)).toBeNull();
    expect(mocks.savePersistedBackupKey).toHaveBeenCalledWith({
      key: persistedCryptoKey,
      verifier: 'verifier',
      salt: 'salt',
      iterations: 1000,
      sessionId: expect.any(String)
    }, `t_${'a'.repeat(32)}`);
    expect(backupManager.state.unlocked).toBe(true);
  });

  it('reanuda silenciosamente con una CryptoKey persistida', async () => {
    sessionStorage.setItem(`${BACKUP_KEY_SESSION_MARKER}:t_${'a'.repeat(32)}`, 'session-1');
    mocks.getPersistedBackupKey.mockResolvedValue({
      key: persistedCryptoKey,
      verifier: 'verifier',
      salt: 'salt',
      iterations: 1000,
      sessionId: 'session-1'
    });
    const callWorker = vi.spyOn(backupManager, 'callWorker').mockResolvedValue({
      resumed: true
    });

    const status = await backupManager.initialize();

    expect(callWorker).toHaveBeenCalledWith('resume', {
      key: persistedCryptoKey,
      verifier: 'verifier',
      salt: 'salt',
      iterations: 1000
    });
    expect(status.unlocked).toBe(true);
  });

  it('elimina el PIN legado de sessionStorage al inicializar', async () => {
    sessionStorage.setItem(BACKUP_PIN_SESSION_KEY, '12345678');

    await backupManager.initialize();

    expect(sessionStorage.getItem(BACKUP_PIN_SESSION_KEY)).toBeNull();
  });

  it('descarta una clave persistida que no coincide con la configuracion', async () => {
    sessionStorage.setItem(`${BACKUP_KEY_SESSION_MARKER}:t_${'a'.repeat(32)}`, 'session-1');
    mocks.getPersistedBackupKey.mockResolvedValue({
      key: persistedCryptoKey,
      verifier: 'old-verifier',
      salt: 'salt',
      iterations: 1000,
      sessionId: 'session-1'
    });

    const status = await backupManager.initialize();

    expect(status.unlocked).toBe(false);
    expect(mocks.clearPersistedBackupKey).toHaveBeenCalledOnce();
  });

  it('descarta la clave al iniciar una nueva sesion del navegador', async () => {
    mocks.getPersistedBackupKey.mockResolvedValue({
      key: persistedCryptoKey,
      verifier: 'verifier',
      salt: 'salt',
      iterations: 1000,
      sessionId: 'closed-session'
    });

    const status = await backupManager.initialize();

    expect(status.unlocked).toBe(false);
    expect(mocks.clearPersistedBackupKey).toHaveBeenCalledOnce();
  });

  it('borra la clave persistida al bloquear', async () => {
    sessionStorage.setItem(BACKUP_PIN_SESSION_KEY, '12345678');
    backupManager.state.unlocked = true;

    await backupManager.lock();

    expect(sessionStorage.getItem(BACKUP_PIN_SESSION_KEY)).toBeNull();
    expect(mocks.clearPersistedBackupKey).toHaveBeenCalledOnce();
    expect(backupManager.state.unlocked).toBe(false);
  });

  it('mantiene el desbloqueo en memoria si no puede persistir la CryptoKey', async () => {
    mocks.savePersistedBackupKey.mockRejectedValue(new DOMException('Blocked', 'DataCloneError'));
    vi.spyOn(backupManager, 'callWorker').mockResolvedValue({
      key: persistedCryptoKey,
      verifier: 'verifier'
    });

    await expect(backupManager.unlock('12345678')).resolves.toBe(true);
    expect(backupManager.state.unlocked).toBe(true);
  });

  it('reemplaza la CryptoKey persistida despues de cambiar el PIN', async () => {
    const directoryHandle = {
      queryPermission: vi.fn().mockResolvedValue('granted')
    };
    backupManager.settings = {
      ...configuredSettings,
      directoryHandle
    };
    mocks.getBackupSettings.mockResolvedValue({ ...configuredSettings, directoryHandle });
    backupManager.state.initialized = true;
    backupManager.state.configured = true;
    backupManager.state.supported = true;
    vi.spyOn(backupManager, 'callWorker')
      .mockResolvedValueOnce({ key: persistedCryptoKey, verifier: 'verifier' })
      .mockResolvedValueOnce({
        key: persistedCryptoKey,
        verifier: 'new-verifier',
        lastFileName: 'backup.lanzo'
      });
    mocks.saveBackupSettings.mockImplementation(async (updates) => ({
      ...backupManager.settings,
      ...updates
    }));

    await backupManager.changePin('12345678', '87654321');

    expect(sessionStorage.getItem(BACKUP_PIN_SESSION_KEY)).toBeNull();
    expect(mocks.savePersistedBackupKey).toHaveBeenLastCalledWith({
      key: persistedCryptoKey,
      verifier: 'new-verifier',
      salt: expect.any(String),
      iterations: expect.any(Number),
      sessionId: expect.any(String)
    }, `t_${'a'.repeat(32)}`);
    expect(backupManager.state.unlocked).toBe(true);
  });
});
