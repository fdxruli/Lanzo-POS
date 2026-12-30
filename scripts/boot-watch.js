// Runs before the entry module. React owns the lifetime of each surface ref.
(() => {
  if (/^\/(?:api|auth|tienda|conoce-lanzo|__qa|[^/]+\/producto)(?:\/|$)/i.test(location.pathname)) return;
  const root = document.getElementById('root');
  const rescue = document.getElementById('boot-help');
  const build = document.querySelector('meta[name=lanzo-build]').content;
  const attempt = Date.now();
  const slot = 'lanzo.boot.' + Math.floor(Math.random() * 12);
  const surfaces = new Map();
  let timer, frame, scope, available, confirmed, last, receipt, onUsable;
  const targetKey = 'lanzo.target';
  const expectedKey = 'lanzo:update-target';
  try {
    const saved = JSON.parse(sessionStorage.getItem(targetKey) || 'null');
    sessionStorage.removeItem(targetKey);
    if (saved?.v === 2 && saved.target === build && typeof saved.source === 'string' &&
        saved.source !== build && Number.isSafeInteger(saved.at) &&
        saved.at <= attempt && attempt - saved.at < 3600000 &&
        sessionStorage.getItem(expectedKey) === build) receipt = saved;
    else sessionStorage.removeItem(expectedKey);
  } catch { /* The receipt is optional, the watchdog is not. */ }

  function record(stage, target) {
    try {
      const key = ['requested','activated','reload'].includes(stage) ? slot + '.update' : slot;
      localStorage.setItem(key, JSON.stringify({v:1,attempt,build,stage,target}));
    } catch { /* Storage may be restricted. */ }
  }
  function visible(node) {
    if (!root.contains(node) || node.matches(':disabled') ||
        node.closest('[hidden],[inert],[aria-hidden=true],[aria-disabled=true]')) return false;
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height || getComputedStyle(node).visibility !== 'visible') return false;
    for (let el=node;el;el=el.parentElement) {
      if (+getComputedStyle(el).opacity === 0) return false;
    }
    return node.childNodes.length > 0 || node.matches('input');
  }
  function deadline(delay = 25000) {
    if (timer || document.hidden || available || !rescue.hidden) return;
    timer = setTimeout(() => {
      timer = null;
      if (document.hidden || available) return;
      rescue.hidden = false;
      rescue.querySelector('small').textContent = (navigator.onLine ? 'Centro disponible con internet' : 'Sin conexión. Reconecta para abrir el centro.') + ' · ' + last;
      record('fallback');
    }, delay);
  }
  function inspect() {
    frame = null;
    if (document.hidden) return;
    let next;
    for (const [node, kind] of surfaces) {
      if (!visible(node)) continue;
      if (kind === 'protected' || kind === 'recovery') {
        next = kind;
        break;
      }
      const accepted = scope?.(kind);
      if (accepted === 'protected') next = 'protected';
      else if (accepted === true) next = kind;
    }
    if (!next) {
      if (available) record('pending');
      available = null;
      deadline();
      return;
    }
    clearTimeout(timer);
    timer = null;
    rescue.hidden = true;
    if (available !== next) record(next);
    available = next;
    if (confirmed || !onUsable || !['auth','operational'].includes(next)) return;
    onUsable();
    confirmed = true;
    record('ui');
    try {
      if (receipt && sessionStorage.getItem(expectedKey) === build) {
        window.lanzoVerifiedBuild = build;
        record('verified', build);
      }
    } catch { /* No verifiable target. */ }
    window.dispatchEvent(new CustomEvent('lanzo-ui', {detail:next}));
  }
  // Mutations can request a visibility check but cannot extend the deadline.
  function schedule() {
    if (!frame && !document.hidden) frame = requestAnimationFrame(inspect);
  }
  const observer = new MutationObserver(schedule);
  let resize = null;
  try {
    if (typeof ResizeObserver === 'function') {
      const candidate = new ResizeObserver(schedule);
      if (typeof candidate?.observe === 'function' && typeof candidate?.disconnect === 'function') {
        resize = candidate;
      }
    }
  } catch { /* Resize observation is optional. Mutation and lifecycle checks still work. */ }
  function disconnectResize() {
    if (!resize) return;
    try { resize.disconnect(); } catch { /* Do not let an optional observer break mounting. */ }
  }
  function observe() {
    observer.disconnect();
    disconnectResize();
    for (const node of surfaces.keys()) {
      if (resize) {
        try { resize.observe(node); }
        catch {
          disconnectResize();
          resize = null;
        }
      }
      for (let el=node;el;el=el.parentElement) {
        observer.observe(el, {childList:true,attributeFilter:['style','class','hidden','inert','disabled','aria-disabled','aria-hidden']});
      }
    }
    schedule();
  }
  window.lanzoSurface = (node, kind) => {
    surfaces.set(node, kind);
    observe();
    return () => {
      surfaces.delete(node);
      observe();
    };
  };
  window.lanzoWhenUsable = callback => {
    onUsable = callback;
    schedule();
    return () => { if (onUsable === callback) onUsable = null; };
  };
  window.lanzoScope = check => {
    scope = check;
    schedule();
    return () => {
      if (scope === check) scope = null;
      schedule();
    };
  };
  window.lanzoBoot = (stage, target) => {
    if (stage === 'reload') {
      try {
        sessionStorage.removeItem(targetKey);
        if (target && target !== build) {
          sessionStorage.setItem(targetKey, JSON.stringify({v:2,target,source:build,at:Date.now()}));
        }
      } catch { /* Do not infer completion. */ }
    }
    if (last !== stage || stage === 'requested') record(stage,target);
    last = stage;
    deadline();
  };
  function fault(event) {
    if (!available && last !== 'error' && (event.target === window || event.target?.tagName === 'SCRIPT')) {
      clearTimeout(timer);
      timer = null;
      deadline(1200);
      window.lanzoBoot('error');
    }
  }
  function resume() {
    if (document.hidden) {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      frame = timer = null;
    } else {
      schedule();
      deadline();
    }
  }
  addEventListener('error',fault,true);
  addEventListener('unhandledrejection',fault);
  document.addEventListener('visibilitychange',resume);
  addEventListener('pageshow',resume);
  for (const event of ['transitionend','animationend']) {
    root.addEventListener(event,e=>{
      for (const node of surfaces.keys()) if (e.target.contains(node)) schedule();
    });
  }
  window.lanzoBoot('document');
})();
