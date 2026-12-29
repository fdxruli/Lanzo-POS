import { APP_BUILD_ID } from '../config/appVersion';
const ACTIVATION_TIMEOUT_MS = 20_000;

const listeners = new Set();

let registration = null;
let startPromise = null;
let waitingWorker = null;
let activationPromise = null;
let resolveActivation = null;
let rejectActivation = null;
let activationTimeout = null;
let activationWorker = null;
let intent = null;
let transitionPromise = null;
let deferred = null;
let identities = new WeakMap();
let lookup = 0;
const identity = worker => identities.get(worker) || null;
const transitionFor = (worker, target = identity(worker)) => Object.freeze({
  worker,
  target,
  controller: navigatorRef?.serviceWorker?.controller || null,
});
let skipWaitingSent = false;
let currentController = null;
let activatedUpdateObserved = false;
let reloadGuard = null;
let verifyPersistence = null;
let navigatorRef = null;
let windowRef = null;

let state = {
  registered: false,
  installing: false,
  waiting: false,
  active: false,
  error: false,
  reloadDeferred: false,
  publishedBuild: null,
  updateId: null,
};

const publish = (patch) => {
  const waiting = registration?.waiting || (waitingWorker?.state === 'installed' ? waitingWorker : null);
  const controller = navigatorRef?.serviceWorker?.controller;
  const published = (patch.publishedBuild ?? state.publishedBuild)?.buildId;
  const runningBuildId = patch.runningBuildId || state.runningBuildId || APP_BUILD_ID;
  const controllerId = identity(controller);
  const available = published && published !== runningBuildId ? published : null;
  // A publication is never evidence about a particular ServiceWorker object.
  const transition = intent || (deferred?.worker === controller ? deferred : null);
  const updateId = transition ? transition.target : waiting ? identity(waiting)
    : controllerId && controllerId !== runningBuildId ? controllerId : available;
  state = { ...state, ...patch, waitingId: identity(waiting), controllerId, updateId };
  listeners.forEach((listener) => listener({ ...state }));
};

export const getAdminServiceWorkerState = () => ({ ...state });

// A differing deployment remains pending until this document actually runs it.
export function setAdminPublishedBuild(build, runningBuildId = APP_BUILD_ID) {
  publish({ publishedBuild: build, runningBuildId });
}

export function reloadAdminWebUpdate(expectedBuildId) {
  const target = state.publishedBuild?.buildId || null;
  if (!target || target !== expectedBuildId) {
    return Promise.reject(new Error('La publicación cambió o su identidad no está verificada. Vuelve a comprobarla.'));
  }
  const reload = () => {
    if (state.publishedBuild?.buildId !== target) {
      return Promise.reject(new Error('La publicación cambió durante la comprobación. Vuelve a comprobar antes de recargar.'));
    }
    return reloadWebNow(target);
  };
  return verifyPersistence ? verifiedTransition(reload) : reload();
}

function reloadWebNow(target) {
  if (navigatorRef?.serviceWorker?.controller) {
    return Promise.reject(new Error('Actualización pendiente de completar. Vuelve a buscar actualizaciones.'));
  }
  if (navigatorRef?.onLine === false) {
    return Promise.reject(new Error('Conéctate a Internet para descargar la actualización.'));
  }
  if (!canReloadNow()) {
    return Promise.reject(new Error(getReloadBlockReason()));
  }
  return Promise.resolve(reloadNow(target));
}

