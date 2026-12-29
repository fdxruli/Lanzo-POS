// Inlined by Vite before any administrative module executes.
(() => {
  if (/^\/(?:api|auth|tienda|conoce-lanzo|__qa|[^/]+\/producto)(?:\/|$)/i.test(location.pathname)) return;
  const root = document.getElementById('root');
  const rescue = document.getElementById('boot-help');
  const build = document.querySelector('meta[name=lanzo-build]').content;
  const attempt = Date.now();
  const slot = 'lanzo.boot.' + Math.floor(Math.random() * 12);
  let timer, last, failed, confirmed;
  function record(stage, target) {
    try {
      if (stage === 'reload' && target) sessionStorage.setItem('lanzo.target', JSON.stringify([target, attempt]));
      const key = ['requested', 'activated', 'reload'].includes(stage) ? slot + '.update' : slot;
      localStorage.setItem(key, JSON.stringify({v:1, attempt, build, stage, target}));
    } catch { /* Storage is optional. */ }
  }
  function check() {
    if (document.hidden) return;
    const visible = root.innerText.trim() && root.getClientRects().length;
    if (visible && (confirmed || !root.querySelector('#app-loader,.app-boot-recovery') ||
        root.querySelector('button,a,input'))) return;
    rescue.hidden = false;
    rescue.querySelector('small').textContent = (navigator.onLine ? 'Centro disponible con internet' : 'Sin conexión. Reconecta para abrir el centro.') + ' · ' + last;
    record('fallback');
  }
  function arm() {
    clearTimeout(timer);
    rescue.hidden = true;
    if (!document.hidden) timer = setTimeout(check, failed ? 1200 : 25000);
  }
  window.lanzoBoot = (stage, target) => {
    record(stage, target);
    if (stage === 'ui') {
      removeEventListener('error', fault, true);
      removeEventListener('unhandledrejection', fault);
      confirmed = true;
      try {
        const [expected, from] = JSON.parse(sessionStorage.getItem('lanzo.target') || '[]');
        if (expected === build && from < attempt && attempt - from < 3600000) {
          window.lanzoVerifiedBuild = build;
          record('verified', expected);
          sessionStorage.removeItem('lanzo.target');
        }
      } catch { /* No verifiable target. */ }
    }
    last = stage;
    arm();
  };
  function fault(event) {
    if (!confirmed && (event.target === window || event.target.tagName === 'SCRIPT')) {
      failed = true;
      window.lanzoBoot('error');
    }
  }
  addEventListener('error', fault, true);
  addEventListener('unhandledrejection', fault);
  document.addEventListener('visibilitychange', arm);
  addEventListener('pageshow', arm);
  // Watch only direct root replacement after mount. Avoid observing POS activity.
  new MutationObserver(arm).observe(root, {childList:true});
  window.lanzoBoot('document');
})();
