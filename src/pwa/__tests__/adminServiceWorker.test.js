// @vitest-environment node
import { requestAdminServiceWorkerUpdateCheck, resetAdminServiceWorkerUpdateMonitorForTests } from '../adminServiceWorkerUpdateMonitor';
import { refreshAdminServiceWorkerBuild } from '../adminServiceWorker';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageChannel } from 'node:worker_threads';
import { APP_BUILD_ID } from '../../config/appVersion';
import {
  activateAdminServiceWorkerUpdate,
  getAdminServiceWorkerState,
  reloadAdminWebUpdate,
  resetAdminServiceWorkerForTests,
  setAdminServiceWorkerReloadGuard,
  setAdminPublishedBuild,
  startAdminServiceWorker,
  subscribeAdminServiceWorker,
} from '../adminServiceWorker';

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

const BUILD_B = 'b'.repeat(40) + ':2026-12-29T06:00:00.000Z';
const BUILD_C = 'c'.repeat(40) + ':2026-12-29T07:00:00.000Z';
function makeWorker(buildId = BUILD_B, state = 'installed') {
  return {
    state,
    postMessage: vi.fn((message, ports) => {
      if (message.type === 'ADMIN_BUILD_INFO') ports?.[0]?.postMessage({ buildId });
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
}

function createHarness({ controlled = false } = {}) {
  const serviceWorker = new FakeEventTarget();
  serviceWorker.controller = controlled ? { scriptURL: '/sw-old.js' } : null;
  const registration = new FakeEventTarget();
  registration.active = { scriptURL: '/sw.js' };
  registration.installing = null;
  registration.waiting = null;
  registration.update = vi.fn().mockResolvedValue(undefined);
  serviceWorker.register = vi.fn().mockResolvedValue(registration);

  const windowTarget = {
    location: { reload: vi.fn() },
    setInterval: vi.fn(() => 1),
    clearInterval: vi.fn(),
    setTimeout: vi.fn(() => 2),
    clearTimeout: vi.fn(),
    MessageChannel,
  };

  return {
    navigatorTarget: { serviceWorker, onLine: true },
    registration,
    serviceWorker,
    windowTarget,
  };
}

afterEach(() => {
  resetAdminServiceWorkerForTests();
  resetAdminServiceWorkerUpdateMonitorForTests();
  vi.unstubAllGlobals();
});

describe('administrative Service Worker coordinator', () => {
  afterEach(() => resetAdminServiceWorkerForTests());

  it('registers /sw.js once with scope / and updateViaCache disabled', async () => {
    const harness = createHarness();

    const first = startAdminServiceWorker(harness);
    const second = startAdminServiceWorker(harness);
    await Promise.all([first, second]);

    expect(harness.serviceWorker.register).toHaveBeenCalledOnce();
    expect(harness.serviceWorker.register).toHaveBeenCalledWith('/sw.js', {
      scope: '/',
      updateViaCache: 'none',
    });
    expect(getAdminServiceWorkerState()).toMatchObject({ registered: true, active: true, error: false });
  });

  it('publishes a waiting update without activating it', async () => {
    const harness = createHarness({ controlled: true });
    const listener = vi.fn();
    subscribeAdminServiceWorker(listener);
    await startAdminServiceWorker(harness);
    const installing = new FakeEventTarget();
    installing.state = 'installing';
    installing.postMessage = vi.fn();
    harness.registration.installing = installing;
    harness.registration.waiting = installing;

    harness.registration.dispatch('updatefound');
    installing.state = 'installed';
    installing.dispatch('statechange');

    expect(getAdminServiceWorkerState().waiting).toBe(true);
    expect(installing.postMessage).not.toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(listener).toHaveBeenCalled();
  });

  it('checks persistence again after activation and fences a writer starting during verification', async () => {
    const harness = createHarness({ controlled: true });
    const waiting = makeWorker();
    harness.registration.waiting = waiting;
    await startAdminServiceWorker(harness);
    let writing = false;
    const verify = vi.fn(async () => true)
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => { writing = true; return true; })
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('storage unavailable'));
    setAdminServiceWorkerReloadGuard(() => !writing, verify);
    const blocked = { code: 'ADMIN_UPDATE_OPERATION_ACTIVE' };
    await expect(activateAdminServiceWorkerUpdate(BUILD_B)).rejects.toMatchObject(blocked);
    expect(getAdminServiceWorkerState().reloadDeferred).toBe(false);
    await expect(activateAdminServiceWorkerUpdate(BUILD_B)).rejects.toMatchObject(blocked);
    expect(waiting.postMessage).not.toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    writing = false;
    const activation = activateAdminServiceWorkerUpdate(BUILD_B);
    await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }));
    harness.serviceWorker.controller = waiting;
    harness.serviceWorker.dispatch('controllerchange');
    await expect(activation).rejects.toMatchObject({ code: 'ADMIN_UPDATE_OPERATION_ACTIVE' });
    expect(harness.windowTarget.location.reload).not.toHaveBeenCalled();
    expect(getAdminServiceWorkerState().reloadDeferred).toBe(true);
  });

  it('sends SKIP_WAITING once and reloads at most once after controllerchange', async () => {
    const harness = createHarness({ controlled: true });
    setAdminServiceWorkerReloadGuard(() => true);
    const waiting = makeWorker();
    harness.registration.waiting = waiting;
    await startAdminServiceWorker(harness);

    const activation = activateAdminServiceWorkerUpdate(BUILD_B);
    const sameActivation = activateAdminServiceWorkerUpdate(BUILD_B);
    expect(activation).toBe(sameActivation);
    await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }));
    expect(waiting.postMessage.mock.calls.filter(([message]) => message.type === 'SKIP_WAITING')).toHaveLength(1);

    harness.serviceWorker.controller = waiting;
    harness.registration.waiting = null;
    harness.registration.active = harness.serviceWorker.controller;
    harness.serviceWorker.dispatch('controllerchange');
    harness.serviceWorker.dispatch('controllerchange');

    await expect(activation).resolves.toBe(true);
    expect(harness.windowTarget.location.reload).toHaveBeenCalledOnce();
    expect(getAdminServiceWorkerState().waiting).toBe(false);
  });

  it('defers a controllerchange from another tab until this tab is safe to reload', async () => {
    const harness = createHarness({ controlled: true });
    const waiting = makeWorker();
    harness.registration.waiting = waiting;
    await startAdminServiceWorker(harness);
    await refreshAdminServiceWorkerBuild();

    const nextController = makeWorker(BUILD_B, 'activated');
    waiting.state = 'activated';
    harness.registration.waiting = null;
    harness.registration.active = nextController;
    harness.serviceWorker.controller = nextController;
    setAdminServiceWorkerReloadGuard(() => false);
    harness.serviceWorker.dispatch('controllerchange');
    await expect(refreshAdminServiceWorkerBuild()).resolves.toBe(BUILD_B);

    expect(getAdminServiceWorkerState()).toMatchObject({
      waiting: false,
      active: true,
      error: false,
      reloadDeferred: true,
    });
    expect(harness.windowTarget.location.reload).not.toHaveBeenCalled();
    expect(waiting.postMessage).not.toHaveBeenCalledWith({ type: 'SKIP_WAITING' });

    setAdminServiceWorkerReloadGuard(() => true);
    await expect(activateAdminServiceWorkerUpdate(BUILD_B)).resolves.toBe(true);
    expect(harness.windowTarget.location.reload).toHaveBeenCalledOnce();
    expect(getAdminServiceWorkerState().reloadDeferred).toBe(false);
  });

  it('clears an unknown deferred transition when the controller is verified as this document build', async () => {
    const harness = createHarness({ controlled: true });
    const controller = {
      state: 'activated',
      postMessage: vi.fn((message, ports) => {
        if (message.type === 'ADMIN_BUILD_INFO') ports[0].postMessage({ buildId: APP_BUILD_ID });
      }),
    };
    harness.windowTarget.MessageChannel = MessageChannel;
    await startAdminServiceWorker(harness);
    harness.navigatorTarget.serviceWorker.controller = controller;
    harness.registration.active = controller;
    harness.serviceWorker.dispatch('controllerchange');
    expect(getAdminServiceWorkerState().reloadDeferred).toBe(true);

    await expect(refreshAdminServiceWorkerBuild()).resolves.toBe(APP_BUILD_ID);
    expect(getAdminServiceWorkerState()).toMatchObject({
      reloadDeferred: false, controllerId: APP_BUILD_ID, updateId: null,
    });
  });

  it('recovers a stale banner whose referenced worker already activated', async () => {
    const harness = createHarness({ controlled: true });
    setAdminServiceWorkerReloadGuard(() => true);
    const waiting = makeWorker();
    harness.registration.waiting = waiting;
    await startAdminServiceWorker(harness);
    await refreshAdminServiceWorkerBuild();

    waiting.state = 'activated';
    harness.registration.waiting = null;
    harness.registration.active = waiting;
    await expect(activateAdminServiceWorkerUpdate(BUILD_B)).rejects.toThrow(/No hay una versión identificada en espera/);
    expect(harness.windowTarget.location.reload).not.toHaveBeenCalled();
    harness.serviceWorker.controller = waiting;
    harness.serviceWorker.dispatch('controllerchange');
    await expect(activateAdminServiceWorkerUpdate(BUILD_B)).resolves.toBe(true);
    expect(waiting.postMessage).not.toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(harness.windowTarget.location.reload).toHaveBeenCalledOnce();
    expect(getAdminServiceWorkerState().waiting).toBe(false);
  });

  it('does not reload for the first controller assigned on a fresh installation', async () => {
    const harness = createHarness();
    await startAdminServiceWorker(harness);

    harness.serviceWorker.controller = { scriptURL: '/sw-first.js' };
    harness.registration.active = harness.serviceWorker.controller;
    harness.serviceWorker.dispatch('controllerchange');

    expect(harness.windowTarget.location.reload).not.toHaveBeenCalled();
  });

  it('rejects activation when no worker is waiting', async () => {
    const harness = createHarness();
    setAdminServiceWorkerReloadGuard(() => true);
    await startAdminServiceWorker(harness);

    await expect(activateAdminServiceWorkerUpdate(BUILD_B)).rejects.toThrow('No hay una versión identificada en espera.');
  });

  it('does not activate an update while an actor operation or checkout is active', async () => {
    const harness = createHarness({ controlled: true });
    const waiting = makeWorker();
    harness.registration.waiting = waiting;
    setAdminServiceWorkerReloadGuard(() => false);
    await startAdminServiceWorker(harness);

    await expect(activateAdminServiceWorkerUpdate(BUILD_B)).rejects.toMatchObject({
      code: 'ADMIN_UPDATE_OPERATION_ACTIVE',
    });
    expect(waiting.postMessage).not.toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(harness.windowTarget.location.reload).not.toHaveBeenCalled();
  });

  it('records a sanitized registration failure state', async () => {
    const harness = createHarness();
    harness.serviceWorker.register.mockRejectedValue(new Error('synthetic secret detail'));

    await expect(startAdminServiceWorker(harness)).resolves.toBeNull();
    expect(getAdminServiceWorkerState()).toMatchObject({ registered: false, error: true });
  });
});