export function refreshAdminServiceWorkerBuild({ runningBuildId = APP_BUILD_ID } = {}) {
  const sequence = ++lookup;
  const waiting = registration?.waiting;
  const worker = waiting || navigatorRef?.serviceWorker?.controller;
  if (!worker || !windowRef?.MessageChannel) return Promise.resolve(null);
  return new Promise(resolve => {
    const channel = new windowRef.MessageChannel();
    let settled = false;
    const finish = buildId => {
      if (settled) return;
      settled = true;
      windowRef.clearTimeout(timer);
      channel.port1.close();
      channel.port2.close();
      if (sequence !== lookup || worker.state === 'redundant' ||
          (waiting ? registration?.waiting !== worker :
            registration?.waiting || navigatorRef?.serviceWorker?.controller !== worker)) return resolve(null);
      if (typeof buildId !== 'string' || !/^[a-f0-9]{40}:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(buildId)) {
        identities.delete(worker);
        publish({});
        return resolve(null);
      }
      if (identity(worker) && identity(worker) !== buildId) {
        identities.delete(worker);
        publish({});
        return resolve(null);
      }
      identities.set(worker, buildId);
      if (!waiting && buildId !== runningBuildId) {
        if (deferred?.worker !== worker || !deferred.target) deferred = transitionFor(worker);
        publish({ reloadDeferred: true });
      } else if (!waiting && deferred?.worker === worker &&
          (deferred.target === buildId || (!deferred.target && buildId === runningBuildId))) {
        deferred = null;
        publish({ reloadDeferred: false });
      } else publish({});
      resolve(buildId);
    };
    const timer = windowRef.setTimeout(() => finish(null), 1500);
    channel.port1.onmessage = event => finish(event.data?.buildId || null);
    try { worker.postMessage({ type: 'ADMIN_BUILD_INFO' }, [channel.port2]); }
    catch { finish(null); }
  });
}

function handleWorkerMessage(event) {
  if ((event.source && event.source !== activationWorker) || event.data?.type !== 'ADMIN_UPDATE_BLOCKED' || !activationPromise) return;
  rejectCurrentActivation(Object.assign(new Error(
    'Cierra las otras pestañas o ventanas de LANZO POS para actualizar. Puedes seguir trabajando.'
  ), { code: 'ADMIN_UPDATE_OTHER_WINDOWS' }));
}

