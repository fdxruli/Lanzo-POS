import { useEffect, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';

const KEY = 'lanzoPublicOverlay';

// One history entry per overlay session; transitions within the session reuse it.
export default function usePublicOverlayHistory({ active, onBack, blocked = false, enabled = true }) {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const owned = useRef(null);
  const closing = useRef(false);
  const callback = useRef(onBack);
  callback.current = onBack;
  useEffect(() => {
    if (!enabled) return;
    const marker = location.state?.[KEY];
    const path = location.pathname + location.search + location.hash;
    if (closing.current) {
      if (!marker) closing.current = false;
      return;
    }
    if (owned.current && marker !== owned.current && navigationType === 'POP') {
      owned.current = null;
      if (active && blocked) {
        const next = crypto.randomUUID();
        owned.current = next;
        navigate(path, { state: { ...location.state, [KEY]: next }, preventScrollReset: true });
      } else if (active) callback.current?.();
      return;
    }
    if (active && !owned.current) {
      if (marker) {
        owned.current = marker;
        return;
      }
      const next = crypto.randomUUID();
      owned.current = next;
      navigate(path, { state: { ...location.state, [KEY]: next }, preventScrollReset: true });
    } else if (!active && owned.current && marker === owned.current) {
      owned.current = null;
      closing.current = true;
      navigate(-1);
    } else if (!active && marker && !owned.current) {
      const state = { ...location.state };
      delete state[KEY];
      navigate(path, { replace: true, state, preventScrollReset: true });
    }
  }, [active, blocked, enabled, location, navigate, navigationType]);
}