it('never reloads an idle tab merely because another tab activated a worker', async () => {
  const harness = createHarness({ controlled: true });
  setAdminServiceWorkerReloadGuard(() => true);
  await startAdminServiceWorker(harness);
  harness.serviceWorker.controller = { scriptURL: '/sw-new.js' };
  harness.serviceWorker.dispatch('controllerchange');
  expect(harness.windowTarget.location.reload).not.toHaveBeenCalled();
  expect(getAdminServiceWorkerState().reloadDeferred).toBe(true);
  resetAdminServiceWorkerForTests();
});

it('permits retry after the worker refuses activation because other windows are open', async () => {
  const harness = createHarness({ controlled: true });
  const waiting = makeWorker();
  harness.registration.waiting = waiting;
  setAdminServiceWorkerReloadGuard(() => true);
  await startAdminServiceWorker(harness);
  const activation = activateAdminServiceWorkerUpdate(BUILD_B);
  await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }));
  harness.serviceWorker.listeners.get('message')[0]({ data: { type: 'ADMIN_UPDATE_BLOCKED' } });
  await expect(activation).rejects.toMatchObject({ code: 'ADMIN_UPDATE_OTHER_WINDOWS' });
  expect(getAdminServiceWorkerState().waiting).toBe(true);
  const retry = activateAdminServiceWorkerUpdate(BUILD_B);
  await vi.waitFor(() => expect(waiting.postMessage.mock.calls.filter(([message]) => message.type === 'SKIP_WAITING')).toHaveLength(2));
  expect(waiting.postMessage.mock.calls.filter(([message]) => message.type === 'SKIP_WAITING')).toHaveLength(2);
  harness.serviceWorker.controller = waiting;
  harness.serviceWorker.dispatch('controllerchange');
  await expect(retry).resolves.toBe(true);
  resetAdminServiceWorkerForTests();
});