export function subscribeAdminServiceWorker(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setAdminServiceWorkerReloadGuard(guard, verify = null) {
  verifyPersistence = verify;
  reloadGuard = typeof guard === 'function' ? guard : null;
}

const getReloadBlockReason = () => {
  try {
    const result = reloadGuard?.();
    return result === true ? null : typeof result === 'string' ? result : 'Termina la operación en curso antes de actualizar.';
  } catch {
    return 'No pudimos comprobar si es seguro actualizar. Inténtalo de nuevo.';
  }
};
const canReloadNow = () => getReloadBlockReason() === null;

function checkActivationWorker() {
  if (activationWorker?.state === 'redundant') {
    rejectCurrentActivation(new Error('La versión en espera dejó de estar disponible.'));
  }
}

function clearActivationTimer() {
  activationWorker?.removeEventListener?.('statechange', checkActivationWorker);
  if (activationTimeout === null || activationTimeout === undefined || !windowRef) return;
  windowRef.clearTimeout(activationTimeout);
  activationTimeout = null;
}

function resolveCurrentActivation(reloaded) {
  const resolve = resolveActivation;
  clearActivationTimer();
  activationPromise = null;
  activationWorker = null;
  resolveActivation = null;
  rejectActivation = null;
  resolve?.(reloaded);
}

function rejectCurrentActivation(error) {
  const reject = rejectActivation;
  clearActivationTimer();
  activationPromise = null;
  activationWorker = null;
  resolveActivation = null;
  rejectActivation = null;
  skipWaitingSent = false;
  reject?.(error);
}

// Keep the synchronous guard as the last check after every async read.
async function verifiedTransition(transition, { deferReloadOnFailure = false } = {}) {
  const verify = verifyPersistence;
  let timer;
  try {
    const verified = await Promise.race([verify(), new Promise(resolve => {
      timer = setTimeout(() => resolve(false), ACTIVATION_TIMEOUT_MS);
    })]);
    if (verified !== true || verify !== verifyPersistence) throw new Error();
  } catch {
    if (deferReloadOnFailure) publish({ reloadDeferred: true });
    const reason = getReloadBlockReason()
      || 'No se pudo verificar el estado de los cobros. Conserva los pedidos protegidos e intenta actualizar más tarde.';
    throw Object.assign(new Error(reason), { code: 'ADMIN_UPDATE_OPERATION_ACTIVE' });
  } finally {
    clearTimeout(timer);
  }
  return transition();
}

function requestSafeReload(ticket) {
  const reloadIfCurrent = async () => {
    await refreshAdminServiceWorkerBuild();
    if ((ticket !== intent && ticket !== deferred) || !ticket?.target
      || ticket.worker?.state === 'redundant' || ticket.worker !== navigatorRef?.serviceWorker?.controller
      || identity(ticket.worker) !== ticket.target) {
      throw new Error('El controlador cambió o no se pudo verificar. Comprueba la actualización de nuevo.');
    }
    return reloadNow(ticket.target);
  };
  return verifyPersistence
    ? verifiedTransition(reloadIfCurrent, { deferReloadOnFailure: true })
    : reloadIfCurrent();
}

function reloadNow(target) {
  if (!windowRef?.location?.reload || typeof target !== 'string' || !target) return false;
  if (!canReloadNow()) {
    publish({ reloadDeferred: true });
    return false;
  }
  try { windowRef.sessionStorage?.setItem('lanzo:update-target', target || ''); } catch { /* optional receipt */ }
  deferred = null;
  publish({ reloadDeferred: false });
  windowRef.lanzoBoot?.('reload', target);
  windowRef.location.reload();
  return true;
}

function workerHasActivated(worker) {
  return worker?.state === 'activated'
    || (Boolean(worker) && registration?.active === worker);
}

function watchInstallingWorker(worker) {
  if (!worker) return;
  skipWaitingSent = false;
  activatedUpdateObserved = false;
  publish({ installing: true });

  const handleStateChange = () => {
    if (['activated', 'redundant'].includes(worker.state)) worker.removeEventListener?.('statechange', handleStateChange);
    if (worker.state === 'installed') {
      const isUpdate = Boolean(navigatorRef.serviceWorker.controller)
        || Boolean(registration.active && registration.active !== worker);
      waitingWorker = isUpdate ? (registration.waiting || worker) : null;
      publish({
        installing: false,
        waiting: Boolean(waitingWorker),
        active: !isUpdate && Boolean(registration.active),
      });
      if (isUpdate) refreshAdminServiceWorkerBuild();
    } else if (worker.state === 'activated') {
      if (waitingWorker === worker) waitingWorker = null;
      publish({ installing: false, waiting: false, active: true, error: false });
    } else if (worker.state === 'redundant') {
      if (waitingWorker === worker) waitingWorker = null;
      if (activationWorker === worker) rejectCurrentActivation(new Error('La versión en espera dejó de estar disponible.'));
      publish({ installing: false, waiting: Boolean(registration?.waiting), error: true });
    }
  };

  worker.addEventListener('statechange', handleStateChange);
  handleStateChange();
}

function handleControllerChange() {
  const previousController = currentController;
  currentController = navigatorRef?.serviceWorker?.controller || null;
  const isUpdate = previousController !== currentController
    && (Boolean(previousController) || skipWaitingSent || Boolean(waitingWorker));

  if (isUpdate) {
    ++lookup;
    deferred = currentController ? (activationWorker === currentController ? intent : transitionFor(currentController)) : null;
  }
  waitingWorker = null;
  publish({
    installing: false,
    waiting: false,
    active: Boolean(currentController || registration?.active),
    reloadDeferred: isUpdate || state.reloadDeferred,
    error: false,
  });

  if (!isUpdate) return;

  if (activationPromise && (currentController !== activationWorker || !intent?.target
      || identity(currentController) !== intent.target)) {
    rejectCurrentActivation(new Error('Cambió el controlador o su identidad no coincide. Comprueba la versión antes de continuar.'));
    return;
  }
  if (activationPromise) windowRef.lanzoBoot?.('activated', intent.target);
  activatedUpdateObserved = true;
  // Only the tab whose user requested the update may reload automatically.
  if (activationPromise) {
    const ticket = intent;
    Promise.resolve(requestSafeReload(ticket)).then(
      resolveCurrentActivation,
      rejectCurrentActivation,
    );
  }
  else publish({ reloadDeferred: true });
}

export function startAdminServiceWorker({
  navigatorTarget = globalThis.navigator,
  windowTarget = globalThis.window,
} = {}) {
  if (startPromise) return startPromise;
  navigatorRef = navigatorTarget;
  windowRef = windowTarget;
  currentController = navigatorRef.serviceWorker?.controller || null;

  if (!navigatorRef.serviceWorker?.register) {
    publish({ error: true });
    startPromise = Promise.resolve(null);
    return startPromise;
  }

  navigatorRef.serviceWorker.addEventListener('controllerchange', handleControllerChange);
  navigatorRef.serviceWorker.addEventListener('message', handleWorkerMessage);

  startPromise = navigatorRef.serviceWorker.register('/sw.js', {
    scope: '/',
    updateViaCache: 'none',
  }).then((nextRegistration) => {
    registration = nextRegistration;
    waitingWorker = registration.waiting || null;
    publish({
      registered: true,
      waiting: Boolean(waitingWorker),
      active: Boolean(registration.active || currentController),
      error: false,
    });

    refreshAdminServiceWorkerBuild();
    registration.addEventListener('updatefound', () => watchInstallingWorker(registration.installing));
    watchInstallingWorker(registration.installing);

    return registration;
  }).catch(() => {
    publish({ error: true });
    startPromise = null;
    navigatorRef.serviceWorker.removeEventListener?.('controllerchange', handleControllerChange);
    navigatorRef.serviceWorker.removeEventListener?.('message', handleWorkerMessage);
    return null;
  });

  return startPromise;
}

export function activateAdminServiceWorkerUpdate(expectedBuildId) {
  if (typeof expectedBuildId !== 'string' || !/^[a-f0-9]{40}:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(expectedBuildId)) {
    return Promise.reject(new Error('No se puede activar una versión sin identidad verificada. Vuelve a comprobarla.'));
  }
  if (transitionPromise) {
    return intent?.target === expectedBuildId
      ? transitionPromise
      : Promise.reject(new Error('La versión disponible cambió. Vuelve a comprobarla.'));
  }
  const controller = navigatorRef?.serviceWorker?.controller || null;
  const waiting = registration?.waiting || null;
  const isDeferred = deferred?.worker === controller;
  const candidate = isDeferred ? controller : waiting;
  if (!candidate) return Promise.reject(new Error('No hay una versión identificada en espera. Vuelve a comprobarla.'));
  const ticket = isDeferred ? deferred : transitionFor(candidate, expectedBuildId);
  if (ticket.target !== expectedBuildId) {
    return Promise.reject(new Error('La versión disponible cambió. Vuelve a comprobarla.'));
  }
  intent = ticket;

  const validateTicket = async () => {
    const assertStillSelected = () => {
      if (intent !== ticket || ticket.target !== expectedBuildId || ticket.worker !== candidate
        || candidate.state === 'redundant') {
        throw new Error('La versión cambió o dejó de estar disponible. Vuelve a comprobarla.');
      }
      if (isDeferred) {
        if (deferred !== ticket || navigatorRef?.serviceWorker?.controller !== candidate) {
          throw new Error('El controlador cambió. Vuelve a comprobar la versión.');
        }
      } else if (registration?.waiting !== candidate
        || navigatorRef?.serviceWorker?.controller !== ticket.controller) {
        throw new Error('La versión en espera o el controlador cambiaron. Vuelve a comprobarla.');
      }
    };
    assertStillSelected();
    await refreshAdminServiceWorkerBuild();
    assertStillSelected();
    if (identity(candidate) !== expectedBuildId) {
      throw new Error('No se pudo confirmar la identidad de esta versión. Vuelve a comprobarla.');
    }
  };

  const run = async () => {
    await validateTicket();
    if (verifyPersistence) {
      return verifiedTransition(async () => {
        await validateTicket();
        return activateNow(ticket, isDeferred);
      });
    }
    return activateNow(ticket, isDeferred);
  };
  transitionPromise = run().finally(() => {
    if (intent !== ticket) return;
    intent = null;
    transitionPromise = null;
    publish({});
  });
  return transitionPromise;
}

function activateNow(ticket, isDeferred = false) {
  if (activationPromise) return activationPromise;
  const candidateWorker = ticket?.worker;
  if (!ticket?.target || ticket !== intent || identity(candidateWorker) !== ticket.target) {
    return Promise.reject(new Error('La identidad de la versión no está verificada. Vuelve a comprobarla.'));
  }
  if (isDeferred) {
    if (candidateWorker !== navigatorRef?.serviceWorker?.controller || deferred !== ticket) {
      return Promise.reject(new Error('El controlador cambió. Vuelve a comprobar la versión.'));
    }
    return Promise.resolve(requestSafeReload(ticket));
  }
  if (!canReloadNow()) {
    return Promise.reject(Object.assign(
      new Error(getReloadBlockReason()),
      { code: 'ADMIN_UPDATE_OPERATION_ACTIVE' }
    ));
  }

  const registeredWaitingWorker = registration?.waiting || null;
  if (registeredWaitingWorker) waitingWorker = registeredWaitingWorker;

  if (registeredWaitingWorker !== candidateWorker || candidateWorker.state !== 'installed'
    || navigatorRef?.serviceWorker?.controller !== ticket.controller
    || identity(candidateWorker) !== ticket.target || !canReloadNow()) {
    return Promise.reject(new Error('La versión en espera cambió o dejó de ser segura. Vuelve a comprobarla.'));
  }
  const controllerNow = navigatorRef?.serviceWorker?.controller || null;
  const activationAlreadyCompleted = activatedUpdateObserved
    || workerHasActivated(candidateWorker)
    || (
      Boolean(currentController)
      && Boolean(controllerNow)
      && currentController !== controllerNow
    );

  if (candidateWorker.state === 'activated' || activationAlreadyCompleted) {
    return Promise.reject(new Error('La activación cambió de estado. Comprueba de nuevo antes de continuar.'));
  }
  activationWorker = candidateWorker;
  skipWaitingSent = false;
  activationPromise = new Promise((resolve, reject) => {
    resolveActivation = resolve;
    rejectActivation = reject;
    activationTimeout = windowRef.setTimeout(() => {
      rejectCurrentActivation(new Error('La activación del Service Worker agotó el tiempo de espera.'));
    }, ACTIVATION_TIMEOUT_MS);
  });
  activationWorker.addEventListener?.('statechange', checkActivationWorker);
  const pendingActivation = activationPromise;

  if (!skipWaitingSent) {
    try {
      if (ticket !== intent || registration?.waiting !== candidateWorker
        || navigatorRef?.serviceWorker?.controller !== ticket.controller
        || candidateWorker.state !== 'installed' || identity(candidateWorker) !== ticket.target
        || !canReloadNow()) {
        throw new Error('La versión cambió antes de activarse. Vuelve a comprobarla.');
      }
      windowRef.lanzoBoot?.('requested', ticket.target);
      skipWaitingSent = true;
      candidateWorker.postMessage({ type: 'SKIP_WAITING' });
    } catch (error) {
      rejectCurrentActivation(error);
    }
  }

  return pendingActivation;
}

export function resetAdminServiceWorkerForTests() {
  clearActivationTimer();
  navigatorRef?.serviceWorker?.removeEventListener?.('controllerchange', handleControllerChange);
  navigatorRef?.serviceWorker?.removeEventListener?.('message', handleWorkerMessage);
  listeners.clear();
  ++lookup;
  identities = new WeakMap();
  intent = deferred = transitionPromise = null;
  registration = null;
  startPromise = null;
  waitingWorker = null;
  activationPromise = null;
  resolveActivation = null;
  rejectActivation = null;
  activationTimeout = null;
  activationWorker = null;
  skipWaitingSent = false;
  currentController = null;
  activatedUpdateObserved = false;
  navigatorRef = null;
  windowRef = null;
  reloadGuard = null;
  verifyPersistence = null;
  state = { registered: false, installing: false, waiting: false, active: false, error: false, reloadDeferred: false, publishedBuild: null, updateId: null };
}
