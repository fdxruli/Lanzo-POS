// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  requestAdminServiceWorkerUpdateCheck,
  resetAdminServiceWorkerUpdateMonitorForTests,
  getAdminUpdateCheckState,
  startAdminServiceWorkerUpdateMonitor,
} from '../adminServiceWorkerUpdateMonitor';
import {
  getAdminServiceWorkerState,
  refreshAdminServiceWorkerBuild,
  resetAdminServiceWorkerForTests,
  startAdminServiceWorker,
} from '../adminServiceWorker';
import { MessageChannel } from 'node:worker_threads';

class FakeEventTarget {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(type, listeners.filter((candidate) => candidate !== listener));
  }

  dispatch(type) {
    (this.listeners.get(type) || []).forEach((listener) => listener());
  }
}

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

function createHarness() {
  const fetchTarget = vi.fn().mockImplementation(async () => new Response(JSON.stringify({
    app: 'lanzo-pos', version: '4.0.0', commit: 'abc', builtAt: '2026-11-06T00:00:00Z', buildId: 'published',
  }), { headers: { 'content-type': 'application/json' } }));
  const registration = { update: vi.fn().mockResolvedValue(undefined) };
  const serviceWorker = {
    getRegistration: vi.fn().mockResolvedValue(registration),
  };
  const windowTarget = new FakeEventTarget();
  windowTarget.setInterval = vi.fn(() => 17);
  windowTarget.clearInterval = vi.fn();
  const documentTarget = new FakeEventTarget();
  documentTarget.visibilityState = 'visible';

  return {
    documentTarget,
    fetchTarget,
    navigatorTarget: { serviceWorker, onLine: true },
    registration,
    serviceWorker,
    windowTarget,
  };
}

describe('administrative Service Worker update monitor', () => {
  afterEach(() => { resetAdminServiceWorkerUpdateMonitorForTests(); resetAdminServiceWorkerForTests(); });

  it('throttles route-triggered update checks to one request per minute', async () => {
    const harness = createHarness();

    await expect(requestAdminServiceWorkerUpdateCheck({
      ...harness,
      now: () => 60_000,
    })).resolves.toMatchObject({ status: 'uncontrolled' });

    await expect(requestAdminServiceWorkerUpdateCheck({
      ...harness,
      now: () => 90_000,
    })).resolves.toEqual({ status: 'throttled' });

    await expect(requestAdminServiceWorkerUpdateCheck({
      ...harness,
      now: () => 121_000,
    })).resolves.toMatchObject({ status: 'uncontrolled' });

    expect(harness.registration.update).toHaveBeenCalledTimes(2);
  });

  it('does not attempt a network update while offline', async () => {
    const harness = createHarness();
    harness.navigatorTarget.onLine = false;

    await expect(requestAdminServiceWorkerUpdateCheck({
      ...harness,
    })).resolves.toMatchObject({ status: 'offline', workerStatus: 'unknown', installationVerified: false });

    expect(harness.serviceWorker.getRegistration).not.toHaveBeenCalled();
  });

  it('checks on startup and registers focus, resume, visibility, online, and pageshow triggers', async () => {
    const harness = createHarness();
    let currentTime = 60_000;
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);

    const stop = startAdminServiceWorkerUpdateMonitor(harness);
    await flushPromises();
    expect(harness.registration.update).toHaveBeenCalledOnce();
    expect(harness.windowTarget.setInterval).toHaveBeenCalledWith(expect.any(Function), 5 * 60 * 1000);

    currentTime = 121_000;
    harness.windowTarget.dispatch('focus');
    await flushPromises();
    expect(harness.registration.update).toHaveBeenCalledTimes(2);

    stop();
    expect(harness.windowTarget.clearInterval).toHaveBeenCalledWith(17);
    dateNow.mockRestore();
  });
});