it.each(['timeout','unrelated controller'])('does not authorize reload on %s', async mode => {
  const harness = createHarness({ controlled: true });
  const waiting = makeWorker();
  harness.registration.waiting = waiting;
  setAdminServiceWorkerReloadGuard(() => true);
  try {
    await startAdminServiceWorker(harness);
    const activation = activateAdminServiceWorkerUpdate(BUILD_B);
    await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }));
    harness.serviceWorker.controller = { scriptURL: '/sw.js' };
    if (mode === 'timeout') {
      waiting.state = 'activated';
      harness.windowTarget.setTimeout.mock.calls.at(-1)[0]();
    } else {
      harness.serviceWorker.dispatch('controllerchange');
    }
    await expect(activation).rejects.toThrow();
    harness.serviceWorker.controller = waiting;
    harness.serviceWorker.dispatch('controllerchange');
    expect(harness.windowTarget.location.reload).not.toHaveBeenCalled();
  } finally {
    resetAdminServiceWorkerForTests();
  }
});

describe('worker and publication identity', () => {
  const B = 'a'.repeat(40)+':2026-12-29T05:00:00.000Z';
  const C = B.replace('05:', '06:');
  async function setup() {
    const harness = createHarness({ controlled:true });
    const { registration, windowTarget, serviceWorker } = harness;
    const events = [];
    windowTarget.lanzoBoot = (...args) => events.push(args);
    windowTarget.sessionStorage = {setItem:vi.fn(), removeItem:vi.fn()};
    windowTarget.MessageChannel = MessageChannel;
    vi.stubGlobal('window', windowTarget);
    const waiting = makeWorker(B, 'installed');
    registration.waiting = waiting;
    await startAdminServiceWorker(harness);
    await refreshAdminServiceWorkerBuild();
    const publishC = () => requestAdminServiceWorkerUpdateCheck({
      ...harness, force:true, runningBuildId:'A',
      fetchTarget: async () => Response.json({app:'lanzo-pos',buildId:C,commit:'a'.repeat(40),builtAt:C.slice(41),version:'4.0.0'})
    });
    const activate = () => {
      registration.waiting = null;
      serviceWorker.controller = registration.active = waiting;
      waiting.state = 'activated';
      serviceWorker.dispatch('controllerchange');
    };
    return {...harness,events,publishC,activate,waiting};
  }
  it.each([true,false])('keeps B across publication C and reload (defer=%s)', async defer => {
    const h = await setup();
    let safe = true;
    setAdminServiceWorkerReloadGuard(()=>safe);
    const result = activateAdminServiceWorkerUpdate(B);
    await vi.waitFor(() => expect(h.waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }));
    await h.publishC();
    safe = !defer;
    h.activate();
    expect(await result).toBe(!defer);
    if (defer) {
      safe=true;
      await h.publishC();
      await activateAdminServiceWorkerUpdate(B);
    }
    expect(h.events).toEqual([['requested',B],['activated',B],['reload',B]]);
    expect(h.windowTarget.sessionStorage.setItem).toHaveBeenCalledWith('lanzo:update-target',B);
    expect(getAdminServiceWorkerState().publishedBuild.buildId).toBe(C);
    expect(h.windowTarget.location.reload).toHaveBeenCalledOnce();
  });
  it('retries deferred B by identity without activating a newer waiting C', async () => {
    const h = await setup();
    let safe = true;
    setAdminServiceWorkerReloadGuard(() => safe);
    const transition = activateAdminServiceWorkerUpdate(B);
    await vi.waitFor(() => expect(h.waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }));
    safe = false;
    h.activate();
    await expect(transition).resolves.toBe(false);

    const workerC = makeWorker(C, 'installed');
    h.registration.waiting = workerC;
    await expect(refreshAdminServiceWorkerBuild()).resolves.toBe(C);
    expect(getAdminServiceWorkerState()).toMatchObject({ waitingId: C, controllerId: B, updateId: B, reloadDeferred: true });

    safe = true;
    await expect(activateAdminServiceWorkerUpdate(B)).resolves.toBe(true);
    expect(workerC.postMessage).not.toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(h.events).toEqual([['requested', B], ['activated', B], ['reload', B]]);
    expect(h.windowTarget.sessionStorage.setItem).toHaveBeenCalledWith('lanzo:update-target', B);
    expect(getAdminServiceWorkerState()).toMatchObject({ waitingId: C, updateId: C, reloadDeferred: false });
  });
  it('deduplicates persistence checks and rechecks the controller after activation', async () => {
    const h = await setup();
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const verify = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    setAdminServiceWorkerReloadGuard(() => true, verify);
    const pending = activateAdminServiceWorkerUpdate(B);
    expect(activateAdminServiceWorkerUpdate(B)).toBe(pending);
    await h.publishC();
    first.resolve(true);
    await vi.waitFor(() => expect(h.events).toEqual([['requested', B]]));
    h.activate();
    h.serviceWorker.controller = { state: 'activated' };
    h.serviceWorker.dispatch('controllerchange');
    second.resolve(true);
    await expect(pending).rejects.toThrow(/Cambió el controlador|identidad/i);
    expect(h.events).toEqual([['requested', B], ['activated', B]]);
    expect(h.windowTarget.location.reload).not.toHaveBeenCalled();
    expect(h.windowTarget.sessionStorage.setItem).not.toHaveBeenCalled();
  });
  it('clears a timed out attempt and permits explicit retry', async () => {
    const h = await setup();
    setAdminServiceWorkerReloadGuard(() => true);
    const pending = activateAdminServiceWorkerUpdate(B);
    await vi.waitFor(() => expect(h.waiting.postMessage).toHaveBeenCalledWith({type:'SKIP_WAITING'}));
    h.windowTarget.setTimeout.mock.calls.at(-1)[0]();
    await expect(pending).rejects.toThrow(/tiempo/);
    const retry = activateAdminServiceWorkerUpdate(B);
    h.activate();
    await expect(retry).rejects.toThrow(/cambiaron|cambió/i);
    await activateAdminServiceWorkerUpdate(B);
    expect(h.windowTarget.location.reload).toHaveBeenCalledOnce();
  });
  it('never labels an unidentified waiting worker with publication C', async () => {
    const h = await setup();
    h.registration.waiting = {state:'installed', postMessage:vi.fn((_,ports)=>ports?.[0].postMessage({buildId:'unknown'}))};
    await h.publishC();
    expect(getAdminServiceWorkerState().updateId).toBeNull();
    setAdminServiceWorkerReloadGuard(() => true);
    const pending = activateAdminServiceWorkerUpdate(B);
    await expect(pending).rejects.toThrow(/identidad/i);
    expect(h.registration.waiting.postMessage).not.toHaveBeenCalledWith({type:'SKIP_WAITING'});
    expect(h.events).toEqual([]);
  });
  it('blocks a known replacement worker when the rendered update target is stale', async () => {
    const h = await setup();
    const workerC = makeWorker(C, 'installed');
    h.registration.waiting = workerC;
    setAdminServiceWorkerReloadGuard(() => true);
    await expect(activateAdminServiceWorkerUpdate(B)).rejects.toThrow(/cambió|identidad/i);
    expect(workerC.postMessage).not.toHaveBeenCalledWith({type:'SKIP_WAITING'});
    expect(h.waiting.postMessage).not.toHaveBeenCalledWith({type:'SKIP_WAITING'});
    expect(h.events).toEqual([]);
  });
  it('blocks worker substitution while financial persistence verification is pending', async () => {
    const h = await setup();
    const verification = Promise.withResolvers();
    const verify = vi.fn(() => verification.promise);
    setAdminServiceWorkerReloadGuard(() => true, verify);
    const pending = activateAdminServiceWorkerUpdate(B);
    await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
    const workerC = makeWorker(C, 'installed');
    h.registration.waiting = workerC;
    verification.resolve(true);
    await expect(pending).rejects.toThrow(/cambiaron|cambió/i);
    expect(h.waiting.postMessage).not.toHaveBeenCalledWith({type:'SKIP_WAITING'});
    expect(workerC.postMessage).not.toHaveBeenCalledWith({type:'SKIP_WAITING'});
    expect(h.windowTarget.location.reload).not.toHaveBeenCalled();
  });
  it('ignores a late answer from a replaced worker', async()=>{
    const h=await setup();
    let port;
    h.waiting.postMessage=(_,ports)=>{port=ports[0]};
    const stale=refreshAdminServiceWorkerBuild();
    h.registration.waiting={postMessage:(_,ports)=>ports[0].postMessage({buildId:C})};
    await refreshAdminServiceWorkerBuild();
    port.postMessage({buildId:B});
    await stale;
    expect(getAdminServiceWorkerState().updateId).toBe(C);
  });
});

