import { APP_BUILD_ID } from '../config/appVersion';
const ACTIVATION_TIMEOUT_MS = 20_000;

const listeners = new Set();
const BUILD_ID_PATTERN = /^[a-f0-9]{40}:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

let registration = null;
let startPromise = null;
let waitingWorker = null;
let activationAttempt = null;
let updateAttempt = null;
let updateAttemptSequence = 0;
let intent = null;
let transitionPromise = null;
let deferred = null;
let identities = new WeakMap();
let workerBuildInfoQueues = new WeakMap();
const identity = worker => identities.get(worker) || null;
const transitionFor = (worker, target = identity(worker)) => Object.freeze({
  worker,
  target,
  controller: navigatorRef?.serviceWorker?.controller || null,
});
let skipWaitingSent = false;
let currentController = null;
let activatedUpdateObserved = false;
let requestedTransitions = new WeakSet();
let activatedReceipts = new WeakSet();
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
    const current = () => state.publishedBuild?.buildId === target
      && !navigatorRef?.serviceWorker?.controller;
    if (!current()) {
      return Promise.reject(new Error('La publicación cambió durante la comprobación. Vuelve a comprobar antes de recargar.'));
    }
    return reloadWebNow(target, current);
  };
  return verifyPersistence ? verifiedTransition(reload) : reload();
}

function reloadWebNow(target, isCurrent) {
  if (!isCurrent?.() || navigatorRef?.serviceWorker?.controller) {
    return Promise.reject(new Error('Actualización pendiente de completar. Vuelve a buscar actualizaciones.'));
  }
  if (navigatorRef?.onLine === false) {
    return Promise.reject(new Error('Conéctate a Internet para descargar la actualización.'));
  }
  if (!canReloadNow()) {
    return Promise.reject(new Error(getReloadBlockReason()));
  }
  return Promise.resolve(reloadNow(target, isCurrent));
}