describe('truthful deployment checks', () => {
  afterEach(() => { resetAdminServiceWorkerUpdateMonitorForTests(); vi.restoreAllMocks(); });

  it('does not call a matching document fully current while its Service Worker is uncontrolled', async () => {
    const harness = createHarness();
    const result = await requestAdminServiceWorkerUpdateCheck({ ...harness, runningBuildId: 'published' });
    expect(result).toMatchObject({
      status: 'uncontrolled', documentStatus: 'current', workerStatus: 'uncontrolled',
      documentVerified: false, installationVerified: false,
    });
    expect(harness.fetchTarget).toHaveBeenCalledWith(expect.stringContaining('/build-info.json?'), expect.objectContaining({ cache: 'no-store' }));
    expect(harness.registration.update).toHaveBeenCalledOnce();
  });

  it.each(['network', 'worker', 'html', 'invalid-json'])('never reports current after %s failure', async failure => {
    const harness = createHarness();
    if (failure === 'network') harness.fetchTarget.mockRejectedValue(new TypeError('Failed to fetch'));
    if (failure === 'worker') harness.registration.update.mockRejectedValue(new Error('update failed'));
    if (failure === 'html') harness.fetchTarget.mockImplementation(async () => new Response('<html/>', { headers: { 'content-type': 'text/html' } }));
    if (failure === 'invalid-json') harness.fetchTarget.mockImplementation(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    await expect(requestAdminServiceWorkerUpdateCheck({ ...harness, runningBuildId: 'published' })).resolves.toMatchObject({ status: 'error' });
  });

  it('shares simultaneous manual and automatic requests', async () => {
    const harness = createHarness();
    const first = requestAdminServiceWorkerUpdateCheck(harness);
    const second = requestAdminServiceWorkerUpdateCheck({ ...harness, force: true });
    expect(first).toBe(second);
    await first;
    expect(harness.registration.update).toHaveBeenCalledOnce();
    expect(harness.fetchTarget).toHaveBeenCalledOnce();
  });

  it('waits for installation and reports an incomplete download as error', async () => {
    const harness = createHarness();
    const installing = new FakeEventTarget();
    installing.state = 'installing';
    harness.registration.installing = installing;
    const check = requestAdminServiceWorkerUpdateCheck(harness);
    await flushPromises();
    expect(getAdminUpdateCheckState().status).toBe('checking');
    installing.state = 'redundant';
    installing.dispatch('statechange');
    await expect(check).resolves.toMatchObject({ status: 'error' });
    expect(installing.listeners.get('statechange')).toEqual([]);
  });

  it('times out and permits a later retry without retaining installation listeners', async () => {
    const harness = createHarness();
    const installing = new FakeEventTarget();
    installing.state = 'installing';
    harness.registration.installing = installing;
    await expect(requestAdminServiceWorkerUpdateCheck({ ...harness, timeoutMs: 15 })).resolves.toMatchObject({ status: 'error' });
    expect(installing.listeners.get('statechange')).toEqual([]);
    harness.registration.installing = null;
    await expect(requestAdminServiceWorkerUpdateCheck({ ...harness, force: true })).resolves.toMatchObject({ status: 'uncontrolled' });
  });

  it('preserves document-only web updates without claiming a PWA controller', async () => {
    const harness = createHarness();
    await expect(requestAdminServiceWorkerUpdateCheck({ ...harness, navigatorTarget: { onLine: true } })).resolves.toMatchObject({
      status: 'available', documentStatus: 'outdated', workerStatus: 'unsupported', installationVerified: false,
    });
  });
});

const CURRENT_BUILD = 'a'.repeat(40) + ':2026-12-29T05:00:00.000Z';

function createWorkerIdentityHarness({
  response = CURRENT_BUILD,
  respond = true,
  waiting = false,
  active = true,
  publishedBuild = CURRENT_BUILD,
} = {}) {
  const serviceWorker = new FakeEventTarget();
  const controller = active ? {
    state: 'activated',
    postMessage: vi.fn((message, ports) => {
      if (message.type === 'ADMIN_BUILD_INFO' && respond) ports[0].postMessage({ buildId: response });
    }),
  } : null;
  const pending = waiting ? {
    state: 'installed',
    postMessage: vi.fn((message, ports) => {
      if (message.type === 'ADMIN_BUILD_INFO') ports[0].postMessage({ buildId: response });
    }),
  } : null;
  const registration = new FakeEventTarget();
  registration.active = active ? controller : null;
  registration.installing = null;
  registration.waiting = pending;
  registration.update = vi.fn().mockResolvedValue(undefined);
  serviceWorker.controller = controller;
  serviceWorker.register = vi.fn().mockResolvedValue(registration);
  const windowTarget = new FakeEventTarget();
  windowTarget.MessageChannel = MessageChannel;
  windowTarget.setTimeout = setTimeout;
  windowTarget.clearTimeout = clearTimeout;
  windowTarget.location = { reload: vi.fn() };
  const navigatorTarget = { serviceWorker, onLine: true };
  const fetchTarget = vi.fn(async () => new Response(JSON.stringify({
    app: 'lanzo-pos', buildId: publishedBuild, version: '4.0.0',
    commit: publishedBuild.slice(0, 40), builtAt: publishedBuild.slice(41),
  }), { headers: { 'content-type': 'application/json' } }));
  return { controller, fetchTarget, navigatorTarget, registration, serviceWorker, windowTarget };
}

describe('worker identity and document verification', () => {
  afterEach(() => {
    resetAdminServiceWorkerUpdateMonitorForTests();
    resetAdminServiceWorkerForTests();
    vi.unstubAllGlobals();
  });

  async function check(harness, runningBuildId = CURRENT_BUILD) {
    await startAdminServiceWorker(harness);
    await refreshAdminServiceWorkerBuild({ runningBuildId });
    return requestAdminServiceWorkerUpdateCheck({
      ...harness, force: true, runningBuildId, timeoutMs: 7000,
    });
  }

  it('reports full installation success only when document, publication, and controller match', async () => {
    const harness = createWorkerIdentityHarness();
    const result = await check(harness);
    expect(result).toMatchObject({
      status: 'current', documentStatus: 'current', workerStatus: 'current',
      documentVerified: false, installationVerified: true,
    });
    expect(getAdminServiceWorkerState().controllerId).toBe(CURRENT_BUILD);
  });

  it.each(['no-response', 'invalid-response'])('keeps an uncertain controller out of current status and allows a later retry (%s)', async mode => {
    const harness = createWorkerIdentityHarness({
      response: mode === 'invalid-response' ? 'not-a-build-id' : null,
      respond: mode !== 'no-response',
    });
    const result = await check(harness);
    expect(result).toMatchObject({
      status: 'unverified', documentStatus: 'current', workerStatus: 'unidentified',
      documentVerified: false, installationVerified: false,
    });
    expect(result.status).not.toBe('available');
    harness.controller.postMessage.mockImplementation((message, ports) => {
      if (message.type === 'ADMIN_BUILD_INFO') ports[0].postMessage({ buildId: CURRENT_BUILD });
    });
    await expect(requestAdminServiceWorkerUpdateCheck({
      ...harness, force: true, runningBuildId: CURRENT_BUILD,
    })).resolves.toMatchObject({ status: 'current', workerStatus: 'current', installationVerified: true });
  });

  it('distinguishes a verified different controller while retaining the deferred update state', async () => {
    const differentBuild = 'b'.repeat(40) + ':2026-12-29T05:00:00.000Z';
    const harness = createWorkerIdentityHarness({ response: differentBuild });
    const result = await check(harness);
    expect(result).toMatchObject({ workerStatus: 'different', installationVerified: false });
    expect(['pending', 'controller-different']).toContain(result.status);
  });

  it('confirms document B while preserving published C as the next available update', async () => {
    const buildB = 'b'.repeat(40) + ':2026-12-29T05:00:00.000Z';
    const buildC = 'c'.repeat(40) + ':2026-12-29T06:00:00.000Z';
    const harness = createWorkerIdentityHarness({ response: buildB, publishedBuild: buildC });
    const sessionStorage = { getItem: () => buildB, removeItem: vi.fn() };
    vi.stubGlobal('window', { sessionStorage, lanzoVerifiedBuild: buildB });
    const result = await check(harness, buildB);
    expect(result).toMatchObject({
      status: 'available', publishedBuild: { buildId: buildC },
      documentStatus: 'outdated', workerStatus: 'current',
      documentVerified: true, installationVerified: true,
    });
    expect(getAdminServiceWorkerState()).toMatchObject({
      controllerId: buildB, publishedBuild: { buildId: buildC }, updateId: buildC,
    });
    expect(sessionStorage.removeItem).toHaveBeenCalledWith('lanzo:update-target');
  });

  it('distinguishes a first activation and a waiting worker from an updated installation', async () => {
    const firstInstall = createWorkerIdentityHarness({ active: true });
    firstInstall.serviceWorker.controller = null;
    await startAdminServiceWorker(firstInstall);
    await expect(requestAdminServiceWorkerUpdateCheck({
      ...firstInstall, force: true, runningBuildId: CURRENT_BUILD,
    })).resolves.toMatchObject({ status: 'activation-pending', workerStatus: 'activation-pending', installationVerified: false });

    resetAdminServiceWorkerUpdateMonitorForTests();
    resetAdminServiceWorkerForTests();
    const waiting = createWorkerIdentityHarness({ response: 'c'.repeat(40) + ':2026-12-29T06:00:00.000Z', waiting: true });
    await expect(check(waiting)).resolves.toMatchObject({ status: 'waiting', workerStatus: 'waiting', installationVerified: false });
  });

  it('clears document and completion receipts while a new check is uncertain', async () => {
    const sessionStorage = { getItem: () => 'old-build', removeItem: vi.fn() };
    vi.stubGlobal('window', { sessionStorage, lanzoVerifiedBuild: 'old-build' });
    const harness = createWorkerIdentityHarness({ response: null, respond: false });
    const result = await check(harness);
    expect(result).toMatchObject({ status: 'unverified', documentVerified: false, installationVerified: false });
    expect(getAdminUpdateCheckState()).toMatchObject({
      status: 'unverified', documentVerified: false, installationVerified: false,
      documentStatus: 'current', workerStatus: 'unidentified',
    });
    expect(sessionStorage.removeItem).not.toHaveBeenCalled();
  });
});

it.each([false,true])('requires a receipt from the usable document (verified=%s)', async verified => {
  const sessionStorage = { getItem: () => 'published', removeItem: vi.fn() };
  vi.stubGlobal('window', { sessionStorage, lanzoVerifiedBuild: verified ? 'published' : null });
  try {
    await expect(requestAdminServiceWorkerUpdateCheck({
      ...createHarness(), runningBuildId:'published', now:()=>Date.now()
    })).resolves.toMatchObject({
      status:'uncontrolled', documentStatus:'current', workerStatus:'uncontrolled',
      documentVerified:verified, installationVerified:false,
    });
    expect(sessionStorage.removeItem).toHaveBeenCalledTimes(Number(verified));
  } finally {
    vi.unstubAllGlobals();
    resetAdminServiceWorkerUpdateMonitorForTests();
  }
});

it('confirms document B while keeping the newer publication available', async () => {
  const sessionStorage = { getItem: () => 'B', removeItem: vi.fn() };
  vi.stubGlobal('window', { sessionStorage, lanzoVerifiedBuild: 'B' });
  try {
    await expect(requestAdminServiceWorkerUpdateCheck({
      ...createHarness(), runningBuildId:'B', now:()=>Date.now()
    })).resolves.toMatchObject({
      status:'uncontrolled', documentStatus:'outdated', workerStatus:'uncontrolled',
      documentVerified:true, installationVerified:false, publishedBuild:{buildId:'published'},
    });
    expect(sessionStorage.removeItem).toHaveBeenCalledWith('lanzo:update-target');
  } finally {
    vi.unstubAllGlobals();
    resetAdminServiceWorkerUpdateMonitorForTests();
  }
});