it('does not use controller A to authorize waiting worker B when B cannot identify itself', async () => {
  const harness = createHarness({ controlled: true });
  const controllerA = makeWorker(APP_BUILD_ID, 'activated');
  harness.serviceWorker.controller = controllerA;
  harness.registration.active = controllerA;
  await startAdminServiceWorker(harness);
  await refreshAdminServiceWorkerBuild();
  expect(getAdminServiceWorkerState().controllerId).toBe(APP_BUILD_ID);
  harness.windowTarget.MessageChannel = null;

  const waitingB = { state: 'installed', postMessage: vi.fn() };
  harness.registration.waiting = waitingB;
  const published = APP_BUILD_ID;
  const result = await requestAdminServiceWorkerUpdateCheck({
    navigatorTarget: harness.navigatorTarget,
    fetchTarget: async () => Response.json({
      app: 'lanzo-pos', buildId: published, commit: published.slice(0, 40),
      version: '4.0.0', builtAt: published.slice(41),
    }),
    runningBuildId: APP_BUILD_ID,
    force: true,
  });
  expect(result).toMatchObject({
    status: 'waiting-unverified', workerStatus: 'waiting-unidentified',
    workerIdentityVerified: false, waitingBuildId: null, controllerBuildId: APP_BUILD_ID,
  });
  await expect(activateAdminServiceWorkerUpdate(null)).rejects.toThrow(/sin identidad verificada/i);
  await expect(activateAdminServiceWorkerUpdate(BUILD_B)).rejects.toThrow(/identidad de esta versión/i);
  expect(waitingB.postMessage).not.toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  expect(harness.windowTarget.location.reload).not.toHaveBeenCalled();
});

