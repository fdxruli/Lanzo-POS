export const GLOBAL_SHELL_TOOLS = Object.freeze({
  assistant: 'assistant',
  diagnostics: 'diagnostics'
});

const validTools = new Set(Object.values(GLOBAL_SHELL_TOOLS));
const HIGH_PRIORITY_SURFACES = [
  '[aria-modal="true"]',
  '[role="alertdialog"]',
  'dialog[open]',
  '.ui-modal',
  '[data-lanzo-blocking-modal="true"]',
  '.lanzo-bot-container.alert-active'
].join(', ');
const listeners = new Set();
let requestSequence = 0;
let snapshot = Object.freeze({
  request: null,
  assistantAvailability: 'unknown',
  closeRevision: 0,
  feedback: null
});

const publish = (next) => {
  snapshot = Object.freeze({ ...snapshot, ...next });
  for (const listener of listeners) listener();
};

export const subscribeGlobalShellTools = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const getGlobalShellToolsSnapshot = () => snapshot;

export const createGlobalShellToolContext = (actor, pathname, search = '') => ({
  actorScopeKey: JSON.stringify([
    actor?.status ?? null,
    actor?.generation ?? null,
    actor?.actorKey ?? null,
    actor?.sessionId ?? null,
    actor?.tenant?.opaqueId ?? null,
    actor?.tenant?.generation ?? null
  ]),
  routeKey: `${pathname || ''}${search || ''}`
});

export const requestGlobalShellTool = (tool, context = {}) => {
  if (!validTools.has(tool)) return null;
  const id = ++requestSequence;
  publish({
    request: Object.freeze({
      id,
      tool,
      actorScopeKey: context.actorScopeKey || '',
      routeKey: context.routeKey || ''
    }),
    feedback: null
  });
  return id;
};

export const consumeGlobalShellToolRequest = (id, tool) => {
  const current = snapshot.request;
  if (!current || current.id !== id || (tool && current.tool !== tool)) return false;
  publish({ request: null });
  return true;
};

export const reconcileGlobalShellToolContext = ({
  actorScopeKey,
  routeKey,
  assistantEnabled = true,
  isSuppressed = false
}) => {
  const request = snapshot.request;
  const requestIsStale = request && (
    request.actorScopeKey !== actorScopeKey
    || request.routeKey !== routeKey
    || (request.tool === GLOBAL_SHELL_TOOLS.assistant && (!assistantEnabled || isSuppressed))
  );
  const feedbackIsStale = snapshot.feedback && (
    snapshot.feedback.actorScopeKey !== actorScopeKey
    || snapshot.feedback.routeKey !== routeKey
  );

  if (!requestIsStale && !feedbackIsStale) return;
  publish({
    ...(requestIsStale ? { request: null } : {}),
    ...(feedbackIsStale ? { feedback: null } : {})
  });
};

export const setGlobalShellAssistantAvailability = (availability) => {
  if (!['loading', 'available', 'unavailable'].includes(availability)) return;
  if (snapshot.assistantAvailability === availability && availability !== 'unavailable') return;

  const request = snapshot.request;
  const unavailableFeedback = availability === 'unavailable'
    && request?.tool === GLOBAL_SHELL_TOOLS.assistant
    ? Object.freeze({
      id: request.id,
      actorScopeKey: request.actorScopeKey,
      routeKey: request.routeKey,
      kind: 'unavailable'
    })
    : null;

  publish({
    assistantAvailability: availability,
    ...(availability === 'unavailable' && request?.tool === GLOBAL_SHELL_TOOLS.assistant
      ? { request: null, feedback: unavailableFeedback }
      : {}),
    ...(availability === 'available' ? { feedback: null } : {})
  });
};

export const cancelGlobalShellToolFeedback = (id) => {
  if (!snapshot.feedback || snapshot.feedback.id !== id) return false;
  publish({ feedback: null });
  return true;
};

export const closeGlobalShellTools = () => {
  publish({ request: null, closeRevision: snapshot.closeRevision + 1 });
};

const isAvailableFocusTarget = (element) => {
  if (!element?.isConnected || element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
  for (let current = element; current && current !== document.documentElement; current = current.parentElement) {
    if (current.matches('[hidden], [inert], [aria-hidden="true"]')) return false;
    const style = globalThis.getComputedStyle?.(current);
    if (style?.display === 'none' || style?.visibility === 'hidden' || style?.visibility === 'collapse') {
      return false;
    }
  }
  return true;
};

const scheduleFocus = (callback) => {
  if (globalThis.requestAnimationFrame) globalThis.requestAnimationFrame(callback);
  else globalThis.setTimeout(callback, 0);
};

const getHigherPrioritySurface = () => [...document.querySelectorAll(HIGH_PRIORITY_SURFACES)]
  .find(isAvailableFocusTarget);

export const focusGlobalShellSurface = (getElement) => {
  if (typeof document === 'undefined') return;
  scheduleFocus(() => {
    const element = typeof getElement === 'function' ? getElement() : getElement;
    if (!isAvailableFocusTarget(element)) return;
    const higherPrioritySurface = getHigherPrioritySurface();
    if (higherPrioritySurface && !higherPrioritySurface.contains(element)) return;
    element.focus({ preventScroll: true });
  });
};

export const focusGlobalShellLauncher = (tool) => {
  if (!validTools.has(tool) || typeof document === 'undefined') return;
  const focus = () => {
    if (getHigherPrioritySurface()) return;

    const launchers = [...document.querySelectorAll(`[data-global-shell-tool="${tool}"]`)];
    const launcher = launchers.find(isAvailableFocusTarget);
    const menuButton = document.querySelector('.mobile-bottom-nav [aria-controls="mobile-main-menu"]');
    const target = launcher || (isAvailableFocusTarget(menuButton) ? menuButton : null);
    target?.focus({ preventScroll: true });
  };
  scheduleFocus(focus);
};