function sendWorkerBuildInfo(worker) {
  if (!worker || worker.state === 'redundant' || !windowRef?.MessageChannel) {
    return Promise.resolve(null);
  }
  return new Promise(resolve => {
    let channel;
    try {
      channel = new windowRef.MessageChannel();
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    let timer;
    const finish = buildId => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) windowRef.clearTimeout(timer);
      try { channel.port1.close(); } catch { /* optional MessagePort cleanup */ }
      try { channel.port2.close(); } catch { /* optional MessagePort cleanup */ }
      resolve(typeof buildId === 'string' && BUILD_ID_PATTERN.test(buildId)
        ? Object.freeze({ worker, buildId }) : null);
    };
    try {
      timer = windowRef.setTimeout(() => finish(null), 1500);
      channel.port1.onmessage = event => finish(event.data?.buildId || null);
      worker.postMessage({ type: 'ADMIN_BUILD_INFO' }, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}

// Serialize all identification requests to an exact ServiceWorker object. A
// discovery request can neither invalidate nor satisfy a later authorization
// request; each queued caller gets its own response and never reads identity()
// as a fallback for an unavailable response.
function queryWorkerBuildInfo(worker, consumeEvidence = null) {
  if (!worker) return Promise.resolve(null);
  const previous = workerBuildInfoQueues.get(worker) || Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    const evidence = await sendWorkerBuildInfo(worker);
    // Keep a returned activation Promise outside the serialized query lease.
    // The callback's synchronous part performs the authorized effect while
    // discovery remains queued; awaiting controllerchange here would deadlock
    // the subsequent, exact-controller identity check.
    return {
      value: typeof consumeEvidence === 'function' ? consumeEvidence(evidence) : evidence,
    };
  });
  const tail = operation.then(() => undefined, () => undefined);
  workerBuildInfoQueues.set(worker, tail);
  void tail.then(() => {
    if (workerBuildInfoQueues.get(worker) === tail) workerBuildInfoQueues.delete(worker);
  });
  return operation.then(result => result.value);
}

function isCurrentDiscoveryWorker(worker, role) {
  if (!worker || worker.state === 'redundant') return false;
  if (role === 'waiting') return registration?.waiting === worker && worker.state === 'installed';
  return !registration?.waiting && navigatorRef?.serviceWorker?.controller === worker;
}

function forgetWorkerIdentity(worker) {
  if (!worker) return;
  identities.delete(worker);
  publish({});
}

export async function refreshAdminServiceWorkerBuild({ runningBuildId = APP_BUILD_ID } = {}) {
  const waiting = registration?.waiting || null;
  const controller = navigatorRef?.serviceWorker?.controller || null;
  const worker = waiting || controller;
  if (!worker) return null;
  const role = waiting ? 'waiting' : 'controller';
  const evidence = await queryWorkerBuildInfo(worker);
  if (!isCurrentDiscoveryWorker(worker, role)) return null;
  if (!evidence || evidence.worker !== worker) {
    forgetWorkerIdentity(worker);
    return null;
  }
  if (identity(worker) && identity(worker) !== evidence.buildId) {
    forgetWorkerIdentity(worker);
    return null;
  }

  identities.set(worker, evidence.buildId);
  if (role === 'controller' && evidence.buildId !== runningBuildId) {
    if (deferred?.worker !== worker || !deferred.target) deferred = transitionFor(worker, evidence.buildId);
    publish({ reloadDeferred: true });
  } else if (role === 'controller' && deferred?.worker === worker &&
      (deferred.target === evidence.buildId || (!deferred.target && evidence.buildId === runningBuildId))) {
    deferred = null;
    publish({ reloadDeferred: false });
  } else publish({});
  return evidence.buildId;
}

function handleWorkerMessage(event) {
  const attempt = activationAttempt;
  if ((event.source && event.source !== attempt?.worker) || event.data?.type !== 'ADMIN_UPDATE_BLOCKED'
      || !isCurrentActivationAttempt(attempt)) return;
  rejectCurrentActivation(attempt, Object.assign(new Error(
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

function isCurrentControllerTicket(ticket) {
  return Boolean(ticket?.target)
    && (ticket === intent || ticket === deferred)
    && ticket.worker?.state === 'activated'
    && ticket.worker === navigatorRef?.serviceWorker?.controller;
}

function isCurrentWaitingTicket(ticket) {
  return Boolean(ticket?.target)
    && ticket === intent
    && ticket.worker?.state === 'installed'
    && registration?.waiting === ticket.worker
    && navigatorRef?.serviceWorker?.controller === ticket.controller;
}

function evidenceMatches(evidence, worker, target) {
  return evidence?.worker === worker && evidence.buildId === target;
}

function isCurrentUpdateAttempt(attempt, ticket = attempt?.ticket) {
  return Boolean(attempt?.active && updateAttempt === attempt && attempt.ticket === ticket);
}

function isCurrentActivationAttempt(attempt) {
  return Boolean(attempt?.active && activationAttempt === attempt
    && attempt.owner?.activation === attempt
    && isCurrentUpdateAttempt(attempt.owner, attempt.ticket));
}

function clearActivationResources(attempt) {
  if (!attempt || !windowRef) return;
  if (attempt.stateListener) attempt.worker?.removeEventListener?.('statechange', attempt.stateListener);
  if (attempt.timer !== null && attempt.timer !== undefined) windowRef.clearTimeout(attempt.timer);
  attempt.timer = null;
}

function finishUpdateAttempt(attempt) {
  if (!attempt) return;
  attempt.active = false;
  if (attempt.activation?.active) {
    attempt.activation.active = false;
    clearActivationResources(attempt.activation);
    if (activationAttempt === attempt.activation) activationAttempt = null;
  }
  if (updateAttempt !== attempt) return;
  updateAttempt = null;
  if (intent === attempt.ticket) intent = null;
  if (transitionPromise === attempt.promise) transitionPromise = null;
  publish({});
}

function settleActivationAttempt(attempt, outcome, value) {
  if (!isCurrentActivationAttempt(attempt)) return false;
  attempt.active = false;
  clearActivationResources(attempt);
  if (activationAttempt === attempt) activationAttempt = null;
  if (outcome === 'reject') skipWaitingSent = false;
  finishUpdateAttempt(attempt.owner);
  if (outcome === 'resolve') attempt.resolve?.(value);
  else attempt.reject?.(value);
  return true;
}

function resolveCurrentActivation(attempt, reloaded) {
  return settleActivationAttempt(attempt, 'resolve', reloaded);
}

function rejectCurrentActivation(attempt, error) {
  return settleActivationAttempt(attempt, 'reject', error);
}

function checkActivationWorker(attempt) {
  if (isCurrentActivationAttempt(attempt) && attempt.worker?.state === 'redundant') {
    rejectCurrentActivation(attempt, new Error('La versión en espera dejó de estar disponible.'));
  }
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

function requestSafeReload(ticket, owner, activation = null) {
  const isOwnerCurrent = () => isCurrentUpdateAttempt(owner, ticket)
    && (!activation || (activation.owner === owner && isCurrentActivationAttempt(activation)));
  const assertOwnerCurrent = () => {
    if (!isOwnerCurrent()) {
      throw new Error('El intento de actualización venció. Comprueba de nuevo antes de recargar.');
    }
  };
  const reloadIfCurrent = () => {
    assertOwnerCurrent();
    return queryWorkerBuildInfo(ticket?.worker, evidence => {
    const current = () => isOwnerCurrent() && isCurrentControllerTicket(ticket)
      && evidenceMatches(evidence, ticket.worker, ticket.target);
    assertOwnerCurrent();
    if (!isCurrentControllerTicket(ticket)) {
      throw new Error('El controlador cambió. Comprueba la actualización de nuevo.');
    }
    if (!evidenceMatches(evidence, ticket.worker, ticket.target)) {
      forgetWorkerIdentity(ticket.worker);
      throw new Error('No se pudo confirmar la identidad del controlador. La recarga quedó pendiente.');
    }
    identities.set(ticket.worker, evidence.buildId);
    publish({});
    if (!current()) throw new Error('El controlador cambió. Comprueba la actualización de nuevo.');
    if (requestedTransitions.has(ticket) && !activatedReceipts.has(ticket)) {
      try { windowRef.lanzoBoot?.('activated', ticket.target); } catch { /* telemetry cannot block recovery */ }
      activatedReceipts.add(ticket);
    }
    return reloadNow(ticket.target, current);
    });
  };
  return verifyPersistence
    ? verifiedTransition(reloadIfCurrent, { deferReloadOnFailure: true })
    : reloadIfCurrent();
}

function reloadNow(target, isCurrent = () => true) {
  const clearTargetReceipt = () => {
    try { windowRef.sessionStorage?.removeItem?.('lanzo:update-target'); } catch { /* optional receipt cleanup */ }
  };
  if (!windowRef?.location?.reload || typeof target !== 'string' || !target) return false;
  if (!isCurrent()) throw new Error('La transición cambió antes de recargar. Comprueba la actualización de nuevo.');
  if (!canReloadNow()) {
    publish({ reloadDeferred: true });
    return false;
  }
  if (!isCurrent()) throw new Error('La transición cambió antes de recargar. Comprueba la actualización de nuevo.');
  if (!canReloadNow()) {
    publish({ reloadDeferred: true });
    return false;
  }
  try { windowRef.sessionStorage?.setItem('lanzo:update-target', target || ''); } catch { /* optional receipt */ }
  if (!isCurrent()) {
    clearTargetReceipt();
    throw new Error('La transición cambió antes de recargar. Comprueba la actualización de nuevo.');
  }
  if (!canReloadNow()) {
    clearTargetReceipt();
    publish({ reloadDeferred: true });
    return false;
  }
  if (!isCurrent()) {
    clearTargetReceipt();
    throw new Error('La transición cambió antes de recargar. Comprueba la actualización de nuevo.');
  }
  try {
    windowRef.location.reload();
  } catch (error) {
    clearTargetReceipt();
    throw error;
  }
  deferred = null;
  publish({ reloadDeferred: false });
  try { windowRef.lanzoBoot?.('reload', target); } catch { /* telemetry cannot block the requested reload */ }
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
      if (activationAttempt?.worker === worker) {
        rejectCurrentActivation(activationAttempt, new Error('La versión en espera dejó de estar disponible.'));
      }
      publish({ installing: false, waiting: Boolean(registration?.waiting), error: true });
    }
  };

  worker.addEventListener('statechange', handleStateChange);
  handleStateChange();
}

function handleControllerChange() {
  const previousController = currentController;
  currentController = navigatorRef?.serviceWorker?.controller || null;
  const activeAttempt = isCurrentActivationAttempt(activationAttempt) ? activationAttempt : null;
  const isUpdate = previousController !== currentController
    && (Boolean(previousController) || skipWaitingSent || Boolean(waitingWorker));

  if (isUpdate) {
    deferred = currentController
      ? (activeAttempt?.worker === currentController ? activeAttempt.ticket : transitionFor(currentController))
      : null;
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

  if (activeAttempt && (currentController !== activeAttempt.worker || intent !== activeAttempt.ticket
      || !activeAttempt.ticket?.target)) {
    rejectCurrentActivation(activeAttempt, new Error('Cambió el controlador. Comprueba la versión antes de continuar.'));
    return;
  }
  activatedUpdateObserved = true;
  // Only the tab whose user requested the update may reload automatically.
  if (activeAttempt) {
    const ticket = activeAttempt.ticket;
    const owner = activeAttempt.owner;
    Promise.resolve(requestSafeReload(ticket, owner, activeAttempt)).then(
      reloaded => resolveCurrentActivation(activeAttempt, reloaded),
      error => rejectCurrentActivation(activeAttempt, error),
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
  if (typeof expectedBuildId !== 'string' || !BUILD_ID_PATTERN.test(expectedBuildId)) {
    return Promise.reject(new Error('No se puede activar una versión sin identidad verificada. Vuelve a comprobarla.'));
  }
  if (transitionPromise) {
    return updateAttempt?.ticket?.target === expectedBuildId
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
  const owner = {
    id: ++updateAttemptSequence,
    ticket,
    active: true,
    activation: null,
    promise: null,
  };
  updateAttempt = owner;
  intent = ticket;

  const assertTicketCurrent = () => {
    if (!isCurrentUpdateAttempt(owner, ticket) || intent !== ticket
      || ticket.target !== expectedBuildId || ticket.worker !== candidate
      || candidate.state === 'redundant') {
      throw new Error('El intento venció o la versión dejó de estar disponible. Vuelve a comprobarla.');
    }
    if (isDeferred) {
      if (deferred !== ticket || !isCurrentControllerTicket(ticket)) {
        throw new Error('El controlador cambió. Vuelve a comprobar la versión.');
      }
    } else if (!isCurrentWaitingTicket(ticket)) {
      throw new Error('La versión en espera o el controlador cambiaron. Vuelve a comprobarla.');
    }
  };

  const activateWithFreshEvidence = () => queryWorkerBuildInfo(candidate, evidence => {
    assertTicketCurrent();
    if (!evidenceMatches(evidence, candidate, expectedBuildId)) {
      forgetWorkerIdentity(candidate);
      throw new Error('No se pudo confirmar la identidad de esta versión. Vuelve a comprobarla.');
    }
    identities.set(candidate, evidence.buildId);
    publish({});
    assertTicketCurrent();
    if (!canReloadNow()) {
      throw Object.assign(new Error(getReloadBlockReason()), { code: 'ADMIN_UPDATE_OPERATION_ACTIVE' });
    }
    return activateNow(ticket, evidence, owner);
  });

  const run = async () => {
    assertTicketCurrent();
    if (isDeferred) return requestSafeReload(ticket, owner);
    return verifyPersistence
      ? verifiedTransition(activateWithFreshEvidence)
      : activateWithFreshEvidence();
  };
  transitionPromise = run().finally(() => finishUpdateAttempt(owner));
  owner.promise = transitionPromise;
  return transitionPromise;
}

function activateNow(ticket, evidence, owner) {
  if (activationAttempt) {
    return activationAttempt.owner === owner
      ? activationAttempt.promise
      : Promise.reject(new Error('Ya hay otro intento de activación en curso.'));
  }
  const candidateWorker = ticket?.worker;
  if (!isCurrentUpdateAttempt(owner, ticket) || !ticket?.target || ticket !== intent
      || !evidenceMatches(evidence, candidateWorker, ticket.target)) {
    return Promise.reject(new Error('La identidad de la versión no está verificada. Vuelve a comprobarla.'));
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
    || navigatorRef?.serviceWorker?.controller !== ticket.controller || !canReloadNow()) {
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
  skipWaitingSent = false;
  const attempt = {
    owner,
    ticket,
    worker: candidateWorker,
    active: true,
    timer: null,
    stateListener: null,
    promise: null,
    resolve: null,
    reject: null,
  };
  attempt.promise = new Promise((resolve, reject) => {
    attempt.resolve = resolve;
    attempt.reject = reject;
  });
  owner.activation = attempt;
  activationAttempt = attempt;
  attempt.timer = windowRef.setTimeout(() => {
    rejectCurrentActivation(attempt, new Error('La activación del Service Worker agotó el tiempo de espera.'));
  }, ACTIVATION_TIMEOUT_MS);
  attempt.stateListener = () => checkActivationWorker(attempt);
  candidateWorker.addEventListener?.('statechange', attempt.stateListener);

  if (!skipWaitingSent) {
    try {
      if (!isCurrentActivationAttempt(attempt) || !isCurrentWaitingTicket(ticket)
        || !evidenceMatches(evidence, candidateWorker, ticket.target)
        || !canReloadNow()) {
        throw new Error('La versión cambió antes de activarse. Vuelve a comprobarla.');
      }
      requestedTransitions.add(ticket);
      skipWaitingSent = true;
      candidateWorker.postMessage({ type: 'SKIP_WAITING' });
      try { windowRef.lanzoBoot?.('requested', ticket.target); } catch { /* telemetry cannot block activation */ }
    } catch (error) {
      requestedTransitions.delete(ticket);
      rejectCurrentActivation(attempt, error);
    }
  }

  return attempt.promise;
}

export function resetAdminServiceWorkerForTests() {
  if (activationAttempt) {
    activationAttempt.active = false;
    clearActivationResources(activationAttempt);
  }
  navigatorRef?.serviceWorker?.removeEventListener?.('controllerchange', handleControllerChange);
  navigatorRef?.serviceWorker?.removeEventListener?.('message', handleWorkerMessage);
  listeners.clear();
  identities = new WeakMap();
  workerBuildInfoQueues = new WeakMap();
  requestedTransitions = new WeakSet();
  activatedReceipts = new WeakSet();
  intent = deferred = transitionPromise = updateAttempt = activationAttempt = null;
  updateAttemptSequence = 0;
  registration = null;
  startPromise = null;
  waitingWorker = null;
  skipWaitingSent = false;
  currentController = null;
  activatedUpdateObserved = false;
  navigatorRef = null;
  windowRef = null;
  reloadGuard = null;
  verifyPersistence = null;
  state = { registered: false, installing: false, waiting: false, active: false, error: false, reloadDeferred: false, publishedBuild: null, updateId: null };
}