it('uses waiting B identity when controller A is unknown', async () => {
  const harness = createHarness();
  const controllerA = {
    state: 'activated',
    postMessage: vi.fn((_, ports) => ports?.[0]?.postMessage({ buildId: 'invalid-A' })),
  };
  harness.serviceWorker.controller = controllerA;
  harness.registration.active = controllerA;
  await startAdminServiceWorker(harness);
  // Complete the controller lookup started during registration before a
  // different waiting worker appears. The lookup token must not make this
  // test depend on response ordering between A and B.
  await refreshAdminServiceWorkerBuild();
  const waitingB = makeWorker(BUILD_B);
  harness.registration.waiting = waitingB;
  await expect(refreshAdminServiceWorkerBuild()).resolves.toBe(BUILD_B);
  const result = await requestAdminServiceWorkerUpdateCheck({
    navigatorTarget: harness.navigatorTarget,
    fetchTarget: async () => Response.json({
      app: 'lanzo-pos', buildId: BUILD_B, commit: BUILD_B.slice(0, 40),
      version: '4.0.0', builtAt: BUILD_B.slice(41),
    }),
    runningBuildId: APP_BUILD_ID,
    force: true,
  });
  expect(result).toMatchObject({
    status: 'waiting', workerStatus: 'waiting', waitingBuildId: BUILD_B,
    workerIdentityVerified: true,
  });
  expect(getAdminServiceWorkerState()).toMatchObject({ controllerId: null, waitingId: BUILD_B });
});

it('does not reload a document after the publication changes during persistence verification', async () => {
  const harness = createHarness();
  await startAdminServiceWorker(harness);
  const verification = Promise.withResolvers();
  setAdminServiceWorkerReloadGuard(() => true, () => verification.promise);
  setAdminPublishedBuild({ buildId: BUILD_B }, APP_BUILD_ID);

  const pending = reloadAdminWebUpdate(BUILD_B);
  setAdminPublishedBuild({ buildId: BUILD_C }, APP_BUILD_ID);
  verification.resolve(true);

  await expect(pending).rejects.toThrow(/publicación cambió durante la comprobación/i);
  expect(harness.windowTarget.location.reload).not.toHaveBeenCalled();
  expect(getAdminServiceWorkerState().reloadDeferred).toBe(false);
});
